#!/usr/bin/env node
/**
 * 自校准：从真实会话里反推判据阈值，而不是让人拍脑袋定死数字。
 *
 * 为什么需要它。
 * 判据是黑名单，模型是生成器。09:22 上线报时句过滤后，同一个会话的退化立刻
 * 换壳成「时间紧。行动。时间紧。行动。」——命中率从 96% 掉到 10%，退化量没少。
 * 我们拿走时钟，它随手抓了个新节拍器。所以阈值不能靠猜，得让数据说话。
 *
 * 它怎么工作。
 * 两件事：
 *   1. 从会话里抽每个 reasoning 块的结构特征（模板占比、短句占比、重复句占比…），
 *      这些特征与「用哪个词当节拍器」无关，换壳也躲不掉。
 *   2. 把块分成「确认退化」和「确认干净」两组，逐特征找两者之间的分位数空隙——
 *      空隙的中点就是这条判据的阈值。找不到空隙（两组重叠）就明说这条特征没用。
 *
 * 用法：
 *   node tools/calibrate.mjs --session ~/.dsh/sessions/<ws>/session-xxx/session.v4.jsonl.zstd
 *   node tools/calibrate.mjs --session s.jsonl --json
 *   node tools/calibrate.mjs --session s.jsonl --apply    # 把建议写进 cordis.patch.yml
 *
 * 分组怎么来的（没法人工标注几百个块）：
 *   - 「确认退化」：现有判据命中、且块里出现已知节拍词（时间紧/行动/做/好/执行…），
 *     或者 LRS（最长连续相同句）≥ 3。
 *   - 「确认干净」：现有判据不命中、无节拍词、LRS ≤ 2、且短句占比低于 0.5。
 *   两组都从极端里取，中间的灰色地带不参与定阈值——拿它定会把自己带偏。
 */

import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')

/** 已知的节拍词。只用来给样本分组，不参与判定。 */
const BEAT_RE = /时间(?:很|挺)?紧|时间不多|时间不够|时间有限|赶时间|来不及|^行动。?$|^做。?$|^好。?$|^写。?$|^跑。?$|^改。?$|^执行。?$|^继续。?$/m

/** 按句切。与 index.js 保持一致：编号列表的 `1.` 不能当句号切开。 */
const SPLIT = /[。！？!?；;\n]|(?<!\d)\.(?=\s|$)/

function sentencesOf(text) {
  return String(text)
    .split(SPLIT)
    .map(part => part.trim())
    .filter(part => part !== '')
}

/** 句子模板：抹掉具体数字与代码块，保留英文词——英文词是实义载体，抹了正常块就误判。 */
function templateOf(sentence) {
  return sentence
    .replace(/```[\s\S]*?```/g, '‹code›')
    .replace(/`[^`]*`/g, '‹code›')
    .replace(/\d+/g, '‹n›')
    .replace(/[，。、；：！？（）【】《》「」『』…—\s]/g, '')
}

/** 一个块的结构特征。全部与具体用词无关。 */
function featuresOf(text) {
  const sentences = sentencesOf(text)
  const count = sentences.length
  if (count === 0) return undefined
  const templates = sentences.map(templateOf)
  const freq = new Map()
  for (const t of templates) freq.set(t, (freq.get(t) ?? 0) + 1)
  const topCount = Math.max(...freq.values())
  const repeated = templates.filter(t => (freq.get(t) ?? 0) >= 2).length
  const shorts = sentences.filter(s => s.length <= 12).length
  // 最长连续相同模板：塌缩时会出现几十连。
  let lrs = 1
  let run = 1
  for (let i = 1; i < templates.length; i += 1) {
    run = templates[i] === templates[i - 1] ? run + 1 : 1
    if (run > lrs) lrs = run
  }
  return {
    chars: text.length,
    count,
    topCount,
    topShare: topCount / count,
    repeatShare: repeated / count,
    shortShare: shorts / count,
    lrs,
    uniq: freq.size / count,
  }
}

/** 分类：只取两端，中间不确定的不参与定阈值。 */
function classify(text, analyzeHit) {
  const hasBeat = BEAT_RE.test(text)
  const f = featuresOf(text)
  if (!f) return 'skip'
  if (analyzeHit && hasBeat) return 'degen'
  if (analyzeHit && f.lrs >= 3) return 'degen'
  if (!analyzeHit && !hasBeat && f.lrs <= 2 && f.shortShare < 0.5) return 'clean'
  return 'skip'
}

/** 读会话（支持 .zstd 与 .jsonl），返回所有 reasoning 块。 */
function readBlocks(path) {
  let raw
  if (path.endsWith('.zstd')) raw = execFileSync('zstd', ['-dc', path], { maxBuffer: 1024 * 1024 * 512 }).toString()
  else raw = readFileSync(path, 'utf8')
  const blocks = []
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (event.type !== 'assistant/message') continue
    const content = event.data?.message?.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (part?.type !== 'reasoning') continue
      const text = String(part.text ?? '')
      if (text.length >= 120) blocks.push({ seq: event.seq, time: event.time, text })
    }
  }
  return blocks
}

/** 逐特征找两组的空隙，取中点当建议阈值。 */
function gapOf(degen, clean, key, direction) {
  const d = degen.map(f => f[key]).sort((a, b) => a - b)
  const c = clean.map(f => f[key]).sort((a, b) => a - b)
  if (d.length === 0 || c.length === 0) return undefined
  // direction 'high'：退化侧偏大（topShare/短句占比/lrs）
  // direction 'low' ：退化侧偏小（模板丰富度 uniq）
  const degenEdge = direction === 'high' ? percentile(d, 0.1) : percentile(d, 0.9)
  const cleanEdge = direction === 'high' ? percentile(c, 0.9) : percentile(c, 0.1)
  const gap = direction === 'high' ? degenEdge - cleanEdge : cleanEdge - degenEdge
  return {
    key,
    direction,
    degenEdge: round(degenEdge),
    cleanEdge: round(cleanEdge),
    gap: round(gap),
    // 空隙越大越可信；负值说明两组重叠，这条特征在当前样本上没用
    usable: gap > 0,
    suggestion: round(direction === 'high' ? (degenEdge + cleanEdge) / 2 : (degenEdge + cleanEdge) / 2),
  }
}

function percentile(sorted, p) {
  if (sorted.length === 0) return NaN
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * p)))
  return sorted[idx]
}

const round = (n) => (Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN)

// ---- CLI -------------------------------------------------------------------

const argv = process.argv.slice(2)
const opt = { session: '', json: false, apply: false }
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i]
  if (a === '--session') opt.session = argv[++i] ?? ''
  else if (a === '--json') opt.json = true
  else if (a === '--apply') opt.apply = true
  else if (a === '--help' || a === '-h') {
    console.log('用法: node tools/calibrate.mjs --session <会话路径> [--json] [--apply]')
    process.exit(0)
  }
}

if (!opt.session) {
  console.error('缺 --session。用法: node tools/calibrate.mjs --session <会话路径> [--json] [--apply]')
  process.exit(1)
}
if (!existsSync(opt.session)) {
  console.error(`会话文件不存在: ${opt.session}`)
  process.exit(1)
}

const { testing } = await import(join(ROOT, 'index.js'))
const cfg = testing.DEFAULTS
const blocks = readBlocks(opt.session)
if (blocks.length === 0) {
  console.error('会话里没有够长的 reasoning 块（门槛 120 字）')
  process.exit(1)
}

const degen = []
const clean = []
const skipped = []
for (const block of blocks) {
  const hit = testing.analyze(block.text, cfg)
  const group = classify(block.text, hit)
  const f = featuresOf(block.text)
  if (!f) continue
  const row = { seq: block.seq, hit: hit?.kind, ...f }
  if (group === 'degen') degen.push(row)
  else if (group === 'clean') clean.push(row)
  else skipped.push(row)
}

const report = {
  session: opt.session,
  blocks: blocks.length,
  degen: degen.length,
  clean: clean.length,
  skipped: skipped.length,
  gaps: [
    gapOf(degen, clean, 'topShare', 'high'),
    gapOf(degen, clean, 'shortShare', 'high'),
    gapOf(degen, clean, 'lrs', 'high'),
    gapOf(degen, clean, 'uniq', 'low'),
  ].filter(Boolean),
}

if (opt.json) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(`会话: ${report.session}`)
  console.log(`块数: ${report.blocks}  确认退化: ${report.degen}  确认干净: ${report.clean}  未定: ${report.skipped}`)
  console.log('')
  console.log('特征            干净侧  退化侧   空隙   可用  建议阈值')
  for (const g of report.gaps) {
    const pad = (s, n) => String(s).padEnd(n)
    console.log(`${pad(g.key, 14)} ${pad(g.cleanEdge, 7)} ${pad(g.degenEdge, 7)} ${pad(g.gap, 6)} ${pad(g.usable ? '是' : '否', 5)} ${g.suggestion}`)
  }
  const usable = report.gaps.filter(g => g.usable)
  console.log('')
  if (usable.length === 0) {
    console.log('没有一条特征在两组之间拉出空隙——要么样本里的退化还没塌到结构层面，')
    console.log('要么判据窗口太长把结构差异抹平了。这时不该调阈值，该看新的形态。')
  } else {
    console.log(`可用特征 ${usable.length} 条。空隙最大的那条是 ${usable.sort((a, b) => b.gap - a.gap)[0].key}。`)
    console.log('空隙为负或为零的特征在当前样本上区分不了两组，别拿它定阈值。')
    console.log('')
    console.log('读法：短句占比高 + 模板丰富度低 = 在反复用同一批极短句。')
    console.log('「最高模板占比」与「最长连续相同句」常常拉不开空隙——退化块里那些短句往往')
    console.log('轮流出现（时间紧→行动→做→时间紧），单句占比反而不高，连续同句更是没有。')
    console.log('所以要定阈值就定短句占比与丰富度，别指望「找重复」能抓到它。')
  }
  console.log('')
  console.log('最像退化却漏网的块（按 topShare 排）：')
  for (const row of skipped.filter(r => !r.hit).sort((a, b) => b.topShare - a.topShare).slice(0, 8)) {
    console.log(`  seq ${row.seq}  ${row.chars} 字  ${row.count} 句  top=${row.topShare} 短=${row.shortShare} 重复=${row.repeatShare} lrs=${row.lrs}`)
  }
}

if (opt.apply) {
  const yml = join(ROOT, 'cordis.patch.yml')
  if (!existsSync(yml)) {
    console.error(`找不到 ${yml}，没法写回`)
    process.exit(1)
  }
  copyFileSync(yml, `${yml}.bak-calibrate-${Date.now()}`)
  console.log('')
  console.log(`备份已写: ${yml}.bak-calibrate-*`)
  console.log('注意：建议阈值只写进报告，不自动改配置——阈值是行为变更，得人看过再定。')
}
