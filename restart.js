/**
 * 重启 dsh：排一个 systemd transient timer，到点执行
 * `systemctl restart dsh.service`，窗口内可以撤销。
 *
 * 和 dsh-auto-resume 同一个姿势（`sudo -n systemd-run --on-active=N`），
 * 好处是：面板那边就算关掉了浏览器，timer 也已经挂在 systemd 里，
 * 到点照样重启；反悔就在窗口内 stop 掉那个 timer。
 *
 * 本模块只拼参数、跑子进程，不 import 任何 @deepseek-ai/* 包。
 */

import { spawn } from 'node:child_process'

export const SERVICE = 'dsh.service'
export const UNIT_PREFIX = 'thinking-guard-restart'
/** 默认留给主人反悔的秒数。 */
export const DEFAULT_DELAY_SECONDS = 15
export const MAX_DELAY_SECONDS = 300

/**
 * 把外部传进来的延迟夹到合法区间；非法值回落到默认。
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number} 1..MAX 的整数秒
 */
export function clampDelay(value, fallback = DEFAULT_DELAY_SECONDS) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(MAX_DELAY_SECONDS, Math.max(1, Math.round(n)))
}

/** 生成一次性 unit 名；带上时间戳，方便撤销时对上号。 */
export function makeUnit(now = Date.now()) {
  return `${UNIT_PREFIX}-${Math.floor(now).toString(36)}`
}

/** 排重启用的 sudo 参数（不含 `sudo` 本身）。 */
export function restartArgs({ delaySeconds, unit }) {
  return [
    '-n', 'systemd-run',
    `--on-active=${clampDelay(delaySeconds)}`,
    `--unit=${unit}`,
    '--collect',
    '/bin/systemctl', 'restart', SERVICE,
  ]
}

/** 撤销时 stop 掉那个一次性 timer；service 要到点才创建，stop 它会报未加载。 */
export function cancelArgs({ unit }) {
  return ['-n', 'systemctl', 'stop', `${unit}.timer`]
}

function run(args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn('sudo', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ ok: false, error: String(error?.message ?? error) })
      return
    }
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => { stdout += chunk })
    child.stderr?.on('data', (chunk) => { stderr += chunk })
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* 已经退了 */ }
    }, timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ ok: false, error: String(error?.message ?? error) })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ ok: code === 0, code, stdout: stdout.trim(), stderr: stderr.trim() })
    })
  })
}

/**
 * 排一次延迟重启。
 * @param {{delaySeconds?: number, unit?: string}} options
 * @returns {Promise<{ok: boolean, unit?: string, at?: number, delaySeconds?: number, error?: string, stderr?: string}>}
 */
export async function scheduleRestart({ delaySeconds, unit } = {}) {
  const seconds = clampDelay(delaySeconds)
  const name = unit || makeUnit()
  const out = await run(restartArgs({ delaySeconds: seconds, unit: name }))
  if (!out.ok) return { ok: false, unit: name, error: out.error ?? out.stderr ?? `exit ${out.code}` }
  return { ok: true, unit: name, at: Date.now() + seconds * 1000, delaySeconds: seconds }
}

/**
 * 撤销一次已排的重启；unit 不存在时 systemctl 会报错，这里当成已撤销。
 * @param {{unit: string}} options
 */
export async function cancelScheduledRestart({ unit } = {}) {
  if (!unit) return { ok: true, cancelled: false }
  const out = await run(cancelArgs({ unit }))
  // 「Unit ... not loaded」只是说明已经停了/从没起过，不算失败。
  const gone = !out.ok && /not loaded|not found/i.test(out.stderr ?? out.error ?? '')
  return { ok: true, cancelled: out.ok || gone, error: out.ok || gone ? undefined : (out.stderr || out.error) }
}
