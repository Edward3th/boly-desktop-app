import fs from 'fs'
import axios from 'axios'
import type { Readable } from 'stream'
import { pipeline } from 'stream/promises'
import { setTimeout as sleep } from 'timers/promises'

// Downloads one file over a network that may fail: when the connection is cut
// or goes silent, it carries on from the byte it reached.

export interface DownloadOptions {
  /** A link to the file. Links expire, so each attempt asks for its own. */
  getLink: () => Promise<string>
  file: string
  /** total is 0 when the server doesn't say. */
  onProgress?: (downloaded: number, total: number) => void
  /** With no data for this long, the connection counts as cut. */
  stallMs?: number
  /** How long to wait before each retry; they start over when one gets further. */
  retryDelaysMs?: number[]
}

// Enough for a school's Wi-Fi to come back.
const RETRY_DELAYS_MS = [1000, 3000, 10_000, 30_000, 60_000]
// Before anything arrives there's probably no connection at all: say so soon.
const RETRIES_BEFORE_START = 2
const PROGRESS_BYTES = 1024 * 1024

// What is on disk so far. The ETag names the exact file it came from, so two
// versions of a build are never joined into one.
interface PartialFile {
  etag?: string
  total: number
}

export async function downloadFile(options: DownloadOptions): Promise<void> {
  const { file, retryDelaysMs = RETRY_DELAYS_MS } = options
  const partial: PartialFile = { total: 0 }
  let furthest = 0
  let failures = 0
  for (;;) {
    try {
      return await attempt(options, partial)
    } catch (error) {
      // An answer that isn't the file still holds its connection.
      if (axios.isAxiosError(error)) (error.response?.data as Readable | undefined)?.destroy?.()

      const size = sizeOf(file)
      if (size >= furthest + PROGRESS_BYTES) {
        furthest = size
        failures = 0
      }
      const retries = furthest > 0 ? retryDelaysMs.length : RETRIES_BEFORE_START
      if (!isTransient(error) || failures >= retries) throw error
      console.warn(
        `Download cut at ${size} of ${partial.total} bytes, trying again: ${(error as Error).message}`
      )
      await sleep(retryDelaysMs[failures++])
    }
  }
}

async function attempt(options: DownloadOptions, partial: PartialFile): Promise<void> {
  const { file, getLink, onProgress, stallMs = 60_000 } = options
  const have = partial.etag ? sizeOf(file) : 0

  const response = await axios.get<Readable>(await getLink(), {
    responseType: 'stream',
    decompress: false,
    timeout: stallMs,
    headers: {
      'Accept-Encoding': 'identity',
      ...(have > 0 ? { Range: `bytes=${have}-`, 'If-Range': partial.etag } : {})
    }
  })
  // 206 is the rest of the file. 200 is all of it again: it changed, or this
  // server doesn't resume.
  let received = response.status === 206 ? have : 0
  const length = Number(response.headers['content-length']) || 0
  partial.etag = response.headers.etag
  partial.total = length > 0 ? received + length : 0

  const body = response.data
  const stalled = setTimeout(
    () => body.destroy(new Error(`No data for ${stallMs / 1000} s`)),
    stallMs
  )
  const writer = fs.createWriteStream(file, { flags: received > 0 ? 'a' : 'w' })
  try {
    await pipeline(
      body,
      async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          stalled.refresh()
          received += chunk.length
          onProgress?.(received, partial.total)
          yield chunk
        }
      },
      writer
    )
  } finally {
    clearTimeout(stalled)
    // Only once closed is the size on disk final, and a retry counts on it.
    if (!writer.closed) await new Promise<void>((resolve) => writer.once('close', resolve))
  }
  if (received < partial.total) throw new Error(`Got ${received} of ${partial.total} bytes`)
}

// The connection failed, so another try may work. Not so when the server
// refuses the file or the disk can't take it.
function isTransient(error: unknown): boolean {
  if (axios.isAxiosError(error) && error.response) {
    const { status } = error.response
    return status >= 500 || status === 408 || status === 429
  }
  const { code = '', syscall } = error as NodeJS.ErrnoException
  const disk = ['ENOSPC', 'EACCES', 'EPERM', 'EBUSY', 'EROFS', 'EIO', 'ENOENT'].includes(code)
  return !disk || syscall === 'connect'
}

function sizeOf(file: string): number {
  try {
    return fs.statSync(file).size
  } catch {
    return 0
  }
}
