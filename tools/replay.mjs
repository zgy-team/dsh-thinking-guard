// 离线回放：把历史会话里的真实 reasoning 段喂进 guardStream，量误杀。
// 用法：node tools/replay.mjs [sessionDir...]
import { execFileSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { testing } from '../index.js'

const cfg = testing.normalizeConfig({})
const roots = process.argv.slice(2)
if (!roots.length) roots.push(process.env.HOME + '/.dsh/sessions')

const files = []
for (const root of roots) {
  for (const dir of readdirSync(root)) {
    const file = join(root, dir, 'session.v4.jsonl.zstd')
    try { statSync(file); files.push({ file, mtime: statSync(file).mtimeMs }) } catch {}
  }
}
files.sort((a, b) => b.mtime - a.mtime)

const stats = { blocks: 0, chars: 0, dropped: 0, muted: 0, kinds: new Map(), samples: [] }
const LIMIT = Number(process.env.REPLAY_SESSIONS ?? 6)
const MAX_BLOCKS = Number(process.env.REPLAY_BLOCKS ?? 120)

outer:
for (const { file } of files.slice(0, LIMIT)) {
  let raw = ''
  try { raw = execFileSync('zstdcat', [file], { maxBuffer: 512 * 1024 * 1024 }).toString('utf8') } catch { continue }
  for (const line of raw.split('\n')) {
    if (!line.includes('"reasoning"')) continue
    let o
    try { o = JSON.parse(line) } catch { continue }
    if (o.type !== 'assistant/message') continue
    const parts = (o.data?.message?.content ?? []).filter(p => p.type === 'reasoning')
    for (const part of parts) {
      const text = part.text?.trim()
      if (!text || text.length < 120) continue
      if (stats.blocks >= MAX_BLOCKS) break outer
      stats.blocks += 1
      stats.chars += text.length
      const source = (async function* () {
        yield { type: 'block-start', index: 0, blockType: 'reasoning' }
        for (const piece of text.match(/[\s\S]{1,17}/g) ?? []) yield { type: 'reasoning-delta', index: 0, text: piece }
        yield { type: 'block-end', index: 0, block: { type: 'reasoning', text } }
      })()
      let emitted = ''
      let hit
      for await (const chunk of testing.guardStream(source, cfg, record => { hit = record })) {
        if (chunk.type === 'reasoning-delta') emitted += chunk.text
      }
      const dropped = text.length - emitted.length
      stats.dropped += dropped
      if (dropped > 0) {
        stats.muted += 1
        const kind = hit?.kinds ? [...hit.kinds].join('+') : 'unknown'
        stats.kinds.set(kind, (stats.kinds.get(kind) ?? 0) + 1)
        if (stats.samples.filter(s => s.kind === kind).length < 40) {
          const win = text.slice(-cfg.fragmentWindowChars)
          const frags = win.split(/[。！？!?；;\n]+/).map(x => x.trim()).filter(Boolean)
            .filter(x => testing.isFragmentSentence(x, cfg.fragmentMaxChars))
          stats.samples.push({ kind, dropped, frags: frags.slice(-8) })
        }
      }
    }
  }
}

const pct = (n, d) => d ? `${((n / d) * 100).toFixed(1)}%` : '-'
console.log(`sessions=${Math.min(files.length, LIMIT)} blocks=${stats.blocks} chars=${stats.chars}`)
console.log(`muted blocks=${stats.muted} (${pct(stats.muted, stats.blocks)})  dropped chars=${stats.dropped} (${pct(stats.dropped, stats.chars)})`)
console.log('kinds:', Object.fromEntries(stats.kinds))
for (const s of stats.samples) console.log(`\n--- ${s.kind} dropped=${s.dropped}\n  ${JSON.stringify(s.frags)}`)
