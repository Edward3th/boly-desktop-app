import { app } from 'electron'
import axios, { AxiosError, InternalAxiosRequestConfig } from 'axios'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { WindowManager } from './WindowManager'

// Sends what goes wrong on the player's computer to the API's event_log
// (POST /v1/events; docs/Plan de registro de errores.md in the API repo,
// stage 3): sign-outs and their reason, games closing, network failures,
// failed downloads and updates, crashes.
//
// Events wait in a queue saved on disk, because they happen precisely when
// the network fails: they go out in batches once it is back, even after the
// app was closed and opened again.

export type Severity = 'info' | 'warning' | 'error'

export interface AppEvent {
  // 'game' for what the game's SDK told the app (its heartbeat failures and
  // why it closed)
  source?: 'app' | 'game'
  category: string
  code: string
  severity?: Severity
  message?: string | null
  details?: Record<string, unknown> | null
  gameId?: number | null
  httpStatus?: number | null
  requestId?: string | null
}

interface QueuedEvent {
  source: 'app' | 'game'
  category: string
  code: string
  severity: Severity
  message: string | null
  details: Record<string, unknown> | null
  game_id: number | null
  http_status: number | null
  request_id: string | null
  app_version: string
  os: string
  occurred_at: string
  // The JWT the event happened under: the API takes the user from it, and
  // it still identifies a user who has just signed out.
  token: string | null
}

const SLUG = /^[a-z][a-z0-9_]{0,59}$/
const MAX_QUEUE = 500
const BATCH = 50
const FLUSH_EVERY_MS = 30 * 1000
const MAX_BACKOFF_MS = 5 * 60 * 1000
// A request that takes longer than this counts as slow in the network summary.
const SLOW_MS = 5000

// One minute of the app's requests to the API.
interface NetworkMinute {
  minute: number
  total: number
  ok: number
  timeout: number
  no_connection: number
  http_5xx: number
  http_429: number
  http_401: number
  http_other: number
  slow: number
  max_ms: number
  sum_ms: number
  paths: Record<string, number>
}

const emptyMinute = (minute: number): NetworkMinute => ({
  minute,
  total: 0,
  ok: 0,
  timeout: 0,
  no_connection: 0,
  http_5xx: 0,
  http_429: 0,
  http_401: 0,
  http_other: 0,
  slow: 0,
  max_ms: 0,
  sum_ms: 0,
  paths: {}
})

// The kind of failure, from an axios error.
export function failureKind(error: AxiosError): keyof NetworkMinute {
  if (error.response) {
    const s = error.response.status
    if (s >= 500) return 'http_5xx'
    if (s === 429) return 'http_429'
    if (s === 401) return 'http_401'
    return 'http_other'
  }
  if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT' || /timeout/i.test(error.message)) return 'timeout'
  return 'no_connection'
}

// Paths with ids replaced, so the summary groups them.
export function pathTemplate(url: string): string {
  try {
    const p = new URL(url).pathname
    return p.replace(/\/[0-9a-f]{16,}(?=\/|$)/gi, '/:token').replace(/\/\d+(?=\/|$)/g, '/:id')
  } catch {
    return '?'
  }
}

export class EventReporter {
  private static instance: EventReporter
  private queue: QueuedEvent[] = []
  private file = ''
  private timer: NodeJS.Timeout | null = null
  private flushing = false
  private backoffMs = 0
  private nextTryAt = 0
  private saveTimer: NodeJS.Timeout | null = null
  private minute: NetworkMinute = emptyMinute(0)
  private recent = new Map<string, number>()
  apiBaseUrl = ''

  static getInstance(): EventReporter {
    if (!EventReporter.instance) EventReporter.instance = new EventReporter()
    return EventReporter.instance
  }

  init(apiBaseUrl: string): void {
    this.apiBaseUrl = apiBaseUrl.replace(/\/+$/, '')
    this.file = path.join(app.getPath('userData'), 'pending-events.json')
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf-8'))
      if (Array.isArray(saved)) this.queue = saved.slice(-MAX_QUEUE)
    } catch {
      // No queue yet, or a damaged one: start empty.
    }
    this.watchRequests()
    this.timer = setInterval(() => {
      this.closeMinuteIfOver()
      void this.flush()
    }, FLUSH_EVERY_MS)
    this.timer.unref?.()
    app.on('before-quit', () => this.saveNow())
    if (this.queue.length) void this.flush()
  }

  // Queues an event. The token is read from the window when not given.
  async report(event: AppEvent, token?: string | null): Promise<void> {
    if (!SLUG.test(event.category) || !SLUG.test(event.code)) return
    // The same event within a minute is sent once (a crash loop, a window
    // error repeating on every frame).
    const key = `${event.category}|${event.code}|${event.gameId ?? ''}|${event.message ?? ''}`
    const now = Date.now()
    if ((this.recent.get(key) ?? 0) > now - 60_000) return
    this.recent.set(key, now)
    if (this.recent.size > 1000) this.recent.clear()

    this.queue.push({
      source: event.source ?? 'app',
      category: event.category,
      code: event.code,
      severity: event.severity ?? 'error',
      message: event.message ? String(event.message).slice(0, 1000) : null,
      details: event.details ?? null,
      game_id: event.gameId ?? null,
      http_status: event.httpStatus ?? null,
      request_id: event.requestId ?? null,
      app_version: app.getVersion(),
      os: `${os.platform()} ${os.release()}`,
      occurred_at: new Date().toISOString(),
      token: token !== undefined ? token : await this.currentToken()
    })
    if (this.queue.length > MAX_QUEUE) this.queue.splice(0, this.queue.length - MAX_QUEUE)
    this.saveSoon()
    if (event.severity !== 'info') setTimeout(() => void this.flush(), 2000).unref?.()
  }

  // Sends the queue in batches. Stops at the first failure and retries
  // later, waiting longer each time (up to 5 minutes).
  async flush(): Promise<void> {
    if (this.flushing || this.queue.length === 0 || !this.apiBaseUrl || Date.now() < this.nextTryAt) return
    this.flushing = true
    try {
      while (this.queue.length) {
        const batch = this.queue.slice(0, BATCH)
        try {
          await axios.post(`${this.apiBaseUrl}/v1/events`, { events: batch }, { timeout: 10_000 })
          this.queue.splice(0, batch.length)
          this.backoffMs = 0
        } catch (error) {
          const status = (error as AxiosError).response?.status
          if (status === 400) {
            // The API refused this batch as malformed: resending won't help.
            this.queue.splice(0, batch.length)
            continue
          }
          this.backoffMs = Math.min(MAX_BACKOFF_MS, this.backoffMs ? this.backoffMs * 2 : FLUSH_EVERY_MS)
          this.nextTryAt = Date.now() + this.backoffMs
          break
        }
      }
    } finally {
      this.flushing = false
      this.saveSoon()
    }
  }

  // Counts every main-process request to the API (the window's requests go
  // through the main process too), by minute. A minute with failures or slow
  // answers becomes one 'network' event.
  recordRequest(url: string, ms: number, error?: AxiosError): void {
    if (!this.apiBaseUrl || !url.startsWith(this.apiBaseUrl) || url.includes('/v1/events')) return
    this.closeMinuteIfOver()
    const m = this.minute
    m.total++
    m.sum_ms += ms
    m.max_ms = Math.max(m.max_ms, Math.round(ms))
    if (ms > SLOW_MS) m.slow++
    if (error) {
      const kind = failureKind(error) as 'timeout'
      m[kind]++
      const p = pathTemplate(url)
      m.paths[p] = (m.paths[p] ?? 0) + 1
    } else {
      m.ok++
    }
  }

  private closeMinuteIfOver(): void {
    const current = Math.floor(Date.now() / 60_000)
    if (this.minute.minute === current) return
    const m = this.minute
    this.minute = emptyMinute(current)
    const failures = m.total - m.ok
    if (m.total === 0 || (failures === 0 && m.slow === 0)) return
    void this.report({
      category: 'network',
      code: 'api_failures_minute',
      severity: failures > 0 ? 'warning' : 'info',
      message: `${failures} of ${m.total} API requests failed, ${m.slow} slow (max ${m.max_ms} ms)`,
      details: {
        minute: new Date(m.minute * 60_000).toISOString(),
        total: m.total,
        ok: m.ok,
        timeout: m.timeout,
        no_connection: m.no_connection,
        http_5xx: m.http_5xx,
        http_429: m.http_429,
        http_401: m.http_401,
        http_other: m.http_other,
        slow: m.slow,
        max_ms: m.max_ms,
        avg_ms: Math.round(m.sum_ms / m.total),
        failed_paths: m.paths
      }
    })
  }

  private watchRequests(): void {
    type Timed = InternalAxiosRequestConfig & { bolyStart?: number }
    axios.interceptors.request.use((config: Timed) => {
      config.bolyStart = Date.now()
      return config
    })
    axios.interceptors.response.use(
      (response) => {
        const config = response.config as Timed
        this.recordRequest(response.config.url ?? '', Date.now() - (config.bolyStart ?? Date.now()))
        return response
      },
      (error: AxiosError) => {
        const config = (error.config ?? {}) as Timed
        this.recordRequest(config.url ?? '', Date.now() - (config.bolyStart ?? Date.now()), error)
        return Promise.reject(error)
      }
    )
  }

  private async currentToken(): Promise<string | null> {
    try {
      const token = await Promise.race([
        WindowManager.getInstance().executeJavaScript('localStorage.getItem("token")'),
        new Promise((resolve) => setTimeout(() => resolve(null), 1000))
      ])
      return typeof token === 'string' && token ? token : null
    } catch {
      return null
    }
  }

  private saveSoon(): void {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      this.saveNow()
    }, 1000)
    this.saveTimer.unref?.()
  }

  private saveNow(): void {
    if (!this.file) return
    try {
      const tmp = `${this.file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(this.queue))
      fs.renameSync(tmp, this.file)
    } catch (error) {
      console.warn('Could not save the pending events:', (error as Error).message)
    }
  }
}
