import { app, WebContents } from 'electron'
import fs from 'fs'
import path from 'path'
import { format } from 'util'

// A log file on the player's computer, so a teacher can send it when
// something fails (see "Reportar un problema"). Everything the main process
// and the window write to the console goes here too, with secrets blanked
// out first: axios errors carry the Authorization header, and games get
// their session key on the command line.
//
//   %APPDATA%/boly/logs/boly.log      (boly.old.log is the previous one)

const MAX_BYTES = 2 * 1024 * 1024

export function redact(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer ***')
    .replace(/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, '***jwt***')
    .replace(/\b[0-9a-f]{64}\b/gi, '***key***')
    .replace(/("?(?:password|pass|token|tempKey|key|secret)"?\s*[:=]\s*)"[^"]*"/gi, '$1"***"')
}

export class LogFile {
  private static instance: LogFile
  private file = ''
  private pending: string[] = []
  private writing = false

  static getInstance(): LogFile {
    if (!LogFile.instance) LogFile.instance = new LogFile()
    return LogFile.instance
  }

  get path(): string {
    return this.file
  }

  // Starts writing the file and copies the main process console into it.
  init(): void {
    const dir = path.join(app.getPath('userData'), 'logs')
    fs.mkdirSync(dir, { recursive: true })
    this.file = path.join(dir, 'boly.log')
    this.write('info', `---- Boly ${app.getVersion()} started (${process.platform} ${process.arch}) ----`)

    for (const level of ['log', 'info', 'warn', 'error'] as const) {
      const original = console[level].bind(console)
      console[level] = (...args: unknown[]) => {
        original(...args)
        this.write(level === 'log' ? 'info' : level, format(...args))
      }
    }
  }

  // The window's console (its errors included) goes to the same file.
  attach(contents: WebContents): void {
    const levels = ['debug', 'info', 'warn', 'error']
    // Electron 34 passes (event, level, message); newer versions pass one
    // details object.
    contents.on('console-message', (...args: unknown[]) => {
      const details = args[0] as { level?: string | number; message?: string }
      const level = typeof args[1] === 'number' ? levels[args[1]] ?? 'info' : String(details?.level ?? 'info')
      const message = typeof args[2] === 'string' ? args[2] : String(details?.message ?? '')
      if (level === 'debug') return
      this.write(level, `[window] ${message}`)
    })
  }

  // The last lines, for a problem report. At most 30 KB: the API refuses
  // request bodies over 100 KB, and a failed report helps no one.
  tail(maxLines = 200, maxChars = 30_000): string {
    try {
      const text = fs.readFileSync(this.file, 'utf-8')
      const lines = text.split('\n').slice(-maxLines).join('\n')
      return lines.length > maxChars ? lines.slice(-maxChars) : lines
    } catch {
      return ''
    }
  }

  write(level: string, message: string): void {
    if (!this.file) return
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${redact(message).slice(0, 4000)}\n`
    this.pending.push(line)
    if (!this.writing) this.drain()
  }

  private drain(): void {
    this.writing = true
    const chunk = this.pending.join('')
    this.pending = []
    try {
      if (fs.existsSync(this.file) && fs.statSync(this.file).size > MAX_BYTES) {
        fs.renameSync(this.file, path.join(path.dirname(this.file), 'boly.old.log'))
      }
    } catch {
      // A rotation that fails just leaves a bigger file.
    }
    fs.appendFile(this.file, chunk, () => {
      if (this.pending.length) this.drain()
      else this.writing = false
    })
  }
}
