/**
 * thinking-guard 面板接口（Host 半）。
 *
 *   GET  /api/thinking-guard.state   统计快照 + 当前配置 + 运行时覆盖 + 已排的重启
 *   POST /api/thinking-guard.config  { patch: {...} } 热改开关（同时落盘）
 *   POST /api/thinking-guard.reset   清零统计
 *   POST /api/thinking-guard.restart { action: 'schedule' | 'cancel', delaySeconds? }
 *
 * 走宿主的 `connection` 服务（与 auto-resume 同一条路子）：只有 Web profile
 * 才有它，其它 profile 下 ctx.inject 不触发，插件本体照常工作。
 */

const PREFIX = '/api/thinking-guard'

/**
 * @param ctx 插件上下文
 * @param hooks `{ getConfig, setOverride, listOverride, resetStats, snapshot }`
 * @returns disposer
 */
export function registerApi(ctx, hooks) {
  if (typeof ctx?.inject !== 'function') return () => {}

  ctx.inject(['connection'], (scoped) => {
    if (typeof scoped?.connection?.fetch?.register !== 'function') {
      console.warn('[thinking-guard] 面板接口未注册：connection.fetch 不可用')
      return
    }
    const register = (path, methods, handler) => scoped.effect(
      () => scoped.connection.fetch.register({ path, methods, requestBody: 'buffered', fetch: handler }),
      `thinking-guard: ${path}`,
    )

    register(`${PREFIX}.state`, ['GET'], async () => Response.json({
      stats: hooks.snapshot(),
      config: hooks.getConfig(),
      override: hooks.listOverride(),
      restart: hooks.restartState?.() ?? null,
    }, { headers: { 'cache-control': 'no-store' } }))

    register(`${PREFIX}.config`, ['POST'], async (request) => {
      let body
      try {
        body = await request.json()
      } catch {
        return Response.json({ ok: false, error: 'bad-json' }, { status: 400 })
      }
      const patch = body?.patch
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        return Response.json({ ok: false, error: '缺少 patch 对象' }, { status: 400 })
      }
      try {
        const config = hooks.setOverride(patch)
        return Response.json({ ok: true, config, override: hooks.listOverride() })
      } catch (error) {
        return Response.json({ ok: false, error: error?.message ?? String(error) }, { status: 400 })
      }
    })

    register(`${PREFIX}.reset`, ['POST'], async () => {
      try {
        return Response.json({ ok: true, stats: hooks.resetStats() })
      } catch (error) {
        return Response.json({ ok: false, error: error?.message ?? String(error) }, { status: 400 })
      }
    })

    register(`${PREFIX}.restart`, ['POST'], async (request) => {
      let body = {}
      try {
        body = await request.json()
      } catch {
        body = {}
      }
      const action = body?.action === 'cancel' ? 'cancel' : 'schedule'
      try {
        if (action === 'cancel') {
          const out = await hooks.cancelRestart()
          return Response.json({ ...out, restart: hooks.restartState?.() ?? null })
        }
        const out = await hooks.scheduleRestart({ delaySeconds: body?.delaySeconds })
        if (!out?.ok) {
          return Response.json({ ok: false, error: out?.error ?? '排重启失败', restart: null }, { status: 500 })
        }
        return Response.json({ ...out, restart: hooks.restartState?.() ?? null })
      } catch (error) {
        return Response.json({ ok: false, error: error?.message ?? String(error) }, { status: 500 })
      }
    })
  })

  return () => {}
}
