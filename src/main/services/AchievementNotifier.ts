import { app } from 'electron'
import fs from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import axios from 'axios'
import { AchievementToastWindow, type AchievementToast } from './AchievementToastWindow'
import { EventReporter } from './EventReporter'

// Notices from a running game (boly-sdk spec/PROTOCOL.md §5.1 and §5.2).
//
// Before launching a game the app creates an empty folder and passes it as
// -boly_events_dir. The SDK drops a small JSON file there:
// - when the server confirms a new unlock: this service shows the
//   Steam-style notice over the game;
// - when a heartbeat fails, and right before the SDK closes the game with
//   its reason (SDK 0.4.1+): they go to the API's event_log, so a game that
//   closed in class can be traced.
// A folder instead of a local port: listening on a port trips the Windows
// Firewall prompt (see LocalGameServer.ts).

const API_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/
const END_REASONS = ['missing_key', 'rejected', 'unreachable'] as const
const SCAN_INTERVAL_MS = 1000
// A notice the SDK wrote but we can't parse is dropped, never retried forever
const MAX_EVENT_BYTES = 16 * 1024

type LocalizedText = Record<string, string> | null

interface AchievementInfo {
  api_name: string
  name: LocalizedText
  description: LocalizedText
  icon_url: string | null
  hidden: boolean
  target: number
}

// Why the SDK closed the game (spec §5.2)
export interface SessionEndNotice {
  reason: (typeof END_REASONS)[number]
  httpStatus: number | null
  error: string | null
  details: Record<string, unknown>
}

type RawNotice = Record<string, unknown>

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const text = (v: unknown, max = 200): string | null => (typeof v === 'string' && v ? v.slice(0, max) : null)

// The fields of a heartbeat_failed or session_ended notice
const sessionDetails = (notice: RawNotice): Record<string, unknown> => ({
  http_status: num(notice.http_status),
  error: text(notice.error),
  failures: num(notice.failures),
  ready: typeof notice.ready === 'boolean' ? notice.ready : null,
  seconds: num(notice.seconds),
  session_id: text(notice.session_id, 64),
  sdk: text(notice.sdk, 40)
})

interface Session {
  gameId: number
  key: string
  // The player's JWT, for the events this game's notices produce
  token: string | null
  dir: string
  watcher: fs.FSWatcher | null
  timer: ReturnType<typeof setInterval>
  achievements: Map<string, AchievementInfo>
  // one notice per achievement and session, even if the SDK repeats itself
  shown: Set<string>
  ended: SessionEndNotice | null
}

export class AchievementNotifier {
  private static instance: AchievementNotifier
  private session: Session | null = null
  private scanning = false

  public static getInstance(): AchievementNotifier {
    if (!AchievementNotifier.instance) {
      AchievementNotifier.instance = new AchievementNotifier()
    }
    return AchievementNotifier.instance
  }

  private get root(): string {
    return path.join(app.getPath('userData'), 'game-events')
  }

  // A fresh, empty folder for the next game session. One game runs at a
  // time, so leftovers from a crash or a previous session go first.
  public createSessionFolder(gameId: number): string {
    fs.rmSync(this.root, { recursive: true, force: true })
    const dir = path.join(this.root, `${gameId}-${randomUUID()}`)
    fs.mkdirSync(dir, { recursive: true })
    return dir
  }

  // Starts watching the folder of a game that was just launched. `key` is the
  // session key the game itself got: it authenticates the achievement list.
  public start(gameId: number, key: string, dir: string, token: string | null): void {
    this.stop()
    let watcher: fs.FSWatcher | null = null
    try {
      watcher = fs.watch(dir, () => void this.scan())
    } catch (error) {
      // The periodic scan below still catches every notice
      console.error('[AchievementNotifier] fs.watch failed:', error)
    }
    this.session = {
      gameId,
      key,
      token,
      dir,
      watcher,
      timer: setInterval(() => void this.scan(), SCAN_INTERVAL_MS),
      achievements: new Map(),
      shown: new Set(),
      ended: null
    }
    void this.loadAchievements()
    AchievementToastWindow.getInstance().prepare()
  }

  public stop(): void {
    const session = this.session
    if (!session) return
    this.session = null
    session.watcher?.close()
    clearInterval(session.timer)
    fs.rmSync(session.dir, { recursive: true, force: true })
  }

  // Why the SDK closed the game, if it said so (SDK 0.4.1+). Called when the
  // game exits, before stop(): the SDK writes this notice right before
  // quitting, so it may not have been scanned yet.
  public takeSessionEnd(): SessionEndNotice | null {
    const session = this.session
    if (!session) return null
    for (const notice of this.readNotices(session)) {
      if (notice.type === 'heartbeat_failed') this.reportHeartbeatFailure(session, notice)
      else if (notice.type === 'session_ended') this.keepSessionEnd(session, notice)
    }
    return session.ended
  }

  private async scan(): Promise<void> {
    const session = this.session
    if (!session || this.scanning) return
    this.scanning = true
    try {
      for (const notice of this.readNotices(session)) await this.handle(session, notice)
    } finally {
      this.scanning = false
    }
  }

  // Reads and deletes the notices the SDK has written so far
  private readNotices(session: Session): RawNotice[] {
    let files: string[]
    try {
      files = fs.readdirSync(session.dir).filter((f) => f.endsWith('.json'))
    } catch {
      return []
    }
    const notices: RawNotice[] = []
    for (const file of files.sort()) {
      const full = path.join(session.dir, file)
      let raw: string | null = null
      try {
        if (fs.statSync(full).size <= MAX_EVENT_BYTES) raw = fs.readFileSync(full, 'utf8')
      } catch {
        continue
      }
      fs.rmSync(full, { force: true })
      try {
        const notice = raw === null ? null : JSON.parse(raw)
        if (notice && typeof notice === 'object') notices.push(notice)
      } catch {
        // half a notice: dropped
      }
    }
    return notices
  }

  // A heartbeat the game couldn't get through: 429, 5xx, or no answer at all
  // (the API never sees those). The SDK closes the game after 4 in a row.
  private reportHeartbeatFailure(session: Session, notice: RawNotice): void {
    const details = sessionDetails(notice)
    const status = num(notice.http_status)
    const when = details.ready === false ? ', opening the game' : ''
    void EventReporter.getInstance().report(
      {
        source: 'game',
        category: 'game',
        code: 'heartbeat_failed',
        severity: 'warning',
        gameId: session.gameId,
        httpStatus: status || null,
        message:
          `Heartbeat failed (${details.failures ?? '?'} of 4${when}): ` +
          (status ? `HTTP ${status}` : 'no response') +
          (details.error ? ` — ${details.error}` : ''),
        details
      },
      session.token
    )
  }

  private keepSessionEnd(session: Session, notice: RawNotice): void {
    const reason = END_REASONS.find((r) => r === notice.reason)
    if (session.ended || !reason) return
    session.ended = {
      reason,
      httpStatus: num(notice.http_status) || null,
      error: text(notice.error),
      details: sessionDetails(notice)
    }
  }

  private async handle(session: Session, event: RawNotice): Promise<void> {
    if (event.type === 'heartbeat_failed') return this.reportHeartbeatFailure(session, event)
    if (event.type === 'session_ended') return this.keepSessionEnd(session, event)
    if (event.type !== 'achievement_unlocked' || typeof event.api_name !== 'string' || !API_NAME_RE.test(event.api_name)) {
      return
    }
    const apiName = event.api_name
    if (session.shown.has(apiName)) return
    session.shown.add(apiName)

    // Unknown, or hidden: the server only reveals a hidden achievement's name
    // once this player has it, so ask again now that they do.
    let info = session.achievements.get(apiName)
    if (!info || info.hidden || !info.name) {
      await this.loadAchievements()
      if (this.session !== session) return
      info = session.achievements.get(apiName)
    }

    const toast: AchievementToast = {
      apiName,
      name: info?.name ?? null,
      description: info?.description ?? null,
      iconUrl: info?.icon_url ?? null,
      target: typeof event.target === 'number' ? event.target : info?.target ?? 1
    }
    AchievementToastWindow.getInstance().show(toast)
  }

  private async loadAchievements(): Promise<void> {
    const session = this.session
    if (!session) return
    try {
      // @ts-ignore
      const apiBaseUrl = import.meta.env.VITE_APP_API_URL
      const { data } = await axios.get(`${apiBaseUrl}/v1/lumen/achievements`, {
        headers: { 'X-Boly-Game-Id': String(session.gameId), 'X-Boly-Key': session.key },
        timeout: 10000
      })
      for (const a of (data?.achievements ?? []) as AchievementInfo[]) {
        if (a && typeof a.api_name === 'string') session.achievements.set(a.api_name, a)
      }
    } catch (error) {
      // The notice still shows, with the api_name and a trophy
      console.error('[AchievementNotifier] could not load achievements:', (error as Error).message)
    }
  }
}
