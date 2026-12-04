/**
 * 【备选方案·未接线】历史遮蔽：把已经落盘、正在被回传的退化思考从「模型可见历史」里摘掉。
 *
 * 为什么现在不用它：主路径已经换成「插件写指纹 → 宿主序列化层按指纹清空」
 * （见 PATCHES.md 第 1 条）。那条路不碰会话结构、不改 seq、不碰 signature 绑定，
 * 一次改动对所有轮次生效；这条路一轮只能遮 3 段，几百段历史要清很多轮，而且
 * 写进去的 user/message 始终有「被模型当成主人发言」的风险。
 *
 * 留着它的理由：万一指纹方案在别的 provider 上不可行，这条路是唯一能
 * 「保留原文但不喂回去」的手段——它改的是模型可见视图，不改日志。
 *
 * 为什么需要它。
 * 流式守卫只能拦住「正在生成的」退化，拦不住已经写进日志的。而 DeepSeek
 * 适配层会把历史 reasoning 原样序列化成 `{ type: 'thinking', thinking }` 发回
 * 模型（dsh-llm-deepseek 的 assistant()）—— 也就是说，模型每一轮都能看见
 * 自己上一轮是怎么打拍子的，然后接着打。拦一次、喂一次，两边打平。
 *
 * 为什么不是改序列化。
 * 新产生的退化在 block-end 就被清空了，根本不会落盘；真正在回流的是存量。
 * 存量只能从「模型可见」这一层遮蔽，不能删日志（人要能回看原文）。
 *
 * 为什么载体是 user/message。
 * DSH 的 surfaceOp replace 要求 sourceEventSeqs 覆盖每个被遮蔽节点，而
 * assistant/message 被代码里一行硬判断禁止携带 sourceEventSeqs
 * （dsh-session/lib/index.js:319 "embeds its source stream"）。所以只能拿
 * user/message 当载体：它只校验 source.kind 是非空字符串。
 *
 * 代价与防护：
 * - 模型可能把这条当成主人说的话，所以文案自报身份、不含祈使句。
 * - 一条替换会遮蔽一整段（含它触发的工具结果），否则留下的 tool/result
 *   会变成「没有对应调用的结果」，模型看到会困惑。
 * - 每轮最多遮 maxFoldsPerTurn 段：deg-kit 曾一秒注入 53 条同构提示，
 *   等于往上下文里灌了 53 个复读样本，插件自己造了个复读训练场。
 */

/** 一条替换最多遮多少段（一次不清理完，分轮进行）。 */
const DEFAULT_MAX_FOLDS = 3

/** 遮蔽说明的正文。陈述句，不带祈使句，避免被模型当成新指令。 */
export function redactionNote(count, chars) {
  const size = chars >= 1000 ? `${Math.round(chars / 100) / 10}k` : String(chars)
  return `[thinking-guard 插件] 此处原有 ${count} 段思考内容，因反复自我复制（退化）已从上下文中省略，约 ${size} 字。原文仍保留在会话日志里，人工可查。`
}

/** 取一条 assistant 消息里 reasoning 段拼起来的文本。 */
function reasoningOf(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const part of content) {
    if (part && part.type === 'reasoning') out += String(part.text ?? '')
  }
  return out
}

/** 取一条 assistant 消息里所有 tool-call 的 id。 */
function callIdsOf(message) {
  const content = message?.content
  if (!Array.isArray(content)) return []
  const ids = []
  for (const part of content) {
    if (part && part.type === 'tool-call' && typeof part.id === 'string') ids.push(part.id)
  }
  return ids
}

/**
 * 从模型可见的 surface 序列里挑出退化块，算成可替换区间。
 *
 * @param nodes 模型可见顺序的事件数组 `[{ seq, event }]`（只含 surface 节点）
 * @param cfg 守卫配置（用到 fragment* / structural* 那套阈值）
 * @param analyze 判定函数，返回 `{ kind, filter, watch, ... }` 或 undefined
 * @param opts.maxFolds 最多产出几段，默认 3
 * @returns `[{ startSeq, endSeq, seqs, count, chars, kinds }]`，按 seq 升序
 */
export function planRedactions(nodes, cfg, analyze, opts = {}) {
  const maxFolds = Number.isFinite(opts.maxFolds) ? opts.maxFolds : DEFAULT_MAX_FOLDS
  const spans = []

  /** 从 i 开始向后吞掉本轮的工具结果，返回最后一个下标。 */
  const swallow = (i, message) => {
    const pending = new Set(callIdsOf(message))
    let end = i
    for (let j = i + 1; j < nodes.length && pending.size > 0; j += 1) {
      const event = nodes[j]?.event
      if (!event) break
      if (event.type === 'tool/result') {
        const callId = event.data?.message?.toolCallId
        if (callId !== undefined && !pending.has(callId)) break
        pending.delete(callId)
        end = j
        continue
      }
      // 只有工具结果能紧跟在 assistant 后面；别的说明这一轮已经过去了。
      break
    }
    return end
  }

  for (let i = 0; i < nodes.length; i += 1) {
    const event = nodes[i]?.event
    if (event?.type !== 'assistant/message') continue
    const reasoning = reasoningOf(event.data?.message)
    if (reasoning.length < 200) continue
    const hit = analyze(reasoning, cfg)
    // 只遮「会删字」的那几类。结构判据（watch）误判率高一档，只用于提前观察。
    if (!hit || hit.filter !== true) continue

    const end = swallow(i, event.data.message)
    const slice = nodes.slice(i, end + 1)
    const last = spans[spans.length - 1]
    if (last !== undefined && last.endIdx + 1 === i) {
      // 紧邻的退化块并成一段：中间只有工具结果，本来就该一起遮。
      last.endIdx = end
      last.endSeq = nodes[end].seq
      last.seqs = slice.map((n) => n.seq)
      last.count += 1
      last.chars += reasoning.length
      last.kinds.add(hit.kind)
    } else {
      spans.push({
        startIdx: i,
        endIdx: end,
        startSeq: nodes[i].seq,
        endSeq: nodes[end].seq,
        seqs: slice.map((n) => n.seq),
        count: 1,
        chars: reasoning.length,
        kinds: new Set([hit.kind]),
      })
    }
    i = end
    if (spans.length >= maxFolds) break
  }

  return spans.map((span) => ({
    startSeq: span.startSeq,
    endSeq: span.endSeq,
    seqs: span.seqs,
    count: span.count,
    chars: span.chars,
    kinds: [...span.kinds],
  }))
}

/**
 * 把计划落实成一次 surface 替换。
 * @param session 会话对象（要能 `append`）
 * @param span `planRedactions` 产出的一段
 * @param makeId 生成消息 id 的函数
 * @returns 写入的事件
 */
export function applyRedaction(session, span, makeId) {
  return session.append(
    'user/message',
    {
      id: makeId(),
      role: 'user',
      content: [{ type: 'text', text: redactionNote(span.count, span.chars) }],
      source: { kind: 'plugin:thinking-guard', form: 'redaction', summary: `省略 ${span.count} 段退化思考` },
    },
    {
      surfaceOp: { op: 'replace', startSeq: span.startSeq, endSeq: span.endSeq },
      sourceEventSeqs: span.seqs,
    },
  )
}
