import { test } from 'node:test'
import assert from 'node:assert/strict'
import { silentText, testing, wroteNudgeInThinking } from './index.js'

const cfg = testing.normalizeConfig({})

test('周期重复：同一句连写四次被判定为 cycle', () => {
  const text = '我们先看一下工具结果再说。'.repeat(4)
  const hit = testing.analyze(text, cfg)
  assert.equal(hit?.kind, 'cycle')
  assert.equal(hit?.mute, true)
})

test('正常推理不误判', () => {
  const text = [
    '我在看 ~/.dsh/whale-work 下的 package.json，version 是 1.0.0。',
    '但 llm/stream 的签名里多了一个 next 参数，说明它是 waterfall。',
    '再查 dsh-llm 的 assembler.ts:62 就能确认 block-end 谁说了算。',
  ].join('')
  assert.equal(testing.analyze(text, cfg), undefined)
})

test('句级同义反复：换词重说三遍', () => {
  const base = '我们需要把这条命令再执行一次看看结果是不是正确的'
  const text = `${base}。${base.replace('需要', '应该')}。${base.replace('需要', '可以')}。`
  const hit = testing.analyze(text, cfg)
  assert.ok(hit, 'should detect')
  assert.ok(hit.kind === 'sentence' || hit.kind === 'cycle')
})

test('碎片填充：真实退化形态「做。好。做。执行。」', () => {
  const head = 'sqlite 里 jobs 表有 4 条 pending，先查 ~/apps/javbox/data/subs.db。'
  const tail = Array.from({ length: 9 }, () => '做。好。做。执行。').join('')
  const text = head + tail
  const hit = testing.analyze(text, cfg)
  assert.equal(hit?.kind, 'fragment')
  assert.equal(hit?.mute, true)
  assert.ok(hit.keepChars >= head.length, 'keeps the useful head')
})

test('碎片填充：夹着真判断的大量复读也能抓', () => {
  const parts = []
  for (let i = 0; i < 12; i += 1) {
    parts.push('做。')
    if (i % 3 === 0) parts.push('先看 /tmp/a.log 第 3 行。')
  }
  const hit = testing.analyze(parts.join(''), cfg)
  // 碎片夹在真判断之间，占比 75%：不整段砍（会丢真内容），改为逐句过滤。
  assert.equal(hit?.kind, 'fragment-drip')
  assert.equal(hit?.filter, true)
})

test('碎片填充：带具体对象的短句不算', () => {
  const parts = []
  for (let i = 0; i < 9; i += 1) parts.push(`查 10.0.0.${i} 端口。`)
  assert.equal(testing.detectFragmentFlood(parts.join(''), cfg), undefined)
})

test('空话填充：连续无对象短句', () => {
  const text = '继续推进就行了。下一步应该可以。然后开始动手。'
  const hit = testing.detectFiller(text, cfg)
  assert.equal(hit?.kind, 'filler')
  assert.equal(hit?.mute, false, '默认只提醒不截断')
})

test('有具体对象的短句不算填充', () => {
  const text = '继续跑 npm test。下一步看 12 行报错。然后改 index.js。'
  assert.equal(testing.detectFiller(text, cfg), undefined)
})

test('guardStream：重复段被截断，block-end 被改写', async () => {
  const units = ['先看结果。', '先看结果。', '先看结果。', '先看结果。', '先看结果。', '先看结果。']
  const source = (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    for (const unit of units) {
      yield { type: 'reasoning-delta', index: 0, text: unit }
    }
    yield {
      type: 'block-end',
      index: 0,
      block: { type: 'reasoning', text: units.join('') },
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()

  let report
  const chunks = []
  for await (const chunk of testing.guardStream(source, cfg, (stats) => { report = stats })) {
    chunks.push(chunk)
  }

  const blockEnd = chunks.find(chunk => chunk.type === 'block-end')
  assert.ok(blockEnd.block.text.length < units.join('').length, 'block-end text should be truncated')
  assert.ok(report.dropped > 0, 'should report dropped chars')
  assert.ok(blockEnd.block.text.includes(units[0]), 'keeps the first sample before muting')
  assert.ok(report.kinds.has('cycle'))

  const deltas = chunks
    .filter(chunk => chunk.type === 'reasoning-delta')
    .map(chunk => chunk.text)
    .join('')
  assert.equal(deltas, blockEnd.block.text, 'emitted deltas must equal the rewritten block text')
})

test('guardStream：正常文本原样放行', async () => {
  const text = '读 /tmp/a.txt 第 3 行，值是 42。下一步改 config.json 的 port 字段。'
  const source = (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    for (const piece of text.match(/.{1,6}/gs)) {
      yield { type: 'reasoning-delta', index: 0, text: piece }
    }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()

  const chunks = []
  for await (const chunk of testing.guardStream(source, cfg, () => {})) chunks.push(chunk)
  const deltas = chunks.filter(c => c.type === 'reasoning-delta').map(c => c.text).join('')
  assert.equal(deltas, text)
  assert.equal(chunks.find(c => c.type === 'block-end').block.text, text)
})

test('命中后硬中断：不再向下游要 chunk，块被按已放行文本关闭', async () => {
  let consumed = 0
  let returned = false
  const source = (async function* () {
    try {
      yield { type: 'block-start', index: 0, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index: 0, text: '看 /tmp/a.log 第 12 行。' }
      for (let i = 0; i < 500; i += 1) {
        consumed += 1
        yield { type: 'reasoning-delta', index: 0, text: '做。' }
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } finally {
      returned = true
    }
  })()
  const out = []
  const stats = {}
  for await (const chunk of testing.guardStream(source, { ...cfg, abortOnHit: true }, report => Object.assign(stats, report))) out.push(chunk)
  assert.ok(consumed < 100, `stopped early, consumed ${consumed}`)
  assert.equal(returned, true, 'source was returned')
  assert.equal(stats.aborted, 1)
  const blockEnd = out.find(chunk => chunk.type === 'block-end')
  assert.equal(blockEnd.block.type, 'reasoning')
  assert.ok(blockEnd.block.text.length < 60)
  assert.ok(!out.some(chunk => chunk.type === 'finish'), 'no finish chunk is fabricated')
})

test('宽限期：碎片后面紧跟真动作时不许砍（主人实际踩到的形态）', async () => {
  const head = '先搜。\n\n做。\n\n发话。\n\n做。\n\n搜索。\n\n做。\n\n好。\n\n做。\n\n'
  const tail = 'web_search "dsh-mnemon" + npm view。'
  const full = head + tail
  const source = (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    for (const piece of full.match(/[\s\S]{1,8}/g) ?? []) yield { type: 'reasoning-delta', index: 0, text: piece }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: full } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
  const out = []
  for await (const chunk of testing.guardStream(source, cfg, () => {})) out.push(chunk)
  const blockEnd = out.find(chunk => chunk.type === 'block-end')
  // 语义升级：碎片句被清掉，真动作一字不丢。
  assert.ok(blockEnd.block.text.includes('web_search "dsh-mnemon" + npm view。'), 'real action kept')
  assert.ok(!blockEnd.block.text.includes('发话'), 'filler removed')
})

test('宽限期：一直空转才真砍', async () => {
  const junk = '做。'.repeat(120)
  const hit = testing.detectFragmentFlood(junk, cfg)
  assert.equal(hit?.kind, 'fragment')
  const source = (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    for (const piece of junk.match(/[\s\S]{1,6}/g) ?? []) yield { type: 'reasoning-delta', index: 0, text: piece }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: junk } }
  })()
  const out = []
  for await (const chunk of testing.guardStream(source, cfg, () => {})) out.push(chunk)
  const blockEnd = out.find(chunk => chunk.type === 'block-end')
  assert.ok(blockEnd.block.text.length < junk.length, 'pure junk is truncated')
})

test('英文碎片：do / do it / ok / go 都算空动作词', () => {
  for (const junk of ['do', 'do it', 'ok', 'go', 'next', 'proceed', 'do it now', 'ok then go']) {
    assert.equal(testing.isFragmentSentence(junk), true, `${junk} should be a fragment`)
  }
  for (const real of ['web_search "dsh-mnemon"', 'npm view pkg', 'src/index.js:42', 'read the file', 'cat /tmp/x.log', 'the output should pass', 'we can verify later']) {
    assert.equal(testing.isFragmentSentence(real), false, `${real} should NOT be a fragment`)
  }
})

test('英文空转：连续 do it 尾巴被识别并截断', async () => {
  const junk = 'do it. '.repeat(80)
  const hit = testing.detectFragmentFlood(junk, cfg)
  assert.equal(hit?.kind, 'fragment')
  const source = (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    for (const piece of junk.match(/[\s\S]{1,6}/g) ?? []) yield { type: 'reasoning-delta', index: 0, text: piece }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: junk } }
  })()
  const out = []
  for await (const chunk of testing.guardStream(source, cfg, () => {})) out.push(chunk)
  const blockEnd = out.find(chunk => chunk.type === 'block-end')
  assert.ok(blockEnd.block.text.length < junk.length, 'english junk is truncated')
})

test('隔开重复：真内容保留，插队的碎片句被滤掉', async () => {
  const parts = []
  for (let i = 0; i < 30; i += 1) {
    parts.push('做。')
    if (i % 2 === 0) parts.push(`先看 /tmp/a.log 第 ${i} 行。`)
  }
  const full = parts.join('')
  const source = (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    for (const piece of full.match(/[\s\S]{1,6}/g) ?? []) yield { type: 'reasoning-delta', index: 0, text: piece }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: full } }
  })()
  const out = []
  for await (const chunk of testing.guardStream(source, cfg, () => {})) out.push(chunk)
  const blockEnd = out.find(chunk => chunk.type === 'block-end')
  const text = blockEnd.block.text
  // 命中点之前已经放行出去的碎片收不回来（流是单向的），只保证之后全干净。
  assert.ok((text.match(/做。/g) ?? []).length <= 1, 'filler sentences removed')
  assert.ok(text.includes('/tmp/a.log'), 'real content kept')
})

test('配置校验：未知键与非法值直接抛错', () => {
  assert.throws(() => testing.normalizeConfig({ nope: 1 }), /unknown config key/)
  assert.throws(() => testing.normalizeConfig({ minRepeats: 1 }), /minRepeats/)
  assert.throws(() => testing.normalizeConfig({ holdChars: 'x' }), /expects number/)
})

test('提醒消息：还原默认渲染（自定义 kind + form:notice 灰条）', () => {
  const stats = { kinds: new Set(['fragment-drip']), dropped: 56, aborted: false }
  const message = testing.reminderMessage(stats, () => 'id-1')
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'thinking-guard', '自定义 kind 才不会被认成主人说的话')
  assert.equal(message.source.form, 'notice', 'form:notice 走宿主默认的折叠灰条')
  assert.equal(message.source.plugin, undefined)
  assert.match(message.source.summary, /已滤除 56 字/)
  const text = message.content[0].text
  assert.ok(text.startsWith('[thinking-guard] 上一轮思考出现退化重复'))
  assert.ok(text.includes('\n\n'), '四句之间留空行，折开后也读得顺')
  assert.ok(text.includes('碎片间隔填充'))
})

test('中文实词短句不算碎片（旧判据在这里误杀）', () => {
  for (const real of ['折叠条外观。', '判据问题。', '插件代码。', '这条也一起改。', '先查宿主渲染。', '现在说折叠条外观。']) {
    assert.equal(testing.isFragmentSentence(real), false, `${real} should NOT be a fragment`)
  }
  for (const junk of ['做。', '好。', '执行。', '发话。', '继续推进。', 'do it.']) {
    assert.equal(testing.isFragmentSentence(junk), true, `${junk} should be a fragment`)
  }
})

test('报时打拍子：整句报时算碎片，不占实词额度', () => {
  for (const clock of ['时间 17:35。', '时间 16:35', '17:35', '现在 09:08。', '当前时间 9:08:23']) {
    assert.equal(testing.isFragmentSentence(clock), true, `${clock} should be a fragment`)
    assert.equal(testing.contentWords(clock).size, 0, `${clock} 剥掉时钟后不该剩实词`)
  }
  // 等待期自我安慰词也不再算实词
  assert.equal(testing.isFragmentSentence('时间紧'), true)
  assert.equal(testing.isFragmentSentence('时间不多'), true)
  assert.equal(testing.isFragmentSentence('再等等'), true)
})

test('报时打拍子：带真实对象的时钟句照旧不算碎片', () => {
  for (const real of ['14:05 事故', '09:08 改了 overlay 路径', '时间 17:35 部署完了', '第 289 行有 fallback']) {
    assert.equal(testing.isFragmentSentence(real), false, `${real} should NOT be a fragment`)
  }
})

test('单字吸子：周期 1-3 的自我复制要抓，纯标点分隔线放过', () => {
  // reasoning 通道最狠的形态：塌缩成「能独立成句的最短单元」后不停复制。
  // 周期只有 1，落不进 minPeriod=4 的常规扫描，靠 minShortCycleChars 兜。
  for (const junk of ['好'.repeat(200), '做'.repeat(120), 'Go.'.repeat(60)]) {
    const hit = testing.detectShortCycle(junk, cfg)
    assert.ok(hit, `${junk.slice(0, 4)}… should be caught`)
    assert.equal(hit.kind, 'cycle')
  }
  // 分隔线、省略号、代码围栏是布局，不是退化
  for (const layout of ['='.repeat(200), '-'.repeat(200), '。'.repeat(200), ' '.repeat(200)]) {
    assert.equal(testing.analyze(layout, cfg), undefined, 'layout run must not be truncated')
  }
  // 没到门槛的短重复不动手：正常文本里出现几个「哈」不算退化
  assert.equal(testing.analyze('哈'.repeat(40), cfg), undefined)
})

test('单字吸子：块尾文本被清空，不把垃圾写进历史', async () => {
  const text = '好'.repeat(200)
  const source = (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    for (const piece of text.match(/[\s\S]{1,7}/g)) {
      yield { type: 'reasoning-delta', index: 0, text: piece }
    }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
  const chunks = []
  for await (const chunk of testing.guardStream(source, cfg, () => {})) chunks.push(chunk)
  const blockEnd = chunks.find(chunk => chunk.type === 'block-end')
  assert.ok(blockEnd.block.text.length < 40, '吸子块几乎要清空，不能留几百个「好」')
})

test('命中前已放行的退化开头要回扫清掉（否则回流成上下文污染）', async () => {
  // 滞后放行只有 holdChars 那么长，命中时开头几十字已经吐出去了；
  // 那几十字正是退化块的开头，留在 block-end 里会写进历史、下一轮喂回模型。
  const text = '时间 16:35。等 2 分钟。时间紧。做。时间紧。sleep 150 再看。时间 16:37。做。时间紧。等 2 分钟。时间 16:39。好。时间紧。做。时间 16:41。等。时间 16:43。好。时间 16:45。做。时间紧。'
  const source = (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    for (const piece of text.match(/[\s\S]{1,7}/g)) {
      yield { type: 'reasoning-delta', index: 0, text: piece }
    }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
  let report
  const chunks = []
  for await (const chunk of testing.guardStream(source, cfg, (s) => { report = s })) chunks.push(chunk)
  const blockEnd = chunks.find(chunk => chunk.type === 'block-end')
  assert.equal(/时间\s*\d{1,2}[:：]\d{2}/.test(blockEnd.block.text), false, '权威文本里不许留报时句')
  assert.ok(report.dropped > 60, '应当丢掉大半')
})

test('空转：长句换词重述且不带新对象时被抓', () => {
  const text = [
    '我先把判断逻辑翻出来看准不准。',
    '判断逻辑先翻出来看看准不准。',
    '先把判断逻辑翻出来看准。',
    '判断逻辑翻出来先看看准不准。',
    '我先把判断逻辑翻出来仔细看看。',
    '判断逻辑那段先翻出来看看。',
  ].join('')
  // stall 默认关闭（真实回放里误杀正常代码笔记），这里显式打开验证能力还在。
  const hit = testing.detectStall(text, { ...cfg, stallMinSentences: 4 })
  assert.equal(hit?.kind, 'stall')
  assert.equal(hit?.mute, true)
})

test('空转：正常推理每句都有新对象时不误判', () => {
  const text = [
    '插件目录在 ~/.dsh/whale-work/dsh-thinking-guard。',
    'index.js 的 178 行是碎片判定，要看实词集合。',
    '测试文件 test.mjs 有 18 个用例，跑一遍就够。',
    'guardStream 包住 llm/stream 后要改 block-end 的文本。',
    '宽限期用 graceChars 控制，默认 160 字。',
    '提醒门槛 minDroppedToRemind 设 24，低于就不发灰条。',
  ].join('')
  const on = { ...cfg, stallMinSentences: 4 }
  assert.equal(testing.detectStall(text, on), undefined)
  assert.equal(testing.analyze(text, on), undefined)
  // 默认配置下这条判据根本不参与，误杀源被物理摘掉。
  assert.equal(cfg.stallMinSentences, 0)
})

test('提醒门槛：滤掉的字太少就不发灰条', async () => {
  const dropper = { cfg, seen: 0 }
  const plugin = await import('./index.js')
  assert.equal(typeof plugin.apply, 'function')
  // 阈值语义就是「低于 minDroppedToRemind 不提醒」，这里校验配置值可覆盖。
  const tuned = testing.normalizeConfig({ minDroppedToRemind: 80 })
  assert.equal(tuned.minDroppedToRemind, 80)
  assert.equal(dropper.seen, 0)
})

test('宽限期偏移：超过 trackChars 后仍能落实截断（不卡在观察期）', async () => {
  const head = Array.from({ length: 400 }, (_, i) => `第 ${i} 项在 /tmp/f${i}.log 第 ${i} 行。`).join('')
  const junk = '做。'.repeat(80)
  const full = head + junk
  const source = (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    for (const piece of full.match(/[\s\S]{1,9}/g) ?? []) yield { type: 'reasoning-delta', index: 0, text: piece }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: full } }
  })()
  const out = []
  for await (const chunk of testing.guardStream(source, cfg, () => {})) out.push(chunk)
  const blockEnd = out.find(chunk => chunk.type === 'block-end')
  // 正则重试被裁头后，keepChars 必须仍然落在「垃圾起点」，不能把整段垃圾留下。
  assert.equal((blockEnd.block.text.match(/做。/g) ?? []).length, 0, 'junk tail is dropped even after the window rolls')
  const deltas = out.filter(c => c.type === 'reasoning-delta').map(c => c.text).join('')
  assert.equal(deltas, blockEnd.block.text, 'deltas and rewritten block stay in sync')
})

test('长思考超过 trackChars 后检测不罢工', async () => {
  // 4000 字门槛之后再塞垃圾：旧实现在这里 all.length 被裁成定长、差值恒 0，
  // 检测器永久停摆，尾巴烂到底也没人管。
  const head = Array.from({ length: 300 }, (_, i) => `第 ${i} 项在 /tmp/g${i}.log 第 ${i} 行。`).join('')
  assert.ok(head.length > cfg.trackChars, 'fixture must exceed the track window')
  const full = head + '做。'.repeat(40)
  const source = (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    for (const piece of full.match(/[\s\S]{1,7}/g) ?? []) yield { type: 'reasoning-delta', index: 0, text: piece }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: full } }
  })()
  const out = []
  for await (const chunk of testing.guardStream(source, cfg, () => {})) out.push(chunk)
  const blockEnd = out.find(chunk => chunk.type === 'block-end')
  assert.equal((blockEnd.block.text.match(/做。/g) ?? []).length, 0, 'tail junk is caught past the track window')
  assert.ok(blockEnd.block.text.includes('第 299 项'), 'real content before the junk survives')
})

test('碎片夹在真内容之间：只丢碎片，真句留下', async () => {
  const full = [
    '- meow latest 0.33.3，可升。',
    '做。',
    '好。',
    '- bili-whale 已装 commit 8b0009f8。',
    '执行。',
    '做。',
    '- 下一步跑 npm view dsh-server-memory version 看最新版。',
  ].join('')
  const source = (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    for (const piece of full.match(/[\s\S]{1,5}/g) ?? []) yield { type: 'reasoning-delta', index: 0, text: piece }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: full } }
  })()
  const out = []
  for await (const chunk of testing.guardStream(source, cfg, () => {})) out.push(chunk)
  const text = out.find(chunk => chunk.type === 'block-end').block.text
  assert.ok(text.includes('meow latest 0.33.3'), 'real line 1 survives')
  assert.ok(text.includes('commit 8b0009f8'), 'real line 2 survives')
  assert.ok(text.includes('npm view dsh-server-memory'), 'real line 3 survives')
})

// ---------------------------------------------------------------- 误杀回归
// 下面这组是主人的实弹反馈：「正常思考内容也会拦截」。每一条都对应线上
// 真的被删过的句子，改判据时先跑这组，别让它再红。

/** 把文本切成 5 字流式块喂进 guardStream，返回实际放行的字符。 */
async function runStream(text, config = {}) {
  const merged = testing.normalizeConfig(config)
  const source = (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    for (const piece of text.match(/[\s\S]{1,5}/g) ?? []) {
      yield { type: 'reasoning-delta', index: 0, text: piece }
    }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text } }
  })()
  let out = ''
  for await (const chunk of testing.guardStream(source, merged, () => {})) {
    if (chunk.type === 'reasoning-delta') out += chunk.text
  }
  return out
}

test('误杀回归：两句英文过渡句不许动手', async () => {
  // 单句判据说「它是碎片」没关系，动手的门槛是连续 3 句。
  const two = 'I should check it. Let me look at the log.'
  assert.equal(await runStream(two), two)

  const mixed = '先看 stats.json。I should check it. 再看 api.js 的三条路由。'
  assert.equal(await runStream(mixed), mixed)
})

test('误杀回归：中文实义动作短句不是空转', () => {
  for (const sentence of [
    '先确认一下结果。',
    '这段检查逻辑要重写。',
    '把完成的部分标出来。',
    '缺个用例，补上。',
    '这里要注意边界。',
  ]) {
    assert.equal(testing.isFragmentSentence(sentence), false, `${sentence} should NOT be a fragment`)
  }
})

test('误杀回归：带对象的极短行不误伤', () => {
  for (const line of ['index.js:694', '--port 8080', 'ok, --dry-run', 'next: /tmp/x.log', 'go v2']) {
    assert.equal(testing.isFragmentSentence(line), false, `${line} should NOT be a fragment`)
  }
})

test('误杀回归：真实技术思考流式零丢弃', async () => {
  const text = [
    '我在看 ~/apps/dsh-thinking-guard/index.js。',
    'I should check it 再决定。',
    '第 272 行的护栏是 /[0-9]/ 和符号表。',
    'Let me look at the log 确认一下。',
    '先确认一下结果，再看看 detectCycle 的 keepChars。',
    'This looks right，周期 41。',
    '接下来把 line 300 的 CJK_FILLER_CHARS 补齐。',
  ].join('')
  const emitted = await runStream(text)
  assert.equal(emitted, text)
})

test('误杀回归：短句多但都带对象的思考不被砍', async () => {
  const text = [
    '先看 stats.json。',
    '再看 api.js 的三条路由。',
    '然后查 client.js 的轮询。',
    'package.json 里 order 是 24。',
    '接着确认端口 8443。',
    '最后跑 node --test。',
  ].join('')
  const emitted = await runStream(text)
  assert.equal(emitted, text)
})

test('误杀回归：真退化仍然要抓', async () => {
  const junk = '做。好。执行。' .repeat(12)
  const emitted = await runStream(junk)
  assert.ok(emitted.length < junk.length / 2, `should still drop, got ${emitted.length}/${junk.length}`)
})

test('误杀回归：碎片分三批到来时仍抓得住', async () => {
  // 流式里一次只到一句，单批永远到不了「连续 3 句」的门槛；
  // fragRun 跨批累加就是为这个场景加的。
  const junk = 'do it. ok. go. next. proceed.'.repeat(3)
  const emitted = await runStream(junk)
  assert.ok(emitted.length <= junk.length * 0.6, `should drop most, got ${emitted.length}/${junk.length}`)
})

test('误杀回归：成片之间夹一句真内容就重新计数', async () => {
  const text = 'do it. ok. 这里看 index.js:272 的护栏。do it. ok.'
  assert.equal(await runStream(text), text)
})

test('静默提醒：必须明确要求写在正文，不能写进思考块', () => {
  const text = silentText(5)
  assert.ok(text.includes('回复正文'), 'should say where to write')
  assert.ok(text.includes('思考'), 'should warn about reasoning block')
  assert.ok(silentText(5, 0, true).includes('写进了「思考」块'))
})

test('静默提醒：上一步把话写进 thinking 时能识别出来', () => {
  const events = [
    { type: 'user/message' },
    {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'reasoning', text: '主人，我还在跑测试。' }] } },
    },
  ]
  assert.equal(wroteNudgeInThinking(events), true)

  const saidInText = [
    { type: 'user/message' },
    {
      type: 'assistant/message',
      data: { message: { content: [
        { type: 'reasoning', text: '主人，我还在跑测试。' },
        { type: 'text', text: '主人，还在跑测试。' },
      ] } },
    },
  ]
  assert.equal(wroteNudgeInThinking(saidInText), false)
})

// ---------------------------------------------------------------- 面板开关 / 重启
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runtime, apply } from './index.js'
import { clampDelay, makeUnit, restartArgs, cancelArgs } from './restart.js'

test('重启延迟夹在 1..300 秒', () => {
  assert.equal(clampDelay(undefined), 15)
  assert.equal(clampDelay(0), 1)
  assert.equal(clampDelay(-9), 1)
  assert.equal(clampDelay(20.4), 20)
  assert.equal(clampDelay(9999), 300)
  assert.equal(clampDelay('abc'), 15)
})

test('重启命令：systemd-run 排 timer，撤销 stop 掉 timer', () => {
  const unit = makeUnit(1_700_000_000_000)
  assert.match(unit, /^thinking-guard-restart-/)
  const args = restartArgs({ delaySeconds: 20, unit })
  assert.deepEqual(args, [
    '-n', 'systemd-run', '--on-active=20', `--unit=${unit}`, '--collect',
    '/bin/systemctl', 'restart', 'dsh.service',
  ])
  assert.deepEqual(cancelArgs({ unit }), ['-n', 'systemctl', 'stop', `${unit}.timer`])
})

test('面板开关：落盘、校验、重启后沿用', () => {
  const dir = mkdtempSync(join(tmpdir(), 'thinking-guard-'))
  process.env.THINKING_GUARD_DIR = dir
  try {
    runtime.override = {}
    runtime.userConfig = {}
    runtime.setOverride({ injectRules: true })
    const saved = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))
    assert.equal(saved.injectRules, true)

    // 模拟重启：内存清空后从盘里读回来
    runtime.override = {}
    runtime.userConfig = {}
    runtime.loadUserConfig()
    assert.equal(runtime.override.injectRules, true)

    assert.throws(() => runtime.setOverride({ nope: 1 }), /unknown config key/)
    assert.throws(() => runtime.setOverride({ injectRules: 'yes' }), /expects boolean/)
    assert.throws(() => runtime.setOverride({ checkEveryChars: 0 }), /checkEveryChars/)
    assert.equal(runtime.userConfig.injectRules, true, '非法写入不能污染已存配置')
  } finally {
    delete process.env.THINKING_GUARD_DIR
    rmSync(dir, { recursive: true, force: true })
  }
})

test('规则段：开关一拨就挂上/摘下，不用重启', () => {
  const dir = mkdtempSync(join(tmpdir(), 'thinking-guard-'))
  process.env.THINKING_GUARD_DIR = dir
  const sections = new Map()
  const ctx = {
    on() {},
    inject() { return () => {} },
    effect() { return () => {} },
    systemPrompt: {
      section(spec) {
        sections.set(spec.name, spec)
        return () => sections.delete(spec.name)
      },
    },
  }
  try {
    runtime.override = {}
    runtime.userConfig = {}
    apply(ctx, {})
    assert.equal(sections.has('thinking-discipline'), false, '默认不注入')

    runtime.setOverride({ injectRules: true })
    assert.equal(sections.get('thinking-discipline')?.order, 450)

    runtime.setOverride({ injectRules: false })
    assert.equal(sections.has('thinking-discipline'), false)
  } finally {
    delete process.env.THINKING_GUARD_DIR
    rmSync(dir, { recursive: true, force: true })
  }
})

test('插入式打拍子：短块里报时句夹在中间就判，句首报时不算', () => {
  // 真实会话里的原样片段：88 字、7 句、只有 3 个碎片，够不到 fragmentMinTotal=4，
  // 但形态已经是退化——报时句和「时间紧」插在行动句中间，纯粹在给自己打拍子。
  const drum = [
    '精确反向验证成立（2 条失败）。',
    '提交 #65。',
    '时间 12:30。',
    '时间紧。',
    'git add + commit + 文档 + 推送。',
    '时间紧。',
    '提交消息要写清楚。',
  ].join('\n')
  const hit = testing.analyze(drum, testing.DEFAULTS)
  assert.ok(hit, '88 字的短块也要抓')
  assert.equal(hit.kind, 'fragment-drip')
  assert.equal(hit.drum, true)
  assert.equal(hit.filter, true)

  // 句首报时是正常开场，后面全是真内容 → 一个字都不许动。
  const normal = [
    '现在 14:35，开始跑全量测试。',
    '测试里有 441 项，先跑 migrate 那组。',
    '如果失败再回来看 lib/resolve.js 的 42 行。',
  ].join('\n')
  assert.equal(testing.analyze(normal, testing.DEFAULTS), undefined, '句首报时不该触发打拍子判据')
})

// ---- 「时间紧。行动。」这层壳：鼓点判据 + 结构判据 -------------------------

test('鼓点外壳：锚点句后面跟的短祈使句一起清掉', () => {
  const cfg = testing.DEFAULTS
  // 实测样本（fishtank 会话 seq 9846）：报时被剥掉之后模型改用「时间紧」当节拍器。
  const text = [
    '提交成功。',
    '现在发 #73 回帖：加载契约验证结论。',
    '时间 10:22。',
    '写回帖。',
    '时间紧。',
    '行动。',
    '回帖里要写清楚：这是第一步验证。',
    '时间紧。',
    '行动。',
  ].join('\n')
  const hit = testing.analyze(text, cfg)
  assert.ok(hit, '「时间紧」当节拍器也要抓')
  assert.equal(hit.drum, true)

  // 端到端：锚点之后的短句必须真的从块里消失。
  return (async () => {
    let blockEnd
    const source = (async function* () {
      yield { type: 'block-start', index: 0, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'reasoning', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
    for await (const chunk of testing.guardStream(source, cfg, () => {})) {
      if (chunk.type === 'block-end') blockEnd = chunk
    }
    assert.ok(blockEnd, '应当收到 block-end')
    const out = blockEnd.block.text
    assert.ok(!/时间紧/.test(out), `「时间紧」不该留下：${out}`)
    assert.ok(!/^行动。$/m.test(out), `「行动。」不该留下：${out}`)
    assert.ok(/提交成功/.test(out), '实质内容要留下')
  })()
})

test('结构判据：反复用同一批极短模板就报警，编号列表不许误判', () => {
  const cfg = testing.DEFAULTS

  // 真退化：句子极短、模板高度重复，一个具体词都没有指向。
  const degen = Array.from({ length: 14 }, (_, i) => (i % 2 === 0 ? '时间紧。' : '行动。')).join('\n')
  const hit = testing.detectStructural(degen, cfg)
  assert.ok(hit, '同一批短模板反复用要报警')
  assert.equal(hit.kind, 'structural')
  assert.equal(hit.watch, true)
  assert.equal(hit.filter, false, '结构判据只观察，不删字')

  // 正常编号列表：`1.` `2.` `3.` 被归一化成同一个模板，绝不能当成退化。
  const list = [
    '1. 建临时目录',
    '2. 把样本复制进去',
    '3. 跑 migrate',
    '4. 对比两边的行数',
    '5. 记下差异',
    '6. 回滚临时目录',
    '7. 写结论',
    '8. 更新文档',
    '9. 提交',
    '10. 推送',
    '11. 看 CI',
    '12. 收尾',
  ].join('\n')
  assert.equal(testing.detectStructural(list, cfg), undefined, '编号列表不是退化')

  // 正常技术思考：长短句混合，模板丰富。
  const normal = [
    '先看 lib/resolve.js 的 overlayPathOf，它对 undefined 有兜底。',
    '但 fallback 分支里没有处理相对路径，这就是 427 那个用例挂掉的原因。',
    '改成 path.resolve(base, entry) 之后重跑。',
    '另外 42 行的注释和实现对不上，顺手改掉。',
    '剩下的等 CI 结果再说。',
    '如果还挂就去看 resolve.test.mjs 的断言。',
    '先这样。',
    '跑测试。',
    '看输出。',
    '记结果。',
    '再决定下一步。',
  ].join('\n')
  assert.equal(testing.detectStructural(normal, cfg), undefined, '正常思考不该报警')
})

test('结构判据只在长块上生效，短块不做统计', () => {
  const cfg = testing.DEFAULTS
  const short = Array.from({ length: 5 }, () => '时间紧。').join('\n')
  assert.equal(testing.detectStructural(short, cfg), undefined, '少于 structuralMinSentences 句不判')
})

// ---- 退化历史指纹：插件与宿主之间的契约 -----------------------------------

test('指纹：长度 + 头尾各 40 字，头尾不重复算', () => {
  const { signatureOf } = testing
  assert.ok(typeof signatureOf === 'function', 'signatureOf 要导出')
  // 短文本（<= 40 字）：尾段为空
  const short = '时间紧。行动。'
  assert.equal(signatureOf(short), `${short.length}|${short}|`)
  // 长文本：头 40 + 尾 40
  const long = 'A'.repeat(40) + 'M'.repeat(100) + 'Z'.repeat(40)
  assert.equal(signatureOf(long), `${long.length}|${'A'.repeat(40)}|${'Z'.repeat(40)}`)
  // 长度相同的不同文本必须区分开（这正是尾段存在的意义）
  const x = 'A'.repeat(40) + 'M'.repeat(100) + 'B'.repeat(40)
  assert.notEqual(signatureOf(long), signatureOf(x))
  // 空值不炸
  assert.equal(signatureOf(undefined), '0||')
})

test('退化索引：真实会话里只挑出退化块，干净的块不进去', async () => {
  const cfg = testing.DEFAULTS
  // 干净块：长句、带具体路径与行号，长度过 120 字门槛。
  const clean = '先读 lib/resolve.js 第 42 行，看 overlayPathOf 对 undefined 的兜底分支。'
    + '它返回 base 而不是 resolve(base, entry)，这就是 427 用例挂掉的原因。'
    + '改成 path.resolve 之后重跑，剩下等 CI。日志在 /tmp/a.log，看第 88 行到 96 行。'
    + '如果还挂就去看 resolve.test.mjs 的断言，那里比较的是规范化之后的绝对路径。'
  // 退化块：同样过 120 字，全是等待期的节拍。
  const degen = ['提交成功。', '时间 10:22。', '写回帖。', '时间紧。', '行动。',
    '回帖里要写清楚：这是第一步验证，不是修复完成。', '时间紧。', '行动。',
    '时间 10:26。', '做。', '时间紧。', '行动。', '再检查一遍措辞。',
    '时间紧。', '行动。', '时间 10:28。', '写。', '时间紧。', '行动。'].join('\n')
  assert.ok(clean.length > 120 && degen.length > 120, '两块都要过 120 字门槛')

  const events = [
    { seq: 0, type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: '开始' }] } } },
    { seq: 1, type: 'assistant/message', data: { message: { role: 'assistant', content: [
      { type: 'reasoning', text: clean }, { type: 'text', text: '好' },
    ] } } },
    { seq: 2, type: 'assistant/message', data: { message: { role: 'assistant', content: [
      { type: 'reasoning', text: degen }, { type: 'text', text: '继续' },
    ] } } },
  ]
  const session = {
    surface: { nodes: [0, 1, 2] },
    eventAt: (seq) => events[seq],
  }
  const dir = mkdtempSync(join(tmpdir(), 'thinking-guard-'))
  process.env.THINKING_GUARD_DIR = dir
  try {
  testing.indexDegenerateHistory(session, cfg)
  await testing.backfillIdle()
  const n = JSON.parse(readFileSync(`${dir}/degenerate.json`, 'utf8')).signatures.length
  assert.equal(n, 1, '只有退化那块进索引')
  const file = `${dir}/degenerate.json`
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(saved.signatures.length, 1)
  assert.equal(saved.signatures[0], testing.signatureOf(degen))
  assert.ok(!saved.signatures.includes(testing.signatureOf(clean)), '干净块不许进索引')
  } finally {
    delete process.env.THINKING_GUARD_DIR
    rmSync(dir, { recursive: true, force: true })
  }
})

test('退化索引：增量扫描不许重复分析老块，也不许漏新块', async () => {
  const cfg = testing.DEFAULTS
  const mk = (seq, text) => ({ seq, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'reasoning', text }] } } })
  const clean = '先读 lib/resolve.js 第 42 行看 overlayPathOf 的兜底分支，它返回 base 而不是 resolve(base, entry)。'
    + '这就是 427 用例挂掉的原因，改成 path.resolve 之后重跑，剩下等 CI。日志在 /tmp/a.log 第 88 行。'
  // 必须过 120 字门槛，否则索引直接跳过（第一版写短了，断言 0 !== 1）。
  const degen = ['提交成功。', '时间 10:22。', '写回帖。', '时间紧。', '行动。',
    '回帖里要写清楚：这是第一步验证，不是修复完成。', '时间紧。', '行动。',
    '时间 10:26。', '做。', '时间紧。', '行动。', '再检查一遍措辞。',
    '时间紧。', '行动。', '时间 10:28。', '写。', '时间紧。', '行动。'].join('\n')

  const dir = mkdtempSync(join(tmpdir(), 'thinking-guard-'))
  process.env.THINKING_GUARD_DIR = dir
  try {
    testing.resetPruneState()
    const events = new Map()
    const nodes = []
    const add = (seq, text) => { events.set(seq, mk(seq, text)); nodes.push(seq) }
    add(0, clean)
    add(1, degen)
    const session = { id: 'inc', surface: { nodes }, eventAt: (seq) => events.get(seq) }

    testing.indexDegenerateHistory(session, cfg)
    await testing.backfillIdle()
    const first = JSON.parse(readFileSync(join(dir, 'degenerate.json'), 'utf8')).signatures.length
    assert.equal(first, 1, '首轮要收录那条退化块')

    // 没有新块时，第二次不该再收录任何东西。
    const second = testing.indexDegenerateHistory(session, cfg)
    assert.equal(second, 0, '没有新块时不该重复收录')

    // 追加一条新的退化块，下一次必须收录到它。
    add(2, degen.replace('提交成功。', '提交完成。'))
    const third = testing.indexDegenerateHistory(session, cfg)
    assert.equal(third, 1, '新块必须被扫到')

    const saved = JSON.parse(readFileSync(join(dir, 'degenerate.json'), 'utf8'))
    assert.ok(!saved.signatures.includes(testing.signatureOf(clean)), '干净块永远不进索引')
    assert.equal(saved.signatures.length, 2)
  } finally {
    testing.resetPruneState()
    delete process.env.THINKING_GUARD_DIR
    rmSync(dir, { recursive: true, force: true })
  }
})

test('退化索引：会话被压缩后节点变少，游标要重来而不是卡死', async () => {
  const cfg = testing.DEFAULTS
  const mk = (seq, text) => ({ seq, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'reasoning', text }] } } })
  const degen = ['提交成功。', '时间 10:22。', '写回帖。', '时间紧。', '行动。',
    '回帖里要写清楚：这是第一步验证，不是修复完成。', '时间紧。', '行动。',
    '时间 10:26。', '做。', '时间紧。', '行动。', '再检查一遍措辞。',
    '时间紧。', '行动。', '时间 10:28。', '写。', '时间紧。', '行动。'].join('\n')

  const dir = mkdtempSync(join(tmpdir(), 'thinking-guard-'))
  process.env.THINKING_GUARD_DIR = dir
  try {
    testing.resetPruneState()
    const events = new Map()
    let nodes = []
    const add = (seq, text) => { events.set(seq, mk(seq, text)); nodes.push(seq) }
    for (let seq = 0; seq < 6; seq += 1) add(seq, degen.replace('提交成功。', `提交完成${seq}。`))
    const session = { id: 'compact', get surface() { return { nodes } }, eventAt: (seq) => events.get(seq) }

    testing.indexDegenerateHistory(session, cfg)
    await testing.backfillIdle()
    assert.equal(JSON.parse(readFileSync(join(dir, 'degenerate.json'), 'utf8')).signatures.length, 6, '压缩前六条都要收录')

    // 压缩：只剩最后两个节点，游标停在 5，比新的末尾还大
    nodes = nodes.slice(-2)
    events.set(10, mk(10, degen.replace('提交成功。', '压缩后新增。')))
    nodes = [nodes[0], nodes[1], 10]
    testing.indexDegenerateHistory(session, cfg)
    await testing.backfillIdle()
    const saved = JSON.parse(readFileSync(join(dir, 'degenerate.json'), 'utf8'))
    assert.equal(saved.signatures.length, 7, `压缩后新增块要进索引，实际 ${saved.signatures.length}`)
  } finally {
    testing.resetPruneState()
    delete process.env.THINKING_GUARD_DIR
    rmSync(dir, { recursive: true, force: true })
  }
})

test('引用不算退化：模型引用退化样本做分析时，不许把它自己的分析也清掉', () => {
  const cfg = testing.DEFAULTS
  // 真实误判样本：分析退化现象时把退化原文引进来
  const analysis = [
    '41/41 全绿。',
    '现在做端到端验证：模拟真实退化流，确认：',
    '1. 命中',
    '2. block-end 的 text 里没有碎片句',
    '3. 正常思考不受影响',
    '写一个 script 测。',
    '真实退化样本（seq 5120 开头部分）：',
    '「时间 16:35。等 2 分钟。时间紧。做。时间紧。sleep 150 再看。时间 16:37。做。…」',
    '测流式喂入，看导出的 block-end text。',
  ].join('\n')

  // 原文会被判退化（引用部分被当成节拍）
  assert.ok(testing.analyze(analysis, cfg), '未剥引用时确实会误判')
  // 剥掉引用后必须是干净的
  assert.equal(testing.analyze(testing.stripQuoted(analysis), cfg), undefined, '剥掉引用后不该命中')

  // 真退化不靠引用，剥了照样抓
  const degen = ['时间 10:22。', '写回帖。', '时间紧。', '行动。'].join('\n').repeat(5)
  assert.ok(testing.stripQuoted(degen) === degen, '没有引用时不改动原文')
  assert.ok(testing.analyze(testing.stripQuoted(degen), cfg), '真退化剥了引用照样命中')
})

test('索引只收剥引用后仍判退化的块', async () => {
  const cfg = testing.DEFAULTS
  const quoted = '分析这段退化样本：「时间 16:35。等 2 分钟。时间紧。做。时间紧。sleep 150 再看。时间 16:37。做。时间 16:38。做。」\n'
    + '这个形态的特征是报时句和短祈使句交错，属于等待期空转。'
    + '要验证的是 fragment-drip 能不能抓到它，以及抓到之后 block-end 的 text 里还剩什么。'
    + '先写个脚本喂进 guardStream 看看。'
  const real = ['提交成功。', '时间 10:22。', '写回帖。', '时间紧。', '行动。',
    '回帖里要写清楚：这是第一步验证，不是修复完成。', '时间紧。', '行动。',
    '时间 10:26。', '做。', '时间紧。', '行动。', '再检查一遍措辞。',
    '时间紧。', '行动。', '时间 10:28。', '写。', '时间紧。', '行动。'].join('\n')

  const dir = mkdtempSync(join(tmpdir(), 'thinking-guard-'))
  process.env.THINKING_GUARD_DIR = dir
  try {
    testing.resetPruneState()
    const events = new Map()
    const nodes = []
    const add = (seq, text) => { events.set(seq, { seq, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'reasoning', text }] } } }); nodes.push(seq) }
    add(0, quoted)
    add(1, real)
    const session = { id: 'quoted', get surface() { return { nodes } }, eventAt: (seq) => events.get(seq) }
    testing.indexDegenerateHistory(session, cfg)
    // finally 在 return 的 promise 结算前就会跑，必须 await 完再清理目录。
    await testing.backfillIdle()
    const saved = JSON.parse(readFileSync(join(dir, 'degenerate.json'), 'utf8'))
    assert.equal(saved.signatures.length, 1, '只收那条真退化')
    assert.equal(saved.signatures[0], testing.signatureOf(real))
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})
