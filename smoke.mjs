import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply, name, inject } from './index.js'

// 冒烟要在干净的环境里跑：真机上 config.json 可能存着 injectRules: true，
// 读进来就会多挂一段规则，把「默认不注入」这条断言打掉。
const sandbox = mkdtempSync(join(tmpdir(), 'thinking-guard-smoke-'))
process.env.THINKING_GUARD_DIR = sandbox
process.on('exit', () => rmSync(sandbox, { recursive: true, force: true }))

const registered = {}
const sections = []
const ctx = {
  on(event, handler) { (registered[event] ??= []).push(handler); return () => {} },
  systemPrompt: { section(spec) { sections.push(spec); return () => {} } },
}

apply(ctx)
assert.equal(name, 'thinking-guard')
assert.deepEqual(inject, ['systemPrompt'])
// 规则段默认不注入：AGENTS.md §0 已经有同一套，重复注入只会浪费上下文。
assert.equal(sections.length, 0, 'no rules section by default')

const sectioned = []
apply({
  on() { return () => {} },
  systemPrompt: { section(spec) { sectioned.push(spec) } },
}, { injectRules: true })
assert.equal(sectioned.length, 1, 'one rules section when injectRules is on')
assert.ok(registered['llm/stream']?.length === 1)
assert.ok(registered['agent/pre-step']?.length === 1)

// 端到端：走 llm/stream，看重复段是否被截断
const loop = '先看结果再说。'
const source = (async function* () {
  yield { type: 'block-start', index: 0, blockType: 'reasoning' }
  for (let i = 0; i < 8; i++) yield { type: 'reasoning-delta', index: 0, text: loop }
  yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: loop.repeat(8) } }
  yield { type: 'finish', reason: { kind: 'stop' } }
})()

const stream = registered['llm/stream'][0]({ sessionId: 'smoke-session' }, () => source)
const out = []
for await (const chunk of stream) out.push(chunk)

const blockEnd = out.find(c => c.type === 'block-end')
assert.ok(blockEnd.block.text.length < loop.repeat(8).length, 'truncated')

// pre-step 应能拿到待提醒记录并往 decision.messages 追加 notice
const step = registered['agent/pre-step'][0]
const decision = await step(
  { agent: { session: { id: 'smoke-session' } }, messages: [] },
  async () => ({ kind: 'enter', messages: [] }),
)
const notice = decision.messages.at(-1)
assert.equal(notice.source.kind, 'thinking-guard') // 自定义 kind，不是主人说的话
assert.equal(notice.source.form, 'notice') // 走宿主默认的折叠灰条，不挂客户端卡片
console.log('SMOKE OK —', JSON.stringify({ kept: blockEnd.block.text.length, summary: notice.source.summary }))
