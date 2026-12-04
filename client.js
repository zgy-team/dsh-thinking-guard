/**
 * thinking-guard 面板（浏览器半）。
 *
 * 挂在 `conversation.view`：和「重启续航」一样是会话上方的一个 tab，
 * 不是聊天流里的卡片。读的是 Host 侧 /plugins/thinking-guard/{stats,config}，
 * 写的是 /plugins/thinking-guard/{config,reset}。
 */
window.__ModuleLoader__.load({
  id: '@local/thinking-guard',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'thinking-guard'
    const API = '/api/thinking-guard'
    const POLL_MS = 5000
    /** 拨完开关后留给主人反悔的重启窗口（秒）。 */
    const RESTART_DELAY_SECONDS = 20

    const zh = {
      'view.label': '思考守卫',
      'head.title': '思考守卫',
      'head.mode.on': '拦截中',
      'head.mode.dry': '观察中',
      'head.mode.off': '已关闭',
      'stat.title': '概览',
      'stat.total': '命中次数',
      'stat.dropped': '已丢弃字数',
      'stat.suppressed': '熔断放行',
      'stat.dry': '观察命中',
      'stat.since': '统计自',
      'kind.title': '按类型',
      'kind.cycle': '周期重复',
      'kind.sentence-loop': '句子循环',
      'kind.fragment-drip': '碎片间隔填充',
      'kind.fragment-burst': '碎片连发',
      'kind.stall': '空转',
      'kind.filler': '空话',
      'switch.title': '开关',
      'switch.dryRun': '只观察不拦截',
      'switch.dryRun.hint': '照常检测计数，一个字都不改。想先看它会误杀多少，就打开这个。',
      'switch.abortOnHit': '命中即中断生成',
      'switch.abortOnHit.hint': '命中后立刻断流，省 token；代价是这个 step 不会再有工具调用。',
      'switch.guardText': '也守正文',
      'switch.guardText.hint': '默认只守思考；打开后正文里的重复也会被截。',
      'switch.guardReasoning': '守思考',
      'switch.guardReasoning.hint': '关掉就完全不看思考流了。',
      'switch.injectRules': '注入规则段',
      'switch.injectRules.hint': '每轮往系统提示里加 5 条思考纪律（约 550 字）。拨一下就生效，同时落盘，重启后照旧；拨完会自动排一次重启，窗口内可以撤销。',
      'restart.title': '重启',
      'restart.pending': '已排重启：{n} 秒后 dsh 会重载（会话会断一下，自动回来）。',
      'restart.cancel': '撤销重启',
      'restart.cancelled': '已撤销，配置仍然即时生效，不用重启。',
      'restart.failed': '排重启失败：{err}',
      'restart.idle': '开关改动即时生效；只有换插件版本这类改动才需要重启 dsh。',
      'recent.title': '最近命中',
      'recent.empty': '还没有命中记录。',
      'recent.action.drop': '丢弃',
      'recent.action.suppressed': '熔断放行',
      'recent.action.dry-run': '观察',
      'action.refresh': '刷新',
      'action.reset': '清零',
      'action.reset.confirm': '再点一次确认清零',
      'loading': '读取中…',
      'failed': '读取失败，稍后自动重试。',
      'baseline': '这一块只是面板，守卫本体在 Host 侧，关掉插件就整体失效。',
      'empty.sample': '（无样本）',
    }

    const en = {
      'view.label': 'Thinking Guard',
      'head.title': 'Thinking Guard',
      'head.mode.on': 'Filtering',
      'head.mode.dry': 'Observing',
      'head.mode.off': 'Off',
      'stat.title': 'Overview',
      'stat.total': 'Hits',
      'stat.dropped': 'Chars dropped',
      'stat.suppressed': 'Breaker passes',
      'stat.dry': 'Dry hits',
      'stat.since': 'Since',
      'kind.title': 'By kind',
      'kind.cycle': 'Cycle',
      'kind.sentence-loop': 'Sentence loop',
      'kind.fragment-drip': 'Fragment drip',
      'kind.fragment-burst': 'Fragment burst',
      'kind.stall': 'Stall',
      'kind.filler': 'Filler',
      'switch.title': 'Switches',
      'switch.dryRun': 'Observe only',
      'switch.dryRun.hint': 'Detect and count, never rewrite. Use it to measure false positives first.',
      'switch.abortOnHit': 'Abort on hit',
      'switch.abortOnHit.hint': 'Stop generation on hit to save tokens; the step then has no tool call.',
      'switch.guardText': 'Guard answer text',
      'switch.guardText.hint': 'Reasoning only by default; enable to trim repetition in answers too.',
      'switch.guardReasoning': 'Guard reasoning',
      'switch.guardReasoning.hint': 'Turn off to stop watching the reasoning stream.',
      'switch.injectRules': 'Inject rules section',
      'switch.injectRules.hint': 'Adds five thinking rules (~550 chars) to the system prompt every turn. Applies immediately and is saved to disk; a restart is scheduled right after, cancellable.',
      'restart.title': 'Restart',
      'restart.pending': 'Restart scheduled: dsh reloads in {n}s (sessions drop briefly, then resume).',
      'restart.cancel': 'Cancel restart',
      'restart.cancelled': 'Cancelled — the setting is already live, no restart needed.',
      'restart.failed': 'Could not schedule restart: {err}',
      'restart.idle': 'Switch changes apply live; only code/version changes need a dsh restart.',
      'recent.title': 'Recent hits',
      'recent.empty': 'No hits yet.',
      'recent.action.drop': 'dropped',
      'recent.action.suppressed': 'passed',
      'recent.action.dry-run': 'observed',
      'action.refresh': 'Refresh',
      'action.reset': 'Reset',
      'action.reset.confirm': 'Click again to reset',
      'loading': 'Loading…',
      'failed': 'Load failed, retrying.',
      'baseline': 'This panel is only a view; the guard itself lives on the Host side.',
      'empty.sample': '(no sample)',
    }

    const styles = {
      root: {
        height: '100%',
        overflowY: 'auto',
        boxSizing: 'border-box',
        padding: '20px 24px 40px',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 'var(--dsh-content-font-size, 14px)',
      },
      inner: { maxWidth: 880, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 20 },
      headRow: { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' },
      title: { margin: 0, fontSize: 18, fontWeight: 600 },
      pill: (tone) => ({
        borderRadius: 999,
        padding: '2px 10px',
        fontSize: 12,
        color: tone === 'on'
          ? 'var(--dsw-alias-state-success-primary, #7ee2a8)'
          : tone === 'dry'
            ? 'var(--dsw-alias-state-warning-primary, #f0c46a)'
            : 'var(--dsw-alias-label-tertiary, #9aa0a6)',
        border: '1px solid ' + (tone === 'on'
          ? 'var(--dsw-alias-state-success-primary, #7ee2a8)'
          : tone === 'dry'
            ? 'var(--dsw-alias-state-warning-primary, #f0c46a)'
            : 'var(--dsw-alias-border-l2, rgba(255,255,255,.14))'),
      }),
      actions: { marginLeft: 'auto', display: 'flex', gap: 8 },
      button: {
        cursor: 'pointer',
        borderRadius: 8,
        padding: '4px 12px',
        fontSize: 12,
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.14))',
      },
      buttonArmed: {
        cursor: 'pointer',
        borderRadius: 8,
        padding: '4px 12px',
        fontSize: 12,
        color: 'var(--dsw-alias-state-warning-primary, #f0c46a)',
        background: 'transparent',
        border: '1px solid var(--dsw-alias-state-warning-primary, #f0c46a)',
      },
      banner: {
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        flexWrap: 'wrap',
        borderRadius: 10,
        padding: '10px 14px',
        fontSize: 12,
        color: 'var(--dsw-alias-state-warning-primary, #f0c46a)',
        border: '1px solid var(--dsw-alias-state-warning-primary, #f0c46a)',
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      bannerWarn: {
        borderRadius: 10,
        padding: '10px 14px',
        fontSize: 12,
        color: 'var(--dsw-alias-state-danger-primary, #ff8a8a)',
        border: '1px solid var(--dsw-alias-state-danger-primary, #ff8a8a)',
      },
      section: { display: 'flex', flexDirection: 'column' },
      sectionTitle: {
        margin: '0 0 8px',
        fontSize: 12,
        fontWeight: 600,
        letterSpacing: '0.04em',
        textTransform: 'uppercase',
        color: 'var(--dsw-alias-label-tertiary, #9aa0a6)',
      },
      statGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12 },
      statCard: {
        border: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.14))',
        background: 'var(--dsw-alias-bg-layer-1)',
        borderRadius: 12,
        padding: '12px 16px',
      },
      statNum: { fontSize: 22, fontWeight: 600, lineHeight: 1.2, fontVariantNumeric: 'tabular-nums' },
      statLabel: { marginTop: 2, fontSize: 12, color: 'var(--dsw-alias-label-tertiary, #9aa0a6)' },
      card: {
        border: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.14))',
        background: 'var(--dsw-alias-bg-layer-1)',
        borderRadius: 12,
        padding: '0 16px',
      },
      rowItem: {
        display: 'flex',
        alignItems: 'flex-start',
        gap: 12,
        padding: '10px 0',
        borderTop: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.10))',
      },
      rowFirst: { borderTop: 'none' },
      rowLabel: { fontSize: 13, color: 'var(--dsw-alias-label-primary)' },
      hint: { margin: 0, fontSize: 12, lineHeight: 1.6, color: 'var(--dsw-alias-label-tertiary, #9aa0a6)' },
      mono: {
        fontFamily: 'var(--dsh-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
        fontSize: 12,
        fontVariantNumeric: 'tabular-nums',
        color: 'var(--dsw-alias-label-tertiary, #9aa0a6)',
      },
      sample: { fontSize: 12, lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary, #c2c7cc)', overflowWrap: 'anywhere' },
      chipRow: { display: 'flex', flexWrap: 'wrap', gap: 8 },
      chip: {
        borderRadius: 999,
        padding: '2px 10px',
        fontSize: 12,
        border: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.14))',
        color: 'var(--dsw-alias-label-secondary, #c2c7cc)',
      },
      checkbox: { marginTop: 2, accentColor: 'var(--dsw-alias-state-success-primary, #7ee2a8)', cursor: 'pointer' },
      emptyCard: {
        border: '1px dashed var(--dsw-alias-border-l2, rgba(255,255,255,.14))',
        borderRadius: 12,
        padding: '20px 16px',
        textAlign: 'center',
        fontSize: 12,
        color: 'var(--dsw-alias-label-tertiary, #9aa0a6)',
      },
    }

    async function getJson(path) {
      const res = await fetch(path, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return res.json()
    }

    async function postJson(path, body) {
      const res = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(body ?? {}),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return res.json()
    }

    const fmtTime = (ts) => {
      if (!ts) return '—'
      const d = new Date(ts)
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
    }
    const fmtSince = (ts) => {
      if (!ts) return '—'
      const mins = Math.max(0, Math.round((Date.now() - ts) / 60000))
      return mins < 60 ? `${mins} 分钟前` : `${Math.round(mins / 60)} 小时前`
    }

    function ThinkingGuardView({ t }) {
      const [stats, setStats] = React.useState(undefined)
      const [cfg, setCfg] = React.useState(undefined)
      const [override, setOverride] = React.useState({})
      const [error, setError] = React.useState(undefined)
      const [busy, setBusy] = React.useState(false)
      const [armedReset, setArmedReset] = React.useState(false)
      const [restart, setRestart] = React.useState(null)
      const [restartError, setRestartError] = React.useState(undefined)
      const [, bump] = React.useReducer((n) => n + 1, 0)

      const load = React.useCallback(async () => {
        try {
          const state = await getJson(`${API}.state`)
          setStats(state.stats)
          setCfg(state.config)
          setOverride(state.override ?? {})
          setRestart(state.restart ?? null)
          setError(undefined)
        } catch (err) {
          setError(String(err?.message ?? err))
        }
      }, [])

      React.useEffect(() => {
        load()
        const timer = setInterval(load, POLL_MS)
        return () => clearInterval(timer)
      }, [load])

      // 重启倒计时：每秒重渲染一次，秒数才走得动。
      React.useEffect(() => {
        if (!restart) return undefined
        const timer = setInterval(bump, 1000)
        return () => clearInterval(timer)
      }, [restart])

      const patch = async (key, value) => {
        setBusy(true)
        try {
          const out = await postJson(`${API}.config`, { patch: { [key]: value } })
          setCfg(out.config)
          setOverride(out.override ?? {})
          setError(undefined)
          // 规则段这类要动 system prompt 的开关，主人要的是「拨完自动重启」：
          // 先把配置落盘、hot 生效，再排一次可撤销的重启。
          if (key === 'injectRules') await scheduleRestart()
        } catch (err) {
          setError(String(err?.message ?? err))
        } finally {
          setBusy(false)
        }
      }

      const scheduleRestart = async () => {
        try {
          const out = await postJson(`${API}.restart`, { action: 'schedule', delaySeconds: RESTART_DELAY_SECONDS })
          setRestart(out.restart ?? null)
          setRestartError(undefined)
        } catch (err) {
          setRestartError(String(err?.message ?? err))
        }
      }

      const cancelRestart = async () => {
        try {
          const out = await postJson(`${API}.restart`, { action: 'cancel' })
          setRestart(out.restart ?? null)
          setRestartError(undefined)
        } catch (err) {
          setRestartError(String(err?.message ?? err))
        }
      }

      const reset = async () => {
        if (!armedReset) {
          setArmedReset(true)
          setTimeout(() => setArmedReset(false), 4000)
          return
        }
        setBusy(true)
        try {
          await postJson(`${API}.reset`)
          setArmedReset(false)
          await load()
        } catch (err) {
          setError(String(err?.message ?? err))
        } finally {
          setBusy(false)
        }
      }

      if (!stats || !cfg) {
        return h('div', { style: styles.root },
          h('div', { style: styles.inner },
            h('div', { style: styles.hint }, error ? t('failed') : t('loading'))))
      }

      const tone = cfg.enabled === false ? 'off' : cfg.dryRun ? 'dry' : 'on'
      const kinds = Object.entries(stats.byKind ?? {}).sort((a, b) => b[1] - a[1])
      const recent = Array.isArray(stats.recent) ? stats.recent.slice(0, 12) : []
      const toggles = [
        ['dryRun', 'switch.dryRun', 'switch.dryRun.hint'],
        ['abortOnHit', 'switch.abortOnHit', 'switch.abortOnHit.hint'],
        ['guardReasoning', 'switch.guardReasoning', 'switch.guardReasoning.hint'],
        ['guardText', 'switch.guardText', 'switch.guardText.hint'],
        ['injectRules', 'switch.injectRules', 'switch.injectRules.hint'],
      ]

      const modeText = tone === 'on' ? t('head.mode.on') : tone === 'dry' ? t('head.mode.dry') : t('head.mode.off')

      const header = h('div', { style: styles.headRow },
        h('h2', { style: styles.title }, t('head.title')),
        h('span', { style: styles.pill(tone) }, modeText),
        h('div', { style: styles.actions },
          h('button', { type: 'button', style: styles.button, disabled: busy, onClick: load }, t('action.refresh')),
          h('button', {
            type: 'button',
            style: armedReset ? styles.buttonArmed : styles.button,
            disabled: busy,
            onClick: reset,
          }, armedReset ? t('action.reset.confirm') : t('action.reset'))))

      const statCards = [
        [stats.total, t('stat.total')],
        [stats.dropped, t('stat.dropped')],
        [stats.suppressed, t('stat.suppressed')],
        [stats.dryHits, t('stat.dry')],
      ].map(([value, label]) => h('div', { key: label, style: styles.statCard },
        h('div', { style: styles.statNum }, String(value ?? 0)),
        h('div', { style: styles.statLabel }, label)))

      const overviewSection = h('section', { style: styles.section },
        h('h3', { style: styles.sectionTitle }, t('stat.title')),
        h('div', { style: styles.statGrid }, statCards),
        h('div', { style: { ...styles.hint, marginTop: 8 } }, `${t('stat.since')} ${fmtSince(stats.since)}`))

      const kindChips = kinds.map(([kind, count]) => {
        const label = t(`kind.${kind}`)
        return h('span', { key: kind, style: styles.chip },
          `${label === `kind.${kind}` ? kind : label} · ${count}`)
      })

      const kindSection = kinds.length > 0
        ? h('section', { style: styles.section },
            h('h3', { style: styles.sectionTitle }, t('kind.title')),
            h('div', { style: styles.chipRow }, kindChips))
        : null

      const toggleRows = toggles.map(([key, label, hint], i) => h('div', {
        key,
        style: i === 0 ? { ...styles.rowItem, ...styles.rowFirst } : styles.rowItem,
      },
        h('input', {
          type: 'checkbox',
          checked: cfg[key] === true,
          disabled: busy,
          onChange: (event) => patch(key, event.target.checked),
          style: styles.checkbox,
        }),
        h('div', null,
          h('div', { style: styles.rowLabel }, t(label)),
          h('div', { style: styles.hint }, t(hint)))))

      const toggleSection = h('section', { style: styles.section },
        h('h3', { style: styles.sectionTitle }, t('switch.title')),
        h('div', { style: styles.card }, toggleRows))

      const recentRows = recent.map((entry, i) => {
        const action = entry.action ?? 'drop'
        const actionLabel = t(`recent.action.${action}`)
        return h('div', {
          key: `${entry.at}-${i}`,
          style: i === 0 ? { ...styles.rowItem, ...styles.rowFirst } : styles.rowItem,
        },
          h('div', { style: { ...styles.mono, minWidth: 60 } }, fmtTime(entry.at)),
          h('div', { style: { minWidth: 64, fontSize: 12, color: 'var(--dsw-alias-label-secondary, #c2c7cc)' } },
            actionLabel === `recent.action.${action}` ? action : actionLabel),
          h('div', { style: { ...styles.mono, minWidth: 48 } }, entry.dropped > 0 ? `-${entry.dropped}` : '0'),
          h('div', { style: { flex: 1, minWidth: 0 } },
            h('div', { style: styles.sample }, entry.sample || t('empty.sample'))))
      })

      const recentSection = h('section', { style: styles.section },
        h('h3', { style: styles.sectionTitle }, t('recent.title')),
        recent.length === 0
          ? h('div', { style: styles.emptyCard }, t('recent.empty'))
          : h('div', { style: styles.card }, recentRows))

      const restartLeft = restart ? Math.max(0, Math.ceil((restart.at - Date.now()) / 1000)) : 0
      const restartBanner = restart
        ? h('div', { style: styles.banner },
            h('span', { style: { flex: 1, minWidth: 220 } },
              t('restart.pending').replace('{n}', String(restartLeft))),
            h('button', { type: 'button', style: styles.button, onClick: cancelRestart }, t('restart.cancel')))
        : restartError
          ? h('div', { style: styles.bannerWarn }, t('restart.failed').replace('{err}', restartError))
          : null

      return h('div', { style: styles.root },
        h('div', { style: styles.inner },
          header,
          restartBanner,
          overviewSection,
          kindSection,
          toggleSection,
          recentSection,
          h('div', { style: styles.hint }, t('baseline')),
          error ? h('div', { style: styles.hint }, t('failed')) : null))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'thinking-guard: dictionaries')
        const t = ctx.locale.bind(NS)
        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view',
          id: 'thinking-guard',
          order: 24,
          locale: NS,
          label: () => t('view.label'),
        }, ThinkingGuardView))
      },
    }
  },
})
