/**
 * thinking-guard — 抑制模型在「无事实可推」时的退化重复（degenerate repetition）。
 *
 * 三处干预：
 *  1. system prompt 段：硬规则（无对象不写、等待就直说、禁止同义反复）。
 *  2. `llm/stream` 水位线：实时看 reasoning/text 增量，命中周期重复或句级同义
 *     反复时，丢掉重复部分，并把 block-end 的权威文本改写为已放行内容，
 *     避免重复段回流进下一轮上下文自我强化。
 *  3. `agent/pre-step`：把「上一轮退化了、已截断多少字」作为一条 notice 注入
 *     下一步，模型看得见、用户也看得见。
 *
 * 零依赖：不 import 任何 @deepseek-ai/* 包，消息对象按协议形状直接构造。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { registerApi } from './api.js'
import { cancelScheduledRestart, scheduleRestart } from './restart.js'

export const name = 'thinking-guard'

export const inject = ['systemPrompt']
/** 默认值；全部可在 cordis.patch.yml 的 config 覆盖。 */
const DEFAULTS = {
  enabled: true,
  /** 是否守卫 reasoning 增量。 */
  guardReasoning: true,
  /**
   * 是否把已落盘的退化思考索引出去（宿主序列化层读到就清空内容）。
   * 关掉的话退化文本仍然每轮回流，只是这一次不再拦。
   */
  pruneHistory: true,
  /** 是否守卫可见正文增量（默认关：正文里的重复可能是用户在要的）。 */
  guardText: false,
  /** 检测窗口（尾部字符数）。 */
  trackChars: 4000,
  /** 每新增多少字符跑一次检测。 */
  checkEveryChars: 24,
  /** 滞后放行区：最后这么多字符先不吐，命中截断时一并丢弃。 */
  holdChars: 40,
  /** 周期重复：最短周期。 */
  minPeriod: 4,
  /** 周期重复：最长周期。 */
  maxPeriod: 96,
  /** 周期重复：最少连续出现次数。 */
  minRepeats: 3,
  /**
   * 短周期（1..minPeriod-1）重复：重复总量达到这么多字符才动手。
   * 单字/单 token 吸子是塌缩最狠的形态（`好好好好…`、`Go.Go.Go.`），
   * 但周期 1 落不到 minPeriod=4 的扫描范围里，所以单独一条判据兜住。
   * 阈值取 96：正常思考里不会有 96 个连续同字符。
   */
  minShortCycleChars: 96,
  /** 句级同义反复：句子窗口字符数。 */
  sentenceWindowChars: 1400,
  /** 句级同义反复：相邻句 bigram 相似度阈值。 */
  sentenceSimilarity: 0.6,
  /** 碎片填充：判定窗口字符数。 */
  fragmentWindowChars: 800,
  /** 碎片填充：窗口内至少多少句才判定。 */
  fragmentMinSentences: 6,
  /** 结构判据：至少多少句才统计模板占比（少于 10 句时占比噪音太大）。 */
  structuralMinSentences: 10,
  /** 结构判据：多短的句子算「填充句」（退化块的短句占比中位数 0.67，正常 0.41）。 */
  structuralShortChars: 12,
  /** 碎片填充：连续多少句无对象短句触发。 */
  fragmentMinRun: 5,
  /** 碎片填充：同一碎片累计出现多少次触发。 */
  fragmentTopCount: 10,
  /** 碎片判定：无实词时，句子最长多少字仍算碎片（超过就当它说了点什么）。 */
  fragmentMaxChars: 16,
  /** 空转判定：窗口字符数（无新增实词的连续句）。 */
  stallWindowChars: 2000,
  /**
   * 空转判定：连续多少句全无新增实词才触发。默认 0 = 关。
   *
   * 实测关掉的理由：真实思考里「讨论同一批符号」天然高度复用实词——写
   * `scheduleRestart(cfg, ...)` / `cancelRestart(cfg, ...)` / `路由里也用 activeRunner`
   * 三句，实词重合到 0.8，但每句都是新信息。回放 150 段真实思考，这条判据
   * 12 次命中有 3 次是这种正常笔记，误杀率不可接受。要用就设 4。
   */
  stallMinSentences: 0,
  /** 空转判定：一句话里新出现的实词占比低于这个值，就算「没有新信息」。 */
  stallNoveltyRatio: 0.45,
  /** 少于这么多字不打扰：滤掉几个字不值得发一条提醒。 */
  minDroppedToRemind: 24,
  /** 短窗突发检测：尾部这么多字里碎片句够多就立刻判，别等大窗口攒到六成。 */
  burstWindowChars: 200,
  burstMinSentences: 8,
  burstRatio: 0.8,
  /** 空话填充：判定窗口字符数。 */
  fillerWindowChars: 260,
  /** 空话填充：最少连续无对象短句数。 */
  fillerMinSentences: 3,
  /** 命中空话填充时是否也截断（默认只提醒，不截断）。 */
  muteOnFiller: false,
  /**
   * 命中后是否掐断生成。默认关：掐断会让该 step 没有任何工具调用，整个 turn
   * 直接结束、会话卡死。开启前先确认能接受这个代价。
   */
  abortOnHit: false,
  /**
   * 宽限期：判定到退化后先不下手，继续看这么多字。期间只要出现一个带具体
   * 对象的句子，就判定为误杀、全部放行。防止把「做。做。发话。做。web_search X」
   * 里后面那句真动作一起砍掉。
   */
  graceChars: 160,
  /** 是否在下一步注入提醒。 */
  remindNextStep: true,
  /** 是否打日志（静默守卫触发时会打印）。 */
  log: true,
  /** 静默守卫：连续多少个工具步没有对主人说话就提醒一次。0 关闭。 */
  silentSteps: 5,
  /** 同一轮里最多提醒几次，防止刷屏。 */
  maxSilentReminders: 10,
  /**
   * 碎片密度判据：窗口内碎片句数 >= fragmentMinTotal 且占比 >= fragmentRatio，
   * 说明退化已从「尾部连续」升级成「真内容之间插碎片」——不整段砍，改为把碎片句滤掉。
   */
  fragmentMinTotal: 4,
  fragmentRatio: 0.25,
  /** 过滤模式下，单句超过这么多字就整段放行，避免长段落被卡住。 */
  maxSentenceChars: 200,
  /** 同一轮里最多提醒几次。 */
  maxRemindersPerTurn: 2,
  /**
   * 观察模式：只统计命中、绝不改写输出。
   * 调阈值之前先开它跑几天，看误杀率再决定是否真砍。
   */
  dryRun: false,
  /**
   * 单块最多丢弃比例：wouldDrop / consumed 超过它就整段放行。
   * 防止 4000 字的思考被一条过激判据砍到只剩开头。
   */
  maxDropRatio: 0.5,
  // 块内字数不到这个量级时比例闸门不生效：短块本来就没多少可吃，
  // 硬套 0.5 会让 30 字的重复直接算成 83% 被放行。
  minRatioChars: 200,
  /** 单轮累计最多丢弃多少字；超了就本轮不再砍（下一轮用户说话时重置）。0 = 不限。 */
  maxDropPerTurn: 1200,
  /**
   * 是否注入 RULES 段。默认关：~/.dsh/AGENTS.md §0 已有同样的思考纪律，
   * 再注入一遍会让模型看到两份措辞不同的同一规则。
   * 跑在没有 AGENTS.md 的环境时打开它。
   */
  injectRules: false,
  /**
   * 进退化索引的碎片比例门槛（默认 0.5，是流式拦截门槛的两倍）。
   * 为什么比流式严：流式判错只损失这一次输出的一小段，索引判错等于那条思考
   * 以后每一轮都对模型不可见。实测干净工作会话里被流式判据标记的块 ratio 只有
   * 0.2–0.29，0.5 能把它们全挡在外面。*/
  indexMinRatio: 0.5,
  /**
   * 用户明确要求重复输出时的豁免：最近一条用户消息匹配这些词，
   * 本轮守卫自动让路（写测试数据、生成占位符、写排比句都会撞上）。
   */
  exemptWords: '重复|逐字|一字不差|原样输出|占位符|测试数据|批量生成|verbatim|repeat|placeholder',
  /** 豁免开关；关掉则任何轮次都照常守卫。 */
  exemptOnRequest: true,
  /** 会话计数多久没动就重置（分钟）；自动续跑不产生真用户消息，靠它兜底。 */
  counterResetMinutes: 30,
  /** 命中样本保留多少条给面板看。 */
  sampleLimit: 40,
}

// ------------------------------------------------------------ runtime 统计
// 面板读的就是这块：进程级累计 + 最近命中样本，落盘到
// $DSH_HOME/thinking-guard/stats.json（默认 ~/.dsh/thinking-guard/stats.json）。
// 写盘节流 3 秒且原子替换；写失败只 warn，绝不影响守卫本身。

const STATS_DIR = process.env.DSH_HOME
  ? join(process.env.DSH_HOME, 'thinking-guard')
  : join(homedir(), '.dsh', 'thinking-guard')
/** 运行期数据目录；测试用 THINKING_GUARD_DIR 指到临时目录，别碰真库。 */
function dataDir() {
  return process.env.THINKING_GUARD_DIR || STATS_DIR
}

/**
 * 一段思考文本的指纹：长度 + 头尾各 40 字。
 *
 * 用途是把「哪些历史思考已经判定为退化」告诉宿主序列化层——那边要在发请求前
 * 把这些块的内容清空，否则模型每一轮都能看见自己上一轮是怎么打拍子的，然后
 * 接着打。指纹而不是明文，是因为那个索引文件会被宿主任意读取，没必要把整段
 * 退化文本再抄一份到磁盘上。
 *
 * 头尾 + 长度在几百个历史块里几乎不会撞车；真撞了也只是多清一段退化文本，
 * 不影响正确性。
 */
export function signatureOf(text) {
  const s = String(text ?? '')
  const head = s.slice(0, 40)
  const tail = s.length > 40 ? s.slice(-40) : ''
  return `${s.length}|${head}|${tail}`
}

/** 退化索引文件：宿主序列化层按 mtime 读它，决定哪些历史思考要置空。 */
const DEGENERATE_FILE = 'degenerate.json'
/** 在跑的后台补扫任务；等它们全部结束用。 */
const backfills = new Set()

/** 每个会话扫到哪了：已扫到的顶部位置 + 攒下的指纹。 */
const pruneState = new Map()

/**
 * 去掉「引用」再做判定：围栏代码、行内反引号、「…」引号里的内容。
 *
 * 为什么：模型在分析退化现象时会把退化样本原样引一段进来（「时间 16:35。等 2 分钟。
 * 时间紧。做。…」）。那是数据，不是它在打拍子，但对切句统计来说长得一模一样，
 * 于是整块被误判，最后把它自己的分析也清空了。实测：本会话 541 个块里被误判的
 * 5 个全部含引用，剥掉引用后全部恢复正常；同一批真实退化语料 325 个只掉 3 个
 * （掉的那 3 个也是引用型）。
 */
export function stripQuoted(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/「[^」]*」/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
}

/**
 * 这一块够不够格进索引（进索引就意味着模型从此看不见它的内容）。
 *
 * 比流式拦截的门槛更严，因为两者代价不同：
 *   - 流式拦截只影响「这一次的输出」，判错一次损失一小段；
 *   - 索引影响「以后每一轮的可见历史」，判错一次那条思考就永远看不见了。
 * 所以要求碎片比例 >= 0.5（流式只要 0.25）。实测本会话 333 个块里有 4 个被流式
 * 判据标记，比例都在 0.2 上下——它们是「短句多的正常工作记录」，不是退化。
 *
 * @param text 原始块文本
 * @param cfg 守卫配置
 */
export function shouldIndex(text, cfg) {
  const hit = analyze(stripQuoted(text), cfg)
  if (!hit) return false
  if (hit.watch === true && hit.filter !== true) return false
  const ratio = typeof hit.ratio === 'number' ? hit.ratio : 1
  return ratio >= cfg.indexMinRatio
}

/** 指纹总数上限，防止开了几百个会话把文件撑爆。 */
const PRUNE_MAX_SIGNATURES = 4000

/**
 * 后台补扫的分片粒度（毫秒）。每片干这么久就让出事件循环，
 * 保证不把 pre-step 或别的回调卡住。
 */
const PRUNE_SLICE_MS = 20

/**
 * 扫一遍模型可见历史，把判为退化的思考块指纹记下来，供宿主序列化层清空。
 *
 * 只写指纹、不碰会话：日志原文一个字都不动，人回看 transcript 仍然完整。
 * 宿主那边读到指纹就把对应块的内容置空再发出去——拦的是「回流」，不是「记录」。
 *
 * 两条路径：
 *   1. 前台（同步）：只扫上次之后新增的块，通常 1 个，耗时 0–3 毫秒。
 *   2. 后台（异步）：首次见到这个会话时启动，从新往旧把整段历史补扫一遍，
 *      每 20 毫秒让出事件循环。为什么要补扫历史：装插件之前攒下的退化文本
 *      如果不清，模型每轮还在看，问题原样存在。
 *
 * 为什么不在前台补扫：pre-step 是同步的，扫 3000 节点要 1.4 秒。
 * 按时间片在前台做，老会话要几十步才追平，这几十步里退化照旧回流——
 * 等于「为了不卡，先污染几十轮」。后台跑完只需要一两秒。
 *
 * @param session 会话对象（要能读 surface.nodes 与 eventAt）
 * @param cfg 守卫配置
 * @returns 本次同步路径新收录的块数
 */
export function indexDegenerateHistory(session, cfg) {
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes) || nodes.length === 0) return 0
  const key = session?.id ?? session?.sessionId ?? 'default'
  let state = pruneState.get(key)
  if (state === undefined) {
    state = { top: -1, signatures: new Set(), backfilling: false }
    pruneState.set(key, state)
  }
  const eventAt = typeof session.eventAt === 'function' ? session.eventAt.bind(session) : () => undefined

  /** 分析一个节点里够长的思考块，收录明显退化的。返回新收录条数。 */
  const take = (index) => {
    const event = eventAt(nodes[index])
    if (event?.type !== 'assistant/message') return 0
    const content = event.data?.message?.content
    if (!Array.isArray(content)) return 0
    let added = 0
    for (const part of content) {
      if (part?.type !== 'reasoning') continue
      const text = String(part.text ?? '')
      // 太短的块没有统计意义，也判不出退化。
      if (text.length < 120) continue
      if (!shouldIndex(text, cfg)) continue
      const signature = signatureOf(text)
      if (state.signatures.has(signature)) continue
      state.signatures.add(signature)
      added += 1
    }
    return added
  }

  // 会话被压缩（compaction）后 surface 会整体换掉，节点数可能变少。
  // 这时旧游标没有意义，重新从末尾算起；重复收录由集合去重兜住。
  const fresh = state.top < 0 || nodes.length - 1 < state.top

  let added = 0
  if (fresh) {
    // 首次见到：前台不扫，交给后台整段补扫。
    state.top = nodes.length - 1
    startBackfill(key, session, cfg, state, eventAt)
  } else {
    for (let i = nodes.length - 1; i > state.top; i -= 1) added += take(i)
    state.top = nodes.length - 1
  }

  if (added > 0) persistSignatures(cfg)
  return added
}

/**
 * 后台补扫：从最新往最旧走完整段历史，分片让出事件循环。
 *
 * 不 await、不阻塞调用方；跑完自己写盘。同一个会话同时只跑一份。
 */
function startBackfill(key, session, cfg, state, eventAt) {
  if (state.backfilling) return
  state.backfilling = true
  const nodes = [...(session?.surface?.nodes ?? [])]
  const run = async () => {
    try {
      let index = nodes.length - 1
      let added = 0
      while (index >= 0) {
        const sliceEnd = Date.now() + PRUNE_SLICE_MS
        while (index >= 0 && Date.now() < sliceEnd) {
          const event = eventAt(nodes[index])
          index -= 1
          if (event?.type !== 'assistant/message') continue
          const content = event.data?.message?.content
          if (!Array.isArray(content)) continue
          for (const part of content) {
            if (part?.type !== 'reasoning') continue
            const text = String(part.text ?? '')
            if (text.length < 120) continue
            if (!shouldIndex(text, cfg)) continue
            const signature = signatureOf(text)
            if (state.signatures.has(signature)) continue
            state.signatures.add(signature)
            added += 1
          }
        }
        if (added > 0) {
          persistSignatures(cfg)
          added = 0
        }
        await new Promise(resolve => setImmediate(resolve))
      }
    } catch (error) {
      if (cfg.log !== false) console.warn('[thinking-guard] 历史补扫失败', error?.message ?? error)
    } finally {
      state.backfilling = false
    }
  }
  // 记下在跑的 Promise（不是函数本身）：backfillIdle 要 await 的是它，
  // 塞进函数的话 allSettled 立刻返回，断言就和后台任务赛跑了。
  const task = run().finally(() => backfills.delete(task))
  backfills.add(task)
}

/**
 * 等所有后台补扫结束。
 *
 * 生产路径不需要它——补扫本来就不该被等。存在的意义是让测试能确定性地断言
 * 「扫完之后索引里有什么」，否则断言会和后台任务赛跑。
 */
export async function backfillIdle() {
  while (backfills.size > 0) await Promise.allSettled([...backfills])
}

/** 把各会话攒下的指纹合并写盘（原子替换）。 */
function persistSignatures(cfg) {
  const all = new Set()
  for (const entry of pruneState.values()) for (const signature of entry.signatures) all.add(signature)
  const signatures = [...all].slice(-PRUNE_MAX_SIGNATURES)
  const file = join(dataDir(), DEGENERATE_FILE)
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify({ updated: Date.now(), signatures }))
    renameSync(tmp, file)
  } catch (error) {
    if (cfg.log !== false) console.warn('[thinking-guard] 退化索引写入失败', error?.message ?? error)
  }
}

/** 仅供测试：清空增量扫描状态。 */
export function resetPruneState() {
  pruneState.clear()
}

function emptyStats() {
  return { since: Date.now(), total: 0, dropped: 0, suppressed: 0, dryHits: 0, byKind: {}, recent: [] }
}

export const runtime = {
  stats: emptyStats(),
  /** 面板热改的运行时覆盖；与 cordis 配置合并后使用。 */
  override: {},
  listeners: new Set(),
  timer: undefined,

  load() {
    try {
      const raw = readFileSync(join(dataDir(), 'stats.json'), 'utf8')
      const data = JSON.parse(raw)
      this.stats = { ...emptyStats(), ...data, recent: Array.isArray(data.recent) ? data.recent.slice(0, 200) : [] }
    } catch { /* 没文件或坏了都从零开始 */ }
    return this.stats
  },

  flush() {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      try {
        mkdirSync(dataDir(), { recursive: true })
        const target = join(dataDir(), 'stats.json')
        const tmp = `${target}.${process.pid}.tmp`
        writeFileSync(tmp, JSON.stringify(this.stats), 'utf8')
        renameSync(tmp, target)
      } catch (err) {
        console.warn('[thinking-guard] 统计落盘失败：', err?.message ?? err)
      }
    }, 3000)
    this.timer.unref?.()
  },

  /**
   * 记一次命中。
   * @param {{kind?: string, dropped?: number, sessionId?: string, sample?: string, action?: string}} entry
   */
  record(entry) {
    const stats = this.stats
    const dropped = Math.max(0, Math.round(entry.dropped ?? 0))
    stats.total += 1
    stats.dropped += dropped
    if (entry.action === 'suppressed') stats.suppressed += 1
    if (entry.action === 'dry-run') stats.dryHits += 1
    if (entry.kind) stats.byKind[entry.kind] = (stats.byKind[entry.kind] ?? 0) + 1
    stats.recent.unshift({
      at: Date.now(),
      kind: entry.kind ?? 'unknown',
      dropped,
      action: entry.action ?? 'drop',
      session: String(entry.sessionId ?? '').slice(0, 8),
      sample: String(entry.sample ?? '').replace(/\s+/g, ' ').slice(0, 160),
    })
    if (stats.recent.length > 60) stats.recent.length = 60
    this.flush()
    for (const fn of this.listeners) {
      try { fn(stats) } catch { /* 监听者自己炸了不关守卫的事 */ }
    }
  },

  snapshot() {
    return { ...this.stats, path: join(dataDir(), 'stats.json'), override: { ...this.override } }
  },

  reset() {
    this.stats = emptyStats()
    this.flush()
    return this.stats
  },

  /**
   * 读用户自己在面板里拨的开关（config.json）。
   * 只认 DEFAULTS 里有的键、且类型对得上，坏了就当没有。
   * @returns {Record<string, unknown>}
   */
  loadUserConfig() {
    let data
    try {
      data = JSON.parse(readFileSync(join(dataDir(), 'config.json'), 'utf8'))
    } catch {
      data = undefined
    }
    const clean = {}
    for (const [key, value] of Object.entries(data ?? {})) {
      if (key in DEFAULTS && typeof value === typeof DEFAULTS[key]) clean[key] = value
    }
    this.userConfig = clean
    this.override = { ...clean }
    return this.userConfig
  },

  /** 原子写回 config.json；写失败只 warn，绝不影响守卫。 */
  saveUserConfig() {
    try {
      mkdirSync(dataDir(), { recursive: true })
      const target = join(dataDir(), 'config.json')
      const tmp = `${target}.${process.pid}.tmp`
      writeFileSync(tmp, `${JSON.stringify(this.userConfig, null, 2)}\n`, 'utf8')
      renameSync(tmp, target)
    } catch (err) {
      console.warn('[thinking-guard] 用户配置落盘失败：', err?.message ?? err)
    }
  },

  /**
   * 面板热改：先校验整份配置，再落盘，最后通知 watch 者（守卫重读 cfg、规则段重挂）。
   * @param {Record<string, unknown>} patch
   * @returns {Record<string, unknown>} 合并后的 override
   */
  setOverride(patch) {
    const clean = {}
    for (const [key, value] of Object.entries(patch ?? {})) {
      if (!(key in DEFAULTS)) throw new Error(`thinking-guard: unknown config key "${key}"`)
      if (typeof value !== typeof DEFAULTS[key]) {
        throw new Error(`thinking-guard: config "${key}" expects ${typeof DEFAULTS[key]}`)
      }
      clean[key] = value
    }
    // 拿整份配置过一遍校验，避免把 checkEveryChars=0 这种值存进盘里、
    // 下次启动时 normalizeConfig 直接抛错、整个插件加载失败。
    const next = normalizeConfig({ ...DEFAULTS, ...this.userConfig, ...clean })
    const picked = {}
    for (const key of Object.keys(clean)) picked[key] = next[key]
    this.userConfig = { ...this.userConfig, ...picked }
    this.override = { ...this.override, ...picked }
    this.saveUserConfig()
    for (const fn of this.listeners) {
      try { fn(this.stats) } catch { /* ignore */ }
    }
    return this.override
  },

  /** 已排的重启：`{unit, at, delaySeconds}`；没有就是 null。 */
  restart: null,

  restartState() {
    if (!this.restart) return null
    return {
      ...this.restart,
      leftSeconds: Math.max(0, Math.ceil((this.restart.at - Date.now()) / 1000)),
    }
  },

  /**
   * 排一次延迟重启（面板点开关后自动触发，也可手动调用）。
   * @param {{delaySeconds?: number}} [options]
   */
  async scheduleRestart(options = {}) {
    if (this.restart) return { ok: true, ...this.restartState(), already: true }
    const out = await scheduleRestart(options)
    if (out.ok) this.restart = { unit: out.unit, at: out.at, delaySeconds: out.delaySeconds }
    return out.ok ? { ok: true, ...this.restartState() } : out
  },

  /** 撤销已排的重启。 */
  async cancelRestart() {
    const unit = this.restart?.unit
    this.restart = null
    const out = await cancelScheduledRestart({ unit })
    return { ok: true, cancelled: Boolean(unit), ...out }
  },
}

const RULES = [
  '## 思考纪律（thinking discipline）',
  '',
  '以下规则优先于任何「多写一点显得在思考」的倾向。',
  '',
  '1. **无对象不写。** 每一句思考或说明都必须指名具体对象：文件路径、命令、参数、数字、报错原文、符号名、上一次工具结果。说不出对象的句子直接删掉。',
  '2. **等待就直说。** 工具已发出、结果未回时，只写一句「等待 <具体在等什么>，暂无新信息」，然后停。不许用「继续」「下一步」「执行」「做好」「推进」，也不许用 do it / ok / go / next 这类词把空位填满。',
  '3. **禁止自我同义反复。** 同一件事不说第二遍，不换词重说，不在同一段里反复确认要做的事。连续三句没有新增事实即视为退化，立刻停止。',
  '4. **不写决心，只写判断。** 「做」「好」「执行」「动手」「发话」以及 do / do it / ok / go / next / proceed 都不是思考，是要动手的信号——写成动作，别写出来。思考里出现这类词说明你已经有结论了，直接去执行。',
  '5. **落笔前自检。** 问一句：这句话里有哪个对象是上一句没有的？没有，就别写。',
].join('\n')

/**
 * 整句只由这些词构成时，等同于中文的「做。」——没有任何对象，只是把手抬起来。
 * 判据是「白名单全命中」而不是「含有关键词」，所以 `web_search "x"` 不会被误伤。
 */
const EN_STOPWORDS = new Set([
  // 纯抬手词：说了等于没说。
  'do', 'does', 'did', 'doing', 'it', 'this', 'that', 'now', 'ok', 'okay', 'go', 'next', 'right', 'yes',
  'yeah', 'sure', 'well', 'so', 'and', 'then', 'just', 'again', 'done', 'proceed', 'continue', 'let', 'lets',
  'run', 'check', 'search', 'look', 'verify', 'test', 'try',
  // 功能词：单独出现时没有对象，但也不携带信息。
  'me', 'we', 'i', 'you', 'the', 'a',
  'an', 'is', 'are', 'be', 'will', 'would', 'should', 'can', 'to', 'of', 'on', 'in', 'for', 'with', 'from',
  'by', 'at', 'as', 'if', 'when', 'after', 'before', 'first', 'second', 'step', 'more', 'too', 'also',
  'but', 'or', 'not', 'no', 'all', 'still', 'here', 'there', 'up', 'down', 'off', 'out', 'one', 'two',
  // check / search / look / verify / test / try / run 也留在表里：单看它们确实是
  // 空转（"I should check it" 没有宾语）。但「是不是该删」不由单句决定——
  // applyFilter 要求成片（>=3 句）才动手，一两句英文过渡句一律放行。
])

/**
 * 英文碎片判定：不许有实际对象，整句只是空动作词。
 * @param text 已 trim 的句子
 * @returns 是碎片时 true
 */
function isEnFragment(text) {
  // 带数字或代码符号的句子不可能是空转：`--port 8080`、`v2/index.js`、
  // `f(x) = 1` 都有一个具体对象，白名单剥完只剩 do/it/the 也只是巧合。
  // 这条护栏是实测补的：旧判据把 `index.js:694` 这类行整句删掉过。
  if (/[0-9]/.test(text)) return false
  if (/[/\\:;'"`()[\]{}<>=+*|@#$%^&~_\-]/.test(text)) return false
  const words = text.toLowerCase().replace(/[^a-z\s']/g, ' ').split(/\s+/).filter(Boolean)
  if (!words.length || words.length > 6) return false
  // 单字单词太容易误伤（"Go." 也可能是个动作描述），至少两个词才可能是空转。
  if (words.length < 2) return false
  return words.every(word => EN_STOPWORDS.has(word.replace(/'/g, '')))
}

/**
 * 中文里的空转词：删掉它们，剩下的才可能是「对象」。
 *
 * 旧判据用 OBJECT_RE 找数字/英文/路径，于是「折叠条外观」这种实打实的名词短语
 * 被当成无对象→碎片误杀。改成反过来：先剥掉虚词与空动作词，还剩 ≥2 字的片段
 * 就是实词，实词非空即不是碎片。
 *
 * 只收真正不携带信息的多字词；「先 / 要 / 看 / 查」这类保留，宁多算不少算。
 */
const CJK_FILLER_PHRASES = [
  // 空动作词：抬手不落地，符合主人原话「做/好/执行/动手/发话不是思考」。
  '下一步', '接下来', '继续推进', '继续', '推进', '执行', '动手', '做好', '发话',
  '动手干', '开工', '干活', '开搞', '上手', '搞定', '弄完', '整完', '开始', '安排',
  // 等待期的自我安慰：模型在等工具回来时反复念「时间紧」「来不及」给自己打拍子。
  // 实测一个 783 字的退化块里这两句出现 30 次，却因为「时间」被判成实词而整段漏检。
  '时间紧', '时间很紧', '时间不多', '时间不够', '时间有限', '赶时间', '来不及',
  '能等到', '再等等', '等一下',
  // 纯功能词：删了不影响剩下的是不是实词。
  '一下', '应该', '需要', '可以', '就行', '即可', '没问题',
  '然后', '所以', '因此', '但是', '不过', '已经', '还是', '这样', '那样',
  '这个', '那个', '现在', '总之', '反正', '大概', '也许', '可能', '好了', '好的',
  // 注意：检查 / 确认 / 看看 / 处理 / 完成 / 进行 / 保持 / 注意 / 确保 不在这里。
  // 它们是实义动作（要带宾语），剥掉会让「先确认一下结果」这种正常句被判空转。
  // 结果 / 内容 / 部分 / 情况 / 计划 / 步骤 / 东西 / 事情 同理——名词本身就携带信息。
].sort((a, b) => b.length - a.length)

/** 单字虚词：删掉后句子会断开，不会把两个实词粘成一个假实词。 */
const CJK_FILLER_CHARS = /[的了是在于我你他她它这那就也都还又吗呢吧啊呀哦嗯么嘛把被给对和与及而但或]/g

/**
 * 报时表达：`时间 17:35`、`17:35`、`现在 09:08`、`17 点 35 分`。
 *
 * 为什么必须单列：等待工具返回时，模型会一分钟一分钟地念时间给自己打拍子，
 * 一次退化块里能出现三十遍。旧判据把里面的数字当「具体对象」，整段因此不判碎片——
 * 实测 seq 5120 的 783 字块 69 句只判出 4 句碎片（6%），analyze 直接返回 undefined。
 * 报时在思考里不携带任何可核实对象，剥掉它才是正确的实词指纹。
 */
const CLOCK_RE = /(?:当前时间|现在|当前|此刻|时间|约|大约|大概)?\s*\d{1,2}\s*[:：]\s*\d{2}(?:\s*[:：]\s*\d{2})?/g
/** 整句就是一句报时（可带「时间」「点/分」和句末标点）。 */
const CLOCK_LINE_RE = /^(?:时间|现在|当前时间|此刻|约|大约|大概)?\s*\d{1,2}\s*[:：]\s*\d{2}(?:\s*[:：]\s*\d{2})?\s*(?:点|分)?\s*[。.！!]?$/

/**
 * 鼓点锚点：等待期的自我催促句。
 *
 * 「时间 14:35」这种绝对报时被剥掉之后，模型会换壳继续打拍子 —— 实测
 * 2026-12-04 的 fishtank 会话，报时句命中率从 96% 掉到 10%，但每块都变成
 * 「时间紧。行动。时间紧。行动。」，节奏一模一样，只是不再写数字。
 * 所以锚点必须同时认「报时」和「催促」两种壳。
 */
const DRUM_ANCHOR_RE = /时间(?:很|挺)?紧|时间不多|时间不够|时间有限|赶时间|来不及/

/** 这一句是不是鼓点锚点（报时句或自我催促句）。 */
const isDrumAnchor = (text) => CLOCK_LINE_RE.test(String(text).trim()) || DRUM_ANCHOR_RE.test(text)

/**
 * 一句话的实词指纹：数字、路径、拉丁标识符、剥掉虚词后的中文实词片段。
 * 退化与真内容的区别不在长度，在于「有没有新词」——指纹就是拿来比这个的。
 * @param text 句子
 * @returns 归一化后的实词集合
 */
function contentWords(text) {
  const words = new Set()
  // 报时先剥掉再取指纹：`时间 16:35` 与 `时间 16:36` 是同一句话，不是两个新对象。
  const clean = text.replace(CLOCK_RE, ' ')
  for (const raw of clean.match(/[A-Za-z][A-Za-z0-9_.\-]{1,}/g) ?? []) {
    const word = raw.toLowerCase()
    if (!EN_STOPWORDS.has(word.replace(/'/g, ''))) words.add(`en:${word}`)
  }
  for (const number of clean.match(/\d+/g) ?? []) words.add(`n:${number}`)
  for (const path of clean.match(/[/\\][\w./-]+/g) ?? []) words.add(`p:${path}`)
  let rest = clean
    .replace(/[A-Za-z0-9_.\-]+/g, ' ')
    .replace(/[/\\:;'"`()[\]{}<>+*=|@#$%^&~]/g, ' ')
  for (const phrase of CJK_FILLER_PHRASES) rest = rest.split(phrase).join(' ')
  rest = rest.replace(CJK_FILLER_CHARS, ' ')
  for (const chunk of rest.split(/[\s\p{P}\p{S}]+/u)) {
    if (chunk.length < 2) continue
    // 按 2 字滑窗切片：整串当一个词的话，「这段判断逻辑」和「判断逻辑」永远是两个
    // 不同的词，复述就永远看不见重叠。
    if (chunk.length === 2) words.add(`zh:${chunk}`)
    else for (let i = 0; i + 1 < chunk.length; i += 1) words.add(`zh:${chunk.slice(i, i + 2)}`)
  }
  return words
}

/**
 * 统合中英的碎片判定。
 * 英文先走空词白名单（否则 `do it` 里那 2 个字母会被 OBJECT_RE 当成对象而漏检）；
 * 中文改为「实词为空」才算碎片，实词非空的一律放行——「折叠条外观」不是空转。
 * @param text 已 trim 的句子
 * @returns 是碎片时 true
 */
function isFragmentSentence(text, maxChars = 16) {
  const trimmed = text.trim()
  if (trimmed === '') return true
  // 整句报时：`时间 17:35。` 是等待期的节拍器，不带任何对象，直接算碎片。
  // 剥数字的成本比误判低得多——真正的「14:05 事故」剥完还剩「事故」两字实词。
  if (CLOCK_LINE_RE.test(trimmed)) return true
  if (isEnFragment(trimmed)) return true
  // 代码行没有中文实词，却一个字都不能少：`}`、`function flatText(content) {...`、
  // `1. mkdir /tmp/smfix` 全被当成碎片砍掉过；连代码围栏收尾的 `.``` 也砍过，
  // 砍掉会让整段代码渲染坏掉。带代码/标记符号的一律不算碎片。
  if (CODE_RE.test(trimmed)) return false
  if (contentWords(trimmed).size > 0) return false
  return trimmed.length <= maxChars
}

const FILLER_RE = /(继续|下一步|接下来|然后|执行|推进|做好|完成|处理|看看|检查|思考|应该|需要|可以|就行|即可|没问题|开始|动手|保持|注意|确保)/
const OBJECT_RE = /[0-9]|[A-Za-z_]{2,}|[/\\]|[「」"“”'`]/
/** 代码特征：有这些符号的句子是代码，再短也不能当碎片。 */
const CODE_RE = /[(){}\[\]=<>;,|&$`]|^[-*#>]|\/\/|\/\*/

/** 合并 + 校验配置；非法值直接抛，不静默降级。 */
function normalizeConfig(input) {
  const cfg = { ...DEFAULTS }
  for (const [key, value] of Object.entries(input ?? {})) {
    if (!(key in DEFAULTS)) throw new Error(`thinking-guard: unknown config key "${key}"`)
    if (typeof value === typeof DEFAULTS[key]) cfg[key] = value
    else throw new Error(`thinking-guard: config "${key}" expects ${typeof DEFAULTS[key]}`)
  }
  if (!Number.isInteger(cfg.checkEveryChars) || cfg.checkEveryChars < 1) {
    throw new Error('thinking-guard: checkEveryChars must be an integer >= 1')
  }
  if (!(cfg.minRepeats >= 2)) throw new Error('thinking-guard: minRepeats must be >= 2')
  if (!(cfg.maxPeriod >= cfg.minPeriod)) throw new Error('thinking-guard: maxPeriod must be >= minPeriod')
  if (!(cfg.holdChars >= 0)) throw new Error('thinking-guard: holdChars must be >= 0')
  return cfg
}

// ---------------------------------------------------------------- detection

/** 句/行边界：中文句末、换行、英文句号（后跟空白或结尾）。 */
const BOUNDARY_RE = /[。！？!?；;\n]|\.(?=\s|$)/g

/**
 * 把字符偏移挪到它之前最近的边界之后，保证截断点永远落在整句/整行上。
 * @returns 对齐后的偏移；偏移前面没有任何边界时返回 undefined（表示不该在这里切）
 */
function alignToBoundary(text, offset) {
  if (offset <= 0) return 0
  if (offset >= text.length) return text.length
  const head = text.slice(0, offset)
  BOUNDARY_RE.lastIndex = 0
  let last = -1
  let m
  while ((m = BOUNDARY_RE.exec(head))) last = m.index + m[0].length
  return last <= 0 ? undefined : last
}

/** 周期重复：尾部是否形成 >= minRepeats 段的严格同周期结构。 */

/**
 * 周期单元里有没有内容字符（汉字 / 字母 / 数字）。
 * 纯标点或空白的周期是分隔线（`====`、`----`、`。。。`），不是退化，必须放过。
 */
function hasContentChar(unit) {
  return /[A-Za-z0-9\u4e00-\u9fa5]/.test(unit)
}

/**
 * 短周期重复：模型塌缩成「能独立成句的最短单元」后不停自我复制。
 * 这是 reasoning 通道最狠的形态 —— `好好好好…`、`Go.Go.Go.` —— 周期只有 1-2，
 * 落不进 minPeriod=4 的常规扫描，必须单独认。判据是尾部严格同周期，
 * 且周期单元含内容字符、重复总量够长（minShortCycleChars），所以分隔线不会误伤。
 */
function detectShortCycle(text, cfg) {
  const tail = text.length > cfg.trackChars ? text.slice(-cfg.trackChars) : text
  const n = tail.length
  const ceiling = Math.min(cfg.minPeriod - 1, Math.floor(n / cfg.minRepeats))
  for (let p = 1; p <= ceiling; p++) {
    if (tail[n - 1] !== tail[n - 1 - p]) continue
    let reps = 1
    let i = n - p
    while (i - p >= 0 && tail.slice(i - p, i) === tail.slice(i, i + p)) {
      reps += 1
      i -= p
    }
    if (reps < cfg.minRepeats) continue
    if (reps * p < cfg.minShortCycleChars) continue
    if (!hasContentChar(tail.slice(i, i + p))) continue
    const offset = text.length - tail.length
    const raw = offset + i + p
    // 单字吸子本来就没有句号可对，不强求边界；对得上就用边界，对不上留第一份。
    const aligned = alignToBoundary(text, raw) ?? raw
    return { kind: 'cycle', period: p, reps, keepChars: aligned, mute: true }
  }
  return undefined
}

function detectCycle(text, cfg) {
  const tail = text.length > cfg.trackChars ? text.slice(-cfg.trackChars) : text
  const n = tail.length
  const maxP = Math.min(cfg.maxPeriod, Math.floor(n / cfg.minRepeats))
  for (let p = cfg.minPeriod; p <= maxP; p++) {
    if (tail[n - 1] !== tail[n - 1 - p]) continue
    let reps = 1
    let i = n - p
    while (i - p >= 0 && tail.slice(i - p, i) === tail.slice(i, i + p)) {
      reps += 1
      i -= p
    }
    if (reps >= cfg.minRepeats) {
      // 纯标点/空白的周期是分隔线（`====`、`----`），不是退化。
      if (!hasContentChar(tail.slice(i, i + p))) continue
      // 保留重复成立的第一份，只砍后续；keepChars 是相对传入 text 的绝对偏移。
      const offset = text.length - tail.length
      const raw = offset + i + p
      // 对齐到最近的句/行边界：周期大概率是「一行」「一句话」，但 keepChars 是
      // 字符偏移，落在周期内部就会把最后保留的那份切成半句（实测把
      // `| port | 8080 |` 切成了 `| port |`）。对不齐就换下一个周期试。
      const aligned = alignToBoundary(text, raw)
      if (aligned === undefined) continue
      return { kind: 'cycle', period: p, reps, keepChars: aligned, mute: true }
    }
  }
  return undefined
}

/** 句级同义反复：最近三句两两高度相似。 */
/**
 * 提取一句话里的「具体对象签名」（数字 + 路径）。两句签名不同，就算措辞再像，
 * 也是在说两件不同的事，不该判成同义反复。
 * @param sentence 已 trim 的句子
 * @returns 可比较的签名字符串
 */
function objectSignature(sentence) {
  const numbers = sentence.match(/[0-9]+/g)?.join(',') ?? ''
  const paths = sentence.match(/[/\\][\w./-]+/g)?.join(',') ?? ''
  return `${numbers}|${paths}`
}

function detectSentenceLoop(text, cfg) {
  const window = text.length > cfg.sentenceWindowChars ? text.slice(-cfg.sentenceWindowChars) : text
  const sentences = window
    .split(/[。！？!?；;\n]+/)
    .map(s => s.trim())
    .filter(s => s.length >= 4 && !isFragmentSentence(s, cfg.fragmentMaxChars))
  if (sentences.length < 3) return undefined
  const tail = sentences.slice(-3)
  // 实词指纹代替 bigram：换词重说（「需要/应该/可以」换来换去）在字面上不相似，
  // 但实词集合完全相同——那才是真正的同义反复。
  const sets = tail.map(contentWords)
  if (sets.some(set => set.size === 0)) return undefined
  // 对象签名不同的不算同义反复：`先看第 1 行` 和 `先看第 2 行` 说的是两件事。
  if (new Set(tail.map(objectSignature)).size > 1) return undefined
  const jaccard = (left, right) => {
    let shared = 0
    for (const word of left) if (right.has(word)) shared += 1
    return shared / (left.size + right.size - shared)
  }
  const ab = jaccard(sets[0], sets[1])
  const bc = jaccard(sets[1], sets[2])
  if (ab >= cfg.sentenceSimilarity && bc >= cfg.sentenceSimilarity) {
    return { kind: 'sentence', similarity: Math.min(ab, bc), mute: true }
  }
  return undefined
}

/**
 * 空转：连续若干句都「没有新实词」——说法在变，信息没变。
 *
 * 这是碎片判据抓不到的那一类：句子够长、语法正常、读起来也不重复，
 * 但每一句的实词集合都已经在前面出现过。
 * @param text 已累积的全文
 */
function detectStall(text, cfg) {
  if (!cfg.stallMinSentences) return undefined
  const window = text.length > cfg.stallWindowChars ? text.slice(-cfg.stallWindowChars) : text
  const offset = text.length - window.length
  const sentences = []
  const delim = /[。！？!?；;\n]|\.(?=\s|$)/g
  let cursor = 0
  let match
  const push = (from, to) => {
    const raw = window.slice(from, to)
    const trimmed = raw.trim()
    if (!trimmed) return
    const start = from + raw.indexOf(trimmed)
    sentences.push({ text: trimmed, start: offset + start })
  }
  while ((match = delim.exec(window))) {
    push(cursor, match.index)
    cursor = match.index + match[0].length
  }
  push(cursor, window.length)

  const seen = new Set()
  let run = 0
  let runStart = -1
  for (const sentence of sentences) {
    const words = contentWords(sentence.text)
    if (words.size === 0) continue
    let novel = 0
    let carriesNumber = false
    for (const word of words) {
      if (seen.has(word)) continue
      seen.add(word)
      novel += 1
      if (word.startsWith('n:') || word.startsWith('p:')) carriesNumber = true
    }
    // 「无新增」不要求字面完全一致：新词占比低于 stallNoveltyRatio 就算没产生信息，
    // 换词重说（需要→应该→可以）属于这一类。带新数字或新路径的一定算有信息。
    const fresh = carriesNumber || novel / words.size > cfg.stallNoveltyRatio
    if (fresh) {
      run = 0
      runStart = -1
      continue
    }
    run += 1
    if (run === 1) runStart = sentence.start
    if (run >= cfg.stallMinSentences) {
      return { kind: 'stall', run, mute: true, keepChars: runStart }
    }
  }
  return undefined
}

/**
 * 空话填充：连续若干条短句都在说「要做什么」，且不含任何具体对象。
 * 默认只提醒不截断——它比周期重复更容易误伤正常推理。
 */
/**
 * 碎片填充：真实退化不是整齐周期，而是「做。好。做。执行。」这种无对象短句堆。
 * 一条尾巴上连续 >= fragmentMinRun 句都 <=6 字且不含具体对象，即判定为填坑。
 * 另外同一碎片在整个窗口里累计出现 >= fragmentTopCount 次也判定
 * （应付被少量真判断打断的情况）。
 */
/**
 * 短窗突发：只看尾巴 burstWindowChars 字。
 *
 * 大窗口（fragmentWindowChars=800）要等垃圾占到窗口句数六成才判，那时前面的
 * 垃圾已经被放行给宿主了，字符流收不回来，块尾重写也只补得回 buf 里那几十字。
 * 所以另开一条快路：尾部连续 8 句以上碎片、且占这段的八成，就地判掉。
 */
function detectFragmentBurst(text, cfg) {
  const window = text.length > cfg.burstWindowChars ? text.slice(-cfg.burstWindowChars) : text
  const offset = text.length - window.length
  const sentences = []
  const delim = /[。！？!?；;\n]|\.(?=\s|$)/g
  let cursor = 0
  let m
  while ((m = delim.exec(window))) {
    const raw = window.slice(cursor, m.index)
    const trimmed = raw.trim()
    if (trimmed) {
      const start = cursor + raw.indexOf(trimmed)
      sentences.push({ text: trimmed, start: offset + start })
    }
    cursor = m.index + m[0].length
  }
  if (sentences.length < cfg.burstMinSentences) return undefined
  let run = 0
  for (let i = sentences.length - 1; i >= 0; i -= 1) {
    if (!isFragmentSentence(sentences[i].text, cfg.fragmentMaxChars)) break
    run += 1
  }
  if (run < cfg.burstMinSentences) return undefined
  if (run / sentences.length < cfg.burstRatio) return undefined
  return { kind: 'fragment', run, mute: true, keepChars: sentences[sentences.length - run].start }
}

function detectFragmentFlood(text, cfg) {
  const window = text.length > cfg.fragmentWindowChars ? text.slice(-cfg.fragmentWindowChars) : text
  const offset = text.length - window.length
  // 分隔符同时认中文标点和「英文句号 + 空白/结尾」，否则整段英文只算一句。
  const sentences = []
  const delim = /[。！？!?；;\n]|\.(?=\s|$)/g
  let cursor = 0
  let m
  const push = (from, to) => {
    const raw = window.slice(from, to)
    const trimmed = raw.trim()
    if (!trimmed) return
    const start = from + raw.indexOf(trimmed)
    sentences.push({ text: trimmed, start: offset + start, end: offset + start + trimmed.length })
  }
  while ((m = delim.exec(window))) {
    push(cursor, m.index)
    cursor = m.index + m[0].length
  }
  push(cursor, window.length)
  if (sentences.length < cfg.fragmentMinSentences) return undefined

  const isFragment = (sentence) => isFragmentSentence(sentence.text, cfg.fragmentMaxChars)

  // 连续碎片尾巴
  let run = 0
  for (let i = sentences.length - 1; i >= 0; i -= 1) {
    if (!isFragment(sentences[i])) break
    run += 1
  }
  // 尾部连续碎片，且已经占到窗口句数的六成以上 → 这是彻底空转，整段砍。
  // 占比不到六成说明中间还有真内容，交给下面的密度分支做过滤。
  if (run >= cfg.fragmentMinRun && run / sentences.length >= 0.6) {
    const start = sentences[sentences.length - run].start
    return { kind: 'fragment', run, mute: true, keepChars: start }
  }

  // 间隔型：碎片不再连续，而是插在真内容之间（「先改那句……做。好。执行。做。然后回复。」）。
  // 这种不能整段砍——真内容会被一起牺牲——改为把碎片句滤掉。
  let fragmentTotal = 0
  for (const sentence of sentences) if (isFragment(sentence)) fragmentTotal += 1
  const ratio = fragmentTotal / sentences.length

  // 插入式打拍子（2026-12-04 补，主人报「有的会话会根据时间关键词导致思考退化」）。
  // 块还短时碎片只攒到 3 句，够不到 fragmentMinTotal=4，但形态已经成立：
  //   提交 #65。时间 12:30。时间紧。git add + commit + 文档 + 推送。时间紧。提交消息要写清楚。
  // 88 字、7 句、3 个碎片 —— 真退化，但被 4 句门槛放过。
  // 纯报时句是零信息强信号，它出现在**非句首**位置，说明模型在等结果时给自己打拍子。
  // 词首报时（「现在 14:35，开始跑测试」）不算，防止正常开场误杀。
  // 实测真实会话里 54 个 88–151 字的短块符合此形态，全部是退化。
  const clockDrum = sentences.some((sentence, index) => index > 0
    && index < sentences.length - 1
    && isDrumAnchor(sentence.text))
  if (clockDrum && fragmentTotal >= cfg.fragmentMinTotal - 1 && ratio >= cfg.fragmentRatio) {
    return { kind: 'fragment-drip', run: fragmentTotal, ratio, mute: false, filter: true, drum: true }
  }

  if (fragmentTotal >= cfg.fragmentMinTotal && ratio >= cfg.fragmentRatio) {
    // 一句真内容都没有 → 整段就是垃圾，直接砍。
    if (fragmentTotal === sentences.length) {
      return { kind: 'fragment', run: fragmentTotal, mute: true, keepChars: sentences[0].start }
    }
    return { kind: 'fragment-drip', run: fragmentTotal, ratio, mute: false, filter: true }
  }
  // 累计复读
  const counts = new Map()
  for (const sentence of sentences) {
    if (!isFragment(sentence)) continue
    counts.set(sentence.text, (counts.get(sentence.text) ?? 0) + 1)
  }
  let topText
  let topCount = 0
  for (const [key, value] of counts) {
    if (value > topCount) {
      topText = key
      topCount = value
    }
  }
  if (topCount >= cfg.fragmentTopCount) {
    const firstIndex = sentences.findIndex(sentence => sentence.text === topText)
    const start = firstIndex >= 0 ? sentences[firstIndex].start : sentences[0].start
    return { kind: 'fragment', run: topCount, repeat: topText, mute: true, keepChars: start }
  }

  return undefined
}

function detectFiller(text, cfg) {
  const window = text.length > cfg.fillerWindowChars ? text.slice(-cfg.fillerWindowChars) : text
  const sentences = window
    .split(/[。！？!?；;\n]+/)
    .map(s => s.trim())
    .filter(Boolean)
  if (sentences.length < cfg.fillerMinSentences) return undefined
  const tail = sentences.slice(-cfg.fillerMinSentences)
  const allFiller = tail.every((sentence) => {
    if (sentence.length > 28) return false
    // 用实词判「有没有说东西」而不是 OBJECT_RE：中文名词短语（「折叠条外观」）
    // 里没有数字/英文/路径，旧判据一律当空话，灰条就是这么冒出来的。
    if (contentWords(sentence).size > 0) return false
    return FILLER_RE.test(sentence)
  })
  if (!allFiller) return undefined
  return { kind: 'filler', mute: cfg.muteOnFiller }
}

/**
 * 句子归一化成「模板」：数字一律抹成占位符，标点空白全去，**英文词保留原样**。
 * 抹数字是因为报时句 `时间 16:35` → `时间 16:37` 只差一个数字，字符层面看是
 * 两句不同的话，模板层面看是同一句念两遍 —— 退化正是这个形态。
 * 英文词不能归一：试过把 `[A-Za-z0-9_.-/]{2,}` 全抹成占位符，结果 `dsh-agent`
 * `inbox` `append` 全变成同一个模板，正常技术思考被误判 28%。
 */
function sentenceTemplate(seg) {
  return seg
    .replace(/```[\s\S]*?```/g, '\u2039code\u203a')
    .replace(/`[^`]*`/g, '\u2039code\u203a')
    .replace(/\d+/g, '\u2039n\u203a')
    .replace(/[\s\p{P}\p{S}]/gu, '')
}

/**
 * 结构判据：不认词，只认形状。
 *
 * 退化会换壳 —— 报时句被剥掉之后当天就换成「时间紧。行动。时间紧。行动。」，
 * 命中率从 96% 掉到 10%，退化量却没少。任何锚在具体词上的判据都只是
 * 「已知形态的黑名单」，而模型是生成器，黑名单永远追不上。
 * 这个判据只看四个与词无关的量：
 *   短句占比 / 单一模板最高占比 / 重复句占比 / 模板丰富度。
 *
 * 2026-12-04 在 fishtank 会话 807 个真实块上实测（p10/p50/p90）：
 *   退化块  短句 0.48/0.67/0.86   top 0.14/0.24/0.38  重复 0.00/0.30/0.50  丰富度 0.57/0.73/0.89
 *   正常块  短句 0.20/0.41/0.61   top 0.04/0.11/0.22  重复 0.00/0.00/0.19  丰富度 0.81/0.94/1.00
 * 判据（句数>=10 且 topCount>=3 且 topShare>=0.12 且 shortShare>=0.45）：
 *   召回 72%，误判 13%。
 *
 * 误判偏高，所以它**不删字**，只标 watch：告诉状态机「这块有嫌疑」，
 * 让宽限期缩短、检查加密，给已知判据提供先验。删字仍由精确判据执行。
 */
function detectStructural(text, cfg) {
  const window = text.length > cfg.fragmentWindowChars ? text.slice(-cfg.fragmentWindowChars) : text
  // 句子边界不能把「1.」「2.」这种编号列表项切成孤零零的数字：`1. 建临时目录`
  // 按英文句号切开会得到一句 `1.`，归一化后就是模板 `‹n›`，同一个块里三个编号
  // 就凑成「最高频模板出现 3 次」，正常的技术列表全被判可疑（实测 13% 误判全是它）。
  // 所以句号前是数字时不切。
  const delim = /[。！？!?；;\n]|(?<!\d)\.(?=\s|$)/g
  const sentences = []
  let cursor = 0
  let m
  while ((m = delim.exec(window))) {
    const t = window.slice(cursor, m.index).trim()
    if (t) sentences.push(t)
    cursor = m.index + m[0].length
  }
  const tail = window.slice(cursor).trim()
  if (tail) sentences.push(tail)
  if (sentences.length < cfg.structuralMinSentences) return undefined

  const counts = new Map()
  let short = 0
  for (const sentence of sentences) {
    if (sentence.length <= cfg.structuralShortChars) short += 1
    const tpl = sentenceTemplate(sentence)
    if (!tpl) continue
    counts.set(tpl, (counts.get(tpl) ?? 0) + 1)
  }
  const total = sentences.length
  let topCount = 0
  let repeated = 0
  for (const [, c] of counts) {
    if (c > topCount) topCount = c
    if (c >= 3) repeated += c
  }
  const topShare = topCount / total
  const shortShare = short / total
  if (topCount < 3 || topShare < 0.12 || shortShare < 0.45) return undefined
  return {
    kind: 'structural',
    sentences: total,
    topShare,
    shortShare,
    repeatShare: repeated / total,
    uniq: counts.size / total,
    mute: false,
    filter: false,
    watch: true,
  }
}

function analyze(text, cfg) {
  return detectFragmentBurst(text, cfg)
    ?? detectFragmentFlood(text, cfg)
    ?? detectShortCycle(text, cfg)
    ?? detectCycle(text, cfg)
    ?? detectSentenceLoop(text, cfg)
    ?? detectStall(text, cfg)
    ?? detectFiller(text, cfg)
    ?? detectStructural(text, cfg)
}

// -------------------------------------------------------------- stream guard

/**
 * 一条流里每个块的状态机。
 * `all` 只用于检测（尾部检测，超长裁头）；`buf` 是滞后放行缓冲；
 * `emitted` 是真正放行出去的文本，block-end 改写时以它为准。
 */
function createBlockState() {
  return {
    blockType: undefined,
    all: '',
    buf: '',
    emitted: '',
    muted: false,
    filtering: false,
    pendingHit: undefined,
    /** 累计吃进的字数；all 会被裁头，长度不再增长，检查节奏必须靠它。 */
    consumed: 0,
    dropped: 0,
    hit: undefined,
    /**
     * 结构判据标了「这块形状可疑」，但还没到删字的把握。
     * 作用：宽限期压到 1/4、检查间隔不再随长度放宽，让精确判据更早起作用。
     */
    watch: false,
    lastCheck: 0,
    /** 命中时的样本（面板展示用，命中那一刻就固定，别让后续文本覆盖）。 */
    sample: '',
    /** 是否已把 hit 报给面板，避免同一次命中重复计数。 */
    hitReported: false,
    /** 已上报的丢弃字数（settle 报增量用）。 */
    reportedDropped: 0,
    /** 被比例/预算闸门拦下的次数。 */
    suppressed: 0,
    reportedSuppressed: 0,
    /**
     * 连续碎片句数（跨批累加）。流式里一次只拿到一两句，单批看永远到不了
     * 动手门槛；遇到非碎片句归零，这样「连着十几句空转」才判得出来。
     */
    fragRun: 0,
    /** 本轮丢弃预算 `{left:number}`，由 apply 层按会话传进来。 */
    budget: undefined,
  }
}

/**
 * 宽限期里算不算「出现了真内容」：只要有一句够长或带具体对象，就认为模型确实在干活。
 * @param fresh 命中点之后新增的文本
 */
function hasSubstance(fresh, cfg) {
  for (const raw of fresh.split(/[。！？!?；;\n]+|\.(?=\s|$)/)) {
    const sentence = raw.trim()
    if (!sentence) continue
    // 先排除空动作词：`do it` 里那两个字母不是「对象」。
    if (isFragmentSentence(sentence, cfg.fragmentMaxChars)) continue
    // 「有具体对象」= 剥掉虚词后还剩实词；数字/路径在 contentWords 里已是独立词。
    if (contentWords(sentence).size > 0) return true
  }
  return false
}

/**
 * 过滤模式：把已经完整的句子逐句判一遍，碎片丢掉，真内容原样放行。
 * 只管到最后一个完整句边界，剩下不完整的尾巴留在 buf 里等。
 * @returns 可以放行的文本；没有完整句时 undefined
 */
/**
 * 观察模式的影子喂养：只维护检测窗口和命中状态，不动 buf、不拦文本。
 * 用它算「如果真开守卫，这里会不会命中」，统计出来的数字才可信。
 */
function shadowFeed(state, text, cfg) {
  state.all += text
  state.consumed += text.length
  if (state.all.length > cfg.trackChars) {
    state.all = state.all.slice(-Math.floor(cfg.trackChars / 2))
  }
  // 检查间隔随文本长度自适应：4000 字的块按固定 24 字一检要跑 167 次 analyze
  // （实测 633ms），而周期判据不需要这么密——越长越疏，灵敏度几乎不损失。
  const interval = state.watch
    ? cfg.checkEveryChars
    : cfg.checkEveryChars + Math.min(40, Math.floor(state.consumed / 200))
  if (state.consumed - state.lastCheck < interval) return
  state.lastCheck = state.consumed
  const hit = analyze(state.all, cfg)
  if (!hit) return
  if (!state.hit) {
    state.hit = hit
    state.sample = state.all.slice(-160)
  }
}

/**
 * 是否允许丢这么多字：单块比例 + 整轮预算两道闸。
 * 任何一道不许，就整段放行并记一条 suppressed，绝不让守卫把正常思考吃光。
 */
function mayDrop(state, wouldDrop, cfg, budget) {
  if (wouldDrop <= 0) return true
  // 硬中断是用户显式开的强干预：命中就停流，不存在「吃掉后续正常思考」的风险，
  // 熔断对它没意义，开了反而让 abortOnHit 失效。
  if (cfg?.abortOnHit) return true
  const consumed = Math.max(1, state.consumed)
  if (cfg.maxDropRatio > 0 && consumed >= (cfg.minRatioChars ?? 200)
    && (state.dropped + wouldDrop) / consumed > cfg.maxDropRatio) return false
  if (budget && Number.isFinite(budget.left) && wouldDrop > budget.left) return false
  return true
}

/**
 * 鼓点后续句：锚点句后面紧跟的短句也是一拍。
 *
 * 「时间紧。行动。」里的「行动」是实词，`isFragmentSentence` 会放行，于是
 * 一个节拍只删掉前半（时间紧），后半（行动）继续留在块里 —— 模型下一轮
 * 看见自己还在喊「行动」，接着喊。实测 2026-12-04 会话每块重复三五次。
 * 只收集长度 ≤ fragmentMaxChars 的短句，且必须紧跟在锚点句之后，正常论述
 * 里「现在 14:35，开始跑测试」这种锚点不在句首、后面也没有孤立短句，不受影响。
 */
function drumFollowSet(all, cfg) {
  const split = /[。！？!?；;\n]|\.(?=\s|$)/g
  const parts = []
  let cursor = 0
  let m
  while ((m = split.exec(all))) {
    parts.push(all.slice(cursor, m.index))
    cursor = m.index + m[0].length
  }
  parts.push(all.slice(cursor))
  const set = new Set()
  // 连续分隔符（「时间紧。\n行动。」里的 。 和 \n）会切出空段，空段必须跳过但不能
  // 把「上一句」也清掉，否则锚点后面那句永远接不上。
  let prevBody = ''
  for (const part of parts) {
    const cur = part.trim()
    if (!cur) continue
    if (prevBody && cur.length <= cfg.fragmentMaxChars && isDrumAnchor(prevBody)) set.add(cur)
    prevBody = cur
  }
  return set
}

function applyFilter(state, cfg, force = false) {
  const delim = /[。！？!?；;\n]|\.(?=\s|$)/g
  let lastEnd = -1
  let m
  while ((m = delim.exec(state.buf))) lastEnd = m.index + m[0].length
  if (lastEnd < 0) {
    if (!force && state.buf.length <= cfg.maxSentenceChars) return undefined
    lastEnd = state.buf.length
  }
  const chunkText = state.buf.slice(0, lastEnd)
  state.buf = state.buf.slice(lastEnd)

  const split = /[。！？!?；;\n]|\.(?=\s|$)/g
  const parts = []
  let cursor = 0
  while ((m = split.exec(chunkText))) {
    parts.push(chunkText.slice(cursor, m.index + m[0].length))
    cursor = m.index + m[0].length
  }
  if (cursor < chunkText.length) parts.push(chunkText.slice(cursor))

  const bodyOf = (seg) => seg.replace(/[。！？!?；;\n]|\s+$/g, '').trim()
  const drumMode = state.hit?.drum === true
  const drumFollow = drumMode ? drumFollowSet(state.all, cfg) : undefined
  const isFrag = (seg) => {
    const body = bodyOf(seg)
    if (body === '') return false
    if (drumFollow?.has(body)) return true
    return isFragmentSentence(body, cfg.fragmentMaxChars)
  }
  /**
   * 「硬空转」：中文里剥掉虚词后一个字都不剩的极短句（做 / 好 / 发话 / 动手）。
   * 这种句子单句也是垃圾，立刻丢；英文短句则可能是有意义的过渡
   * （"Let me check it." 剥完也只剩虚词），必须成片出现才丢。
   */
  const isHardFrag = (seg) => {
    const body = bodyOf(seg)
    if (!body || /^[A-Za-z]/.test(body)) return false
    if (CODE_RE.test(body)) return false
    if (contentWords(body).size > 0) return false
    return body.replace(/[\s\p{P}\p{S}]/gu, '').length <= 6
  }

  const frags = parts.filter(isFrag)
  // 连续碎片句数跨批累加：流式里一次只拿到一两句，单看永远到不了门槛。
  // 遇到非碎片句就归零——真退化是「连着十几句没对象」，不是零散夹几句。
  let run = state.fragRun ?? 0
  let hard = false
  for (const seg of parts) {
    if (isHardFrag(seg)) { hard = true; run += 1; continue }
    if (isFrag(seg)) run += 1
    else run = 0
  }
  state.fragRun = run
  // 连 3 句才动手。门槛从 2 提到 3 的理由：实测里两句英文过渡句
  // （"I should check it. Let me look at the log."）夹在技术叙述中间就被判成
  // 退化，一次丢 93 字；真退化从来不是两句。硬空转（做/好/动手）单句即删。
  // drum 命中是例外：打拍子是**间隔**出现的（时间紧。内容。时间紧。），连续计数器
  // 必然归零，靠 run>=3 永远不动手，于是整块原样放行。这里改成单句即删。
  const act = drumMode ? parts.some(isFrag) : (run >= 3 || hard)
  let out = ''
  if (!act) {
    out = chunkText
  } else {
    let dropLen = 0
    for (const seg of parts) if (isFrag(seg)) dropLen += seg.length
    if (!mayDrop(state, dropLen, cfg, state.budget)) {
      // 比例或预算闸门拦下：整批原样放行，记一条 suppressed 给面板看。
      state.suppressed = (state.suppressed ?? 0) + 1
      out = chunkText
    } else {
      for (const seg of parts) {
        if (isFrag(seg)) state.dropped += seg.length
        else out += seg
      }
      if (state.budget) state.budget.left -= dropLen
    }
  }
  if (!out) return undefined
  state.emitted += out
  return out
}

/**
 * 宽限期：命中后先观察多少字，确认真内容就撤销判定。
 * 结构判据标了可疑时压到 1/4 —— 嫌疑块里再等 160 字，垃圾早就流进历史了。
 */
function graceLimit(state, cfg) {
  return state.watch ? Math.max(20, Math.floor(cfg.graceChars / 4)) : cfg.graceChars
}

function feed(state, text, cfg) {
  if (state.muted) {
    // 预算耗尽就解除静音：宁可漏杀，也不让一次误判把整块思考吃干净。
    if (state.budget && Number.isFinite(state.budget.left) && state.budget.left <= 0) {
      state.muted = false
      state.suppressed += 1
    } else {
      state.dropped += text.length
      if (state.budget) state.budget.left -= text.length
      return undefined
    }
  }
  state.all += text
  state.buf += text
  state.consumed += text.length
  if (state.all.length > cfg.trackChars) {
    // 只管裁头。宽限期与截断点都按「距末尾多少字」记（见 setPending），
    // 所以这里不需要跟着挪偏移，挪了反而会让检查窗覆盖到旧内容。
    state.all = state.all.slice(-Math.floor(cfg.trackChars / 2))
  }

  // 宽限期内：先看模型接下来写的是不是真内容，是就撤销判定。
  if (state.pendingHit) {
    state.pendingHit.tail += text.length
    // keepTail 也是「距末尾多远」，新文本一来它同样要跟着长，否则结算时
    // limit 会把命中点之后又攒下的垃圾当成「该保留的前缀」放出去。
    if (state.pendingHit.keepTail != null) state.pendingHit.keepTail += text.length
    const freshStart = Math.max(0, state.all.length - state.pendingHit.tail)
    if (hasSubstance(state.all.slice(freshStart), cfg)) {
      state.pendingHit = undefined
      state.hit = undefined
    } else if (state.pendingHit.tail >= graceLimit(state, cfg)) {
      return settlePending(state, cfg)
    } else {
      // 观察期不放行，等结论；这样确认命中时能整段丢弃。
      return undefined
    }
  }

  if (state.filtering) return applyFilter(state, cfg)

  // 注意用 consumed 而不是 all.length：all 超 trackChars 后被裁到定长，
  // all.length 不再增长，用它做差会让检测在长思考里永久停摆。
  const interval = cfg.checkEveryChars + Math.min(40, Math.floor(state.consumed / 200))
  if (state.consumed - state.lastCheck >= interval) {
    state.lastCheck = state.consumed
    const hit = analyze(state.all, cfg)
    if (hit && hit.mute) {
      if (cfg.graceChars <= 0) {
        state.muted = true
        state.hit = hit
        const bufStart = state.all.length - state.buf.length
        const fallback = state.buf.match(/^[^。！？!?；;\n]*[。！？!?；;]/)?.[0].length ?? 0
        const limit = hit.keepChars == null ? fallback : hit.keepChars - bufStart
        const keepLen = Math.max(0, Math.min(limit, state.buf.length))
        const keep = state.buf.slice(0, keepLen)
        state.dropped += state.buf.length - keep.length
        state.buf = ''
        if (keep) {
          state.emitted += keep
          return keep
        }
        return undefined
      }
      state.pendingHit = setPending(state, hit)
      return undefined
    }
    // 结构判据只标可疑，不删字：它误判 13%，删字仍交给精确判据。
    if (hit && hit.watch) {
      state.watch = true
      state.lastCheck = state.consumed
      return undefined
    }
    if (hit && hit.filter) {
      state.filtering = true
      if (!state.hit) state.hit = hit
      return applyFilter(state, cfg)
    }
    if (hit && !state.hit) state.hit = hit
  }
  if (state.buf.length > cfg.holdChars) {
    // 放行点也按边界对齐：否则周期判据想保到某行末时，前面已经放了半行，
    // 收不回来，输出尾部就成了 `| port |` 这种半句（实测 4 行表格）。
    const cut = alignToBoundary(state.buf, state.buf.length - cfg.holdChars) ?? (state.buf.length - cfg.holdChars)
    // 放行前把尾巴上连续的空转句退回来别放：检查是按 interval 跳着来的，
    // 长思考里垃圾往往在两次检查之间已经放出去半截（实测残留 3 句「做。」），
    // 放出去就收不回了。
    const out = trimTrailingFragments(state.buf.slice(0, cut), cfg)
    state.buf = state.buf.slice(out.length)
    state.emitted += out
    return out || undefined
  }
  return undefined
}

/**
 * 记录一次「等宽限期确认」的命中。
 *
 * 偏移全部记成**距末尾多少字**：`tail` 是命中之后又来了多少字（观察期长度），
 * `keepTail` 是截断点离末尾多远。窗口裁头只影响前缀，这两种量都不变，
 * 所以不需要在裁头时同步修正（之前用绝对偏移，裁头后会把整窗旧内容当成
 * 「命中后新出现的内容」，hasSubstance 一看有实体就撤销判定，命中全漏）。
 */
function setPending(state, hit) {
  state.pendingHit = {
    hit,
    tail: 0,
    keepTail: hit.keepChars == null ? undefined : state.all.length - hit.keepChars,
  }
  return state.pendingHit
}

/** 落实宽限期里的判定：保留截断点之前的缓冲，其余丢弃。 */
/**
 * 结算兜底：把 keep 尾巴上连续的空转句全砍掉。
 * keepChars 是各检测器自报的偏移，长思考里窗口被裁头后它会和实际不符
 * （实测 9050 字的块残留 3 句「做。」），这里统一收口，不信任精确偏移。
 */
function trimTrailingFragments(text, cfg) {
  if (!text) return text
  const delim = /[。！？!?；;\n]|\.(?=\s|$)/g
  const parts = []
  let cursor = 0
  let m
  while ((m = delim.exec(text))) {
    parts.push(text.slice(cursor, m.index + m[0].length))
    cursor = m.index + m[0].length
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  let end = parts.length
  while (end > 0) {
    const seg = parts[end - 1].trim()
    if (!seg) { end -= 1; continue }
    if (!isFragmentSentence(seg, cfg.fragmentMaxChars)) break
    end -= 1
  }
  return end === parts.length ? text : parts.slice(0, end).join('')
}

function settlePending(state, cfg) {
  const pending = state.pendingHit
  const fallback = state.buf.match(/^[^。！？!?；;\n]*[。！？!?；;]/)?.[0].length ?? 0
  const limit = pending.keepTail == null ? fallback : state.buf.length - pending.keepTail
  const keep = trimTrailingFragments(state.buf.slice(0, Math.max(0, Math.min(limit, state.buf.length))), cfg)
  const wouldDrop = state.buf.length - keep.length
  // 熔断：一次要丢的超过本轮预算或单块比例上限，就整段放行，宁可漏杀。
  if (cfg && !mayDrop(state, wouldDrop, cfg, state.budget)) {
    state.suppressed += 1
    state.hit = pending.hit
    const out = state.buf
    state.buf = ''
    state.pendingHit = undefined
    state.emitted += out
    return out || undefined
  }
  state.muted = true
  state.hit = pending.hit
  state.dropped += wouldDrop
  state.buf = ''
  state.pendingHit = undefined
  if (keep) state.emitted += keep
  return keep || undefined
}

/**
 * 命中后回扫已放行文本的尾段，把碎片句剔出去。
 *
 * 为什么要这一步：滞后放行只有 holdChars（默认 40）那么长，检测第一次命中
 * 常常在 90 字左右，这时候块的开头几十字早就作为 delta 吐出去了 ——
 * 而那几十字恰恰是退化块的开头（「时间 16:35。做。时间 16:36。…」）。
 * 它们留在 block-end 的 text 里就会被写进会话历史，下一轮连同 reasoning
 * 一起原样喂回模型（dsh-llm-deepseek 把历史 reasoning 序列化成 thinking），
 * 模型看见自己在打拍子，就接着打。这就是「上下文污染」的回流路径。
 *
 * 只回扫末尾 windowChars 字，前面的正常内容一个字都不动；也只在已经确认命中
 * （muted / filtering）之后才跑，不会拿正常思考开刀。
 */
function purgeEmittedTail(state, cfg, windowChars = 240) {
  const full = state.emitted
  if (!full) return full
  const cut = Math.max(0, full.length - windowChars)
  const head = full.slice(0, cut)
  const tail = full.slice(cut)
  const split = /[。！？!?；;\n]|\.(?=\s|$)/g
  const parts = []
  let cursor = 0
  let m
  while ((m = split.exec(tail))) {
    parts.push(tail.slice(cursor, m.index + m[0].length))
    cursor = m.index + m[0].length
  }
  if (cursor < tail.length) parts.push(tail.slice(cursor))
  const bodyOf = (seg) => seg.replace(/[。！？!?；;\n]|\s+$/g, '').trim()
  const drumMode = state.hit?.drum === true
  const drumFollow = drumMode ? drumFollowSet(full, cfg) : undefined
  // 打拍子是间隔出现的，凑不出连续三句；drum 命中时单句即删。
  const needFrag = drumMode ? 1 : 3
  const isFrag = (seg) => {
    const body = bodyOf(seg)
    if (body === '') return false
    if (drumFollow?.has(body)) return true
    // 单字吸子没有标点，整段就是一句（「好好好好…」），按句长判会漏。
    // 这条单独拎出来当「硬碎片」：一句就把整段吞了，不需要凑够三句。
    if (detectShortCycle(body, cfg) !== undefined) return true
    return isFragmentSentence(body, cfg.fragmentMaxChars)
  }
  let kept = ''
  let run = ''
  let runLen = 0
  for (const seg of parts) {
    if (isFrag(seg)) {
      const body = bodyOf(seg)
      // 整段都是吸子（无句读的单字/单 token 长串）就地吞掉，不等三句。
      if (body.length > cfg.fragmentMaxChars && detectShortCycle(body, cfg) !== undefined) {
        state.dropped += seg.length
        continue
      }
      run += seg
      runLen += 1
      continue
    }
    if (runLen >= needFrag) state.dropped += run.length
    else kept += run
    run = ''
    runLen = 0
    kept += seg
  }
  if (runLen >= needFrag) state.dropped += run.length
  else kept += run
  state.emitted = head + kept
  return state.emitted
}

/**
 * 冲刷滞后缓冲；返回需要补发的文本。
 * 若流结束时还卡在宽限期里（没有出现任何真内容），就在这里把判定落实：
 * 保留命中点之前的部分，其余丢弃。
 */
function flush(state, cfg) {
  if (state.pendingHit) return settlePending(state, cfg)
  // 块尾补一次判定：checkEveryChars 是按字数跳着看的，最后一段（尤其尾部
  // 刚好攒了一串空转句）可能还没被任何一次检查覆盖到，块一结束就漏了。
  if (state.buf && !state.muted) {
    const hit = analyze(state.all, cfg)
    if (hit?.mute) {
      state.pendingHit = {
        hit,
        tail: graceLimit(state, cfg),
        keepTail: hit.keepChars == null ? undefined : state.all.length - hit.keepChars,
      }
      return settlePending(state, cfg)
    }
    // 块尾也要认 filter 类命中：feed 的检查是按 checkEveryChars 跳着来的，
    // 最后一段可能还没被任何一次检查覆盖。少了这一支，整块短内容
    // （实测 98 字、6 句全是空话）会原样放行。
    if (hit?.filter) {
      state.filtering = true
      if (!state.hit) state.hit = hit
    }
  }
  if (!state.buf) return undefined
  if (state.filtering) {
    return applyFilter(state, cfg, true)
  }
  const out = state.buf
  state.buf = ''
  state.emitted += out
  return out
}

/**
 * 包装下游 chunk 流。
 * @param source 下游 `next()` 返回的异步可迭代对象
 * @param cfg 校验后的配置
 * @param report 一次流结束后的汇总回调（被截断/被提醒的统计）
 * @param opts `{ onHit?, budget? }`：onHit 每次命中回调一次（面板统计用），
 *             budget 是本轮剩余可丢弃字数（`{left:number}`，被就地扣减）
 */
async function* guardStream(source, cfg, report, opts = {}) {
  const states = new Map()
  const stats = { dropped: 0, kinds: new Set(), reminders: 0 }
  let aborted = 0

  const emitHit = (state, action, dropped = 0) => {
    if (typeof opts.onHit !== 'function') return
    const kind = state.hit?.kind ?? 'unknown'
    opts.onHit({
      kind,
      action,
      dropped,
      blockType: state.blockType,
      sample: (state.sample ?? '') || state.all.slice(-160),
    })
  }

  const stateFor = (index) => {
    let state = states.get(index)
    if (!state) {
      state = createBlockState()
      state.budget = opts.budget
      states.set(index, state)
    }
    return state
  }

  const settle = (state) => {
    if (!state) return
    // 只累加增量：state.dropped 是块内累计值，而 settle 在 block-end / flush /
    // 流结束会调多次。早先这里写的是 `stats.dropped += state.dropped`，
    // 同一块被结算几次就把总量加几遍，于是面板上出现过「一次拦截滤除 38180 字」
    // 的离谱数字（真实单次只有几字到几十字，每轮上限 maxDropPerTurn=1200）。
    const delta = state.dropped - (state.reportedDropped ?? 0)
    if (delta > 0) {
      stats.dropped += delta
      emitHit(state, 'drop', delta)
    }
    state.reportedDropped = state.dropped
    if (state.hit) stats.kinds.add(state.hit.kind)
    if (state.suppressed > (state.reportedSuppressed ?? 0)) {
      state.reportedSuppressed = state.suppressed
      emitHit(state, 'suppressed', 0)
    }
  }

  try {
    for await (const chunk of source) {
      if (chunk.type === 'block-start') {
        if (chunk.blockType === 'reasoning' || chunk.blockType === 'text') {
          const previous = states.get(chunk.index)
          if (previous) {
            settle(previous)
            states.delete(chunk.index)
          }
          const fresh = createBlockState()
          fresh.blockType = chunk.blockType
          states.set(chunk.index, fresh)
        }
        yield chunk
        continue
      }

      if (chunk.type === 'reasoning-delta' || chunk.type === 'text-delta') {
        const guarded = chunk.type === 'reasoning-delta' ? cfg.guardReasoning : cfg.guardText
        if (!guarded) {
          yield chunk
          continue
        }
        const state = stateFor(chunk.index)
        // 观察模式：照常检测、照常计数，但一个字节都不改。
        if (cfg.dryRun) {
          shadowFeed(state, chunk.text, cfg)
          if (state.hit && !state.hitReported) {
            state.hitReported = true
            emitHit(state, 'dry-run', 0)
          }
          yield chunk
          continue
        }
        const out = feed(state, chunk.text, cfg)
        if (out) yield { ...chunk, text: out }
        if (state.muted && cfg.abortOnHit) {
          // 硬中断：把当前块按已放行文本关闭，然后不再向下游要任何 chunk。
          // for-await 提前 return 会触发 adapter 的 finally → consumer.abort()，
          // 底层请求立即断开，后续 token 不再生成、不再计费。
          purgeEmittedTail(state, cfg)
          yield {
            type: 'block-end',
            index: chunk.index,
            block: { type: state.blockType === 'text' ? 'text' : 'reasoning', text: state.emitted },
          }
          settle(state)
          states.delete(chunk.index)
          for (const [otherIndex, other] of [...states]) {
            if (other.blockType !== 'text' && other.blockType !== 'reasoning') continue
            const tail = flush(other, cfg)
            if (tail) {
              yield {
                type: other.blockType === 'text' ? 'text-delta' : 'reasoning-delta',
                index: otherIndex,
                text: tail,
              }
            }
            yield {
              type: 'block-end',
              index: otherIndex,
              block: { type: other.blockType, text: other.emitted },
            }
            settle(other)
            states.delete(otherIndex)
          }
          aborted += 1
          return
        }
        continue
      }

      if (chunk.type === 'block-end') {
        const state = states.get(chunk.index)
        const block = chunk.block
        const isTextual = block && (block.type === 'reasoning' || block.type === 'text')
        const guarded = block?.type === 'reasoning' ? cfg.guardReasoning : cfg.guardText
        if (state && isTextual && guarded) {
          const tail = flush(state, cfg)
          if (tail) {
            yield {
              type: block.type === 'reasoning' ? 'reasoning-delta' : 'text-delta',
              index: chunk.index,
              text: tail,
            }
          }
          // 过滤模式同样要改写：block-end 携带的 block 才是下游采信的权威文本
          // （dsh-llm/src/assembler.ts:82-88「First close wins」），留着原样就把碎片全带回去了。
          if (state.muted || state.filtering) {
            // 命中前已经放行的开头几十字要回扫清掉，否则退化开头会写进历史、
            // 下一轮原样喂回模型，自我强化。
            purgeEmittedTail(state, cfg)
            yield { ...chunk, block: { ...block, text: state.emitted } }
            settle(state)
            states.delete(chunk.index)
            continue
          }
        }
        if (state) {
          settle(state)
          states.delete(chunk.index)
        }
        yield chunk
        continue
      }

      yield chunk
    }
  } finally {
    for (const state of states.values()) settle(state)
    stats.aborted = aborted
    report(stats)
  }
}

// ------------------------------------------------------------- reminder text

const KIND_LABEL = {
  fragment: '碎片填充',
  'fragment-drip': '碎片间隔填充',
  cycle: '周期重复',
  stall: '无新增信息空转',
  sentence: '同义反复',
  filler: '空话填充',
}

function reminderText(stats) {
  const kinds = [...stats.kinds].map(kind => KIND_LABEL[kind] ?? kind).join('、')
  // 掐断和过滤是两种不同的事，措辞必须跟实际行为一致，否则模型会以为整段都没了。
  const action = stats.aborted
    ? `生成已被当场掐断${stats.dropped > 0 ? `（丢弃 ${stats.dropped} 字）` : ''}`
    : `其中 ${stats.dropped} 字空转句已被就地滤除，真内容原样保留`
  return [
    `[thinking-guard] 上一轮思考出现退化重复${kinds ? `（${kinds}）` : ''}，${action}。`,
    '那一段属于 degenerate repetition（退化重复）：把「做 / 好 / do / do it / ok」这类空动作词重复到填满空位，没有产生任何新事实。',
    '本步不要再复述计划：直接指名一个具体对象（文件、命令、数字、报错、上一次工具结果），然后立刻调用工具；',
    '如果手上确实没有新对象，就只写「等待 <在等什么>，暂无新信息」并停下，不要写第二句。',
  ].join('\n\n')
}

/**
 * 静默守卫的提醒正文。主人 2026-11-30 第 N 次说「运行很久才回复一句话」——
 * AGENTS.md 里的「边做边说」只是提示词，长任务里会被稀释，所以这里硬性插一条。
 */
export function silentText(steps, ignored = 0, misplaced = false) {
  const first = ignored > 0
    ? `[thinking-guard] 你已经连续 ${steps} 步没说话，而且前面 ${ignored} 次提醒你都直接忽略、继续调工具了。`
    : `[thinking-guard] 你已经连续 ${steps} 步只调工具、没对主人说一句话了。`
  // 主人 2026-12-01 抓到的问题：被提醒之后把这句话写进了 reasoning 块。
  // 会话界面默认不渲染思考，写在那里等于没说，而且 silentStepsOf 只认 text，
  // 于是插件下一步继续提醒，越提醒越像在自言自语。这里把位置说死。
  const where = misplaced
    ? '你上一次把这句话写进了「思考」块——**主人看不到思考内容**，等于没说话。这一次必须写在回复正文里。'
    : '写在**回复正文**里，不要写进思考 / reasoning 块：有的界面不显示思考，写进去等于没说。'
  return [
    first,
    '这是一条硬性要求，不是建议：下一步只对主人说一句话，不许调任何工具。',
    where,
    '内容：正在做什么、到哪一步、还要多久。一句话就够，工具留到说完之后再调。',
    '主人看不到你的工具在跑，只知道一直没回音——对他来说和卡死没区别。',
  ].join('\n\n')
}

export function silentMessage(steps, makeId, ignored = 0, misplaced = false) {
  return {
    role: 'user',
    id: makeId(),
    content: [{ type: 'text', text: silentText(steps, ignored, misplaced) }],
    source: { kind: 'thinking-guard', form: 'notice', summary: `静默 ${steps} 步，已提醒说话` },
  }
}

/**
 * 上一步是不是「把该说的话写进了思考块」。
 *
 * 判据：最近一条 assistant/message 没有任何 text 段，但 reasoning 段里出现
 * 「主人」这种第二人称称呼——那正是在思考里对着主人讲话。
 * 只用于把提醒措辞升级（说清「写错地方了」），不作为计数依据。
 * @param events 会话事件（按 seq 升序）
 * @returns 命中时 true
 */
export function wroteNudgeInThinking(events) {
  if (!Array.isArray(events)) return false
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e?.type !== 'assistant/message') continue
    const content = e?.data?.message?.content
    if (!Array.isArray(content)) return false
    const hasText = content.some((part) => part && part.type === 'text' && String(part.text ?? '').trim().length > 0)
    if (hasText) return false
    const thinking = content
      .filter((part) => part && part.type === 'reasoning')
      .map((part) => String(part.text ?? ''))
      .join('')
    return /主人/.test(thinking)
  }
  return false
}

/**
 * 从会话事件里数「最后一句人话之后，连着走了几个工具步」。
 * 判据：assistant/message 的 content 里有 type='text' 且去掉空白 ≥ minText 字 = 说过话。
 * 只有 tool-call 没有 text 的 assistant/message 不算说话（每步都有一条，不能当信号）。
 * @param events 会话事件（按 seq 升序）
 * @param minText 一句人话最少几个字才算数
 * @returns 连续工具步数
 */
export function silentStepsOf(events, minText = 8) {
  if (!Array.isArray(events)) return 0
  let steps = 0
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    const t = String(e?.type ?? '')
    if (t === 'user/message') break
    if (t === 'assistant/message') {
      const content = e?.data?.message?.content
      const said = Array.isArray(content) && content.some((part) =>
        part && part.type === 'text' && String(part.text ?? '').trim().length >= minText)
      if (said) break
      continue
    }
    if (t === 'tool/result') { steps += 1; continue }
  }
  return steps
}

function reminderMessage(stats, makeId) {
  return {
    role: 'user',
    id: makeId(),
    content: [{ type: 'text', text: reminderText(stats) }],
    source: {
      // 默认渲染：宿主把非 user 的 user/message 归成 context 折叠条（form:'notice'
      // 时是一行灰条摘要）。主人明确要「不要卡片、还原默认」，所以这里保持
      // 插件最早期的形态：kind 自定义 + form:'notice'，不挂任何客户端插槽。
      kind: 'thinking-guard',
      form: 'notice',
      summary: stats.aborted
        ? `退化重复已截断 ${stats.dropped} 字`
        : `退化重复已滤除 ${stats.dropped} 字`,
    },
  }
}

// -------------------------------------------------------------------- apply

/**
 * 安装守卫。
 * @param ctx 插件上下文；所有监听随它卸载
 * @param config 行配置，见 {@link DEFAULTS}
 */
export function apply(ctx, config = {}) {
  const base = normalizeConfig(config)
  if (!base.enabled) return

  /** 面板热改后的有效配置：override 立刻生效，不必重载插件。 */
  const effective = () => {
    const merged = { ...base }
    for (const [key, value] of Object.entries(runtime.override)) {
      if (key in DEFAULTS && typeof value === typeof DEFAULTS[key]) merged[key] = value
    }
    return merged.checkEveryChars >= 1 ? merged : base
  }
  let cfg = effective()
  runtime.load()
  // 用户在面板里拨过的开关优先于 cordis 配置：重启后也照旧。
  runtime.loadUserConfig()
  cfg = effective()

  /**
   * 规则段的挂/摘：面板一改就即时生效，不用重启。
   * `ctx.systemPrompt.section()` 返回的正是 cordis effect disposer。
   */
  let rulesDispose = null
  const syncRulesSection = () => {
    const want = effective().injectRules === true
    if (want === (rulesDispose !== null)) return
    if (want) {
      if (typeof ctx.systemPrompt?.section !== 'function') return
      try {
        rulesDispose = ctx.systemPrompt.section({
          name: 'thinking-discipline',
          order: 450,
          text: RULES,
          interpolate: false,
        })
      } catch (err) {
        rulesDispose = null
        console.warn('[thinking-guard] 规则段挂载失败：', err?.message ?? err)
      }
    } else {
      try { rulesDispose() } catch { /* 已经摘掉了 */ }
      rulesDispose = null
    }
  }

  runtime.listeners.add(() => {
    cfg = effective()
    syncRulesSection()
  })
  syncRulesSection()

  /** sessionId → 本轮累计的退化证据（尚未告知模型）。 */
  const pending = new Map()
  /** sessionId → `{count, at}`：本轮已提醒次数与最后时间。 */
  const reminders = new Map()
  /** sessionId → `{count, at}`：本轮已插过几次「你该说话了」。 */
  const silentNudges = new Map()
  /** sessionId → `{left}`：本轮还能丢多少字。 */
  const budgets = new Map()
  /** sessionId → 到期时间戳：用户要求原样/重复输出时临时停手。 */
  const exempt = new Map()

  let counter = 0
  const makeId = () => `thinking-guard-${Date.now().toString(36)}-${(counter += 1).toString(36)}`
  const resetMs = Math.max(0, cfg.counterResetMinutes) * 60_000

  /** 计数过期即清：自动续跑场景里没有新用户消息，靠时间兜底。 */
  const freshCount = (map, key) => {
    const rec = map.get(key)
    if (!rec) return { count: 0, at: Date.now() }
    if (resetMs > 0 && Date.now() - rec.at > resetMs) {
      map.delete(key)
      return { count: 0, at: Date.now() }
    }
    return rec
  }
  const capMap = (map, limit = 200) => {
    if (map.size <= limit) return
    for (const key of [...map.keys()].slice(0, map.size - limit)) map.delete(key)
  }

  ctx.on('llm/stream', (options, next) => {
    const cur = cfg
    const source = next()
    if (!cur.guardReasoning && !cur.guardText) return source
    const sessionId = options?.sessionId ?? ''
    const until = exempt.get(sessionId)
    if (until && Date.now() < until) return source
    if (until) exempt.delete(sessionId)

    let budget
    if (Number.isFinite(cur.maxDropPerTurn) && cur.maxDropPerTurn > 0) {
      budget = budgets.get(sessionId) ?? { left: cur.maxDropPerTurn }
      budgets.set(sessionId, budget)
      capMap(budgets)
    }

    return guardStream(source, cur, (stats) => {
      if (!sessionId) return
      if (stats.dropped <= 0) return
      if (pending.size > 200 && !pending.has(sessionId)) pending.delete(pending.keys().next().value)
      const previous = pending.get(sessionId)
      pending.set(sessionId, {
        dropped: (previous?.dropped ?? 0) + stats.dropped,
        kinds: new Set([...(previous?.kinds ?? []), ...stats.kinds]),
      })
    }, {
      budget,
      onHit: (hit) => runtime.record({ ...hit, sessionId }),
    })
  })

  ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    const sessionId = agent?.session?.id ?? ''

    // 用户真正插话时重置额度：新一轮不继承上一轮的提醒次数。
    const fromUser = messages.filter(message => message.source?.kind === 'user')
    if (fromUser.length > 0) {
      for (const key of [...reminders.keys()]) reminders.delete(key)
      for (const key of [...silentNudges.keys()]) silentNudges.delete(key)
      const budget = budgets.get(sessionId)
      if (budget) budget.left = cfg.maxDropPerTurn
      // 豁免：用户明确要「逐字/原样/重复/占位符」时，这一轮不要动他的文本。
      if (cfg.exemptOnRequest && cfg.exemptWords) {
        const said = fromUser
          .map(message => (message.content ?? []).map(part => part?.text ?? '').join(' '))
          .join(' ')
        let re
        try { re = new RegExp(cfg.exemptWords, 'i') } catch { re = undefined }
        if (re && re.test(said)) {
          exempt.set(sessionId, Date.now() + 10 * 60_000)
          if (cfg.log !== false) console.log('[thinking-guard] 用户要求原样输出，本轮暂停拦截')
        }
      }
    }

    const decision = await next()
    if (decision.kind !== 'enter') return decision
    if (!sessionId) return decision
    let out = decision

    // ---- 退化历史索引：把已落盘的退化思考指纹写出去，宿主序列化层据此清空，
    //      断掉「上一轮的碎碎念喂回这一轮」这条自我强化回路。
    if (cfg.pruneHistory !== false) {
      try {
        indexDegenerateHistory(agent?.session, cfg)
      } catch (error) {
        if (cfg.log !== false) console.warn('[thinking-guard] 退化索引扫描失败', error?.message ?? error)
      }
    }

    // ---- 静默守卫：连着几步只调工具、没跟主人说一句人话，就插一条提醒。
    if (cfg.silentSteps > 0) {
      const events = typeof agent?.session?.ownEvents === 'function' ? agent.session.ownEvents() : []
      const steps = silentStepsOf(events)
      // 记「上次是在第几步提醒的」：不记的话下一步 steps 还是 ≥ 阈值，
      // 会连着重提醒（刚催完一句又催一句，反而刷屏）。
      const rec = freshCount(silentNudges, sessionId)
      const due = steps >= cfg.silentSteps && steps >= rec.at + cfg.silentSteps
      if (due && rec.count < cfg.maxSilentReminders) {
        silentNudges.set(sessionId, { count: rec.count + 1, at: steps })
        capMap(silentNudges)
        if (cfg.log !== false) console.log(`[thinking-guard] 静默 ${steps} 步，插入说话提醒（本轮第 ${rec.count + 1} 次）`)
        const misplaced = wroteNudgeInThinking(events)
        out = { ...out, messages: [...out.messages, silentMessage(steps, makeId, rec.count, misplaced)] }
      }
    }

    // ---- 退化重复提醒：上一轮思考被滤过字才提醒，且一轮最多几次。
    const record = pending.get(sessionId)
    if (record) {
      pending.delete(sessionId)
      const rec = freshCount(reminders, sessionId)
      if (cfg.remindNextStep && record.dropped >= cfg.minDroppedToRemind && rec.count < cfg.maxRemindersPerTurn) {
        reminders.set(sessionId, { count: rec.count + 1, at: Date.now() })
        capMap(reminders)
        out = { ...out, messages: [...out.messages, reminderMessage(record, makeId)] }
      }
    }
    return out
  })

  // ---- 面板 API：只读统计 + 运行时开关（落盘）+ 清零 + 延迟重启。
  registerApi(ctx, {
    getConfig: () => ({ ...cfg }),
    listOverride: () => ({ ...runtime.override }),
    setOverride: (patch) => { runtime.setOverride(patch); cfg = effective(); return { ...cfg } },
    resetStats: () => runtime.reset(),
    snapshot: () => runtime.snapshot(),
    restartState: () => runtime.restartState(),
    scheduleRestart: (options) => runtime.scheduleRestart(options),
    cancelRestart: () => runtime.cancelRestart(),
  })
}

/** 仅供本地测试使用的内部导出，生产路径不读它。 */
export const testing = {
  analyze,
  signatureOf,
  stripQuoted,
  shouldIndex,
  indexDegenerateHistory,
  backfillIdle,
  resetPruneState,
  detectCycle,
  detectShortCycle,
  detectSentenceLoop,
  detectFragmentFlood,
  isFragmentSentence,
  isEnFragment,
  contentWords,
  detectStall,
  detectStructural,
  detectFragmentBurst,
  detectFiller,
  guardStream,
  normalizeConfig,
  reminderText,
  reminderMessage,
  DEFAULTS,
}
