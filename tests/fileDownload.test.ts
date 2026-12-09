import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, afterEach, before, beforeEach, describe, it } from 'node:test'
import { downloadFile } from '../src/main/services/fileDownload'

const MB = 1024 * 1024

interface Reply {
  status?: number
  body?: Buffer
  /** Cut the connection after this many bytes of this reply. */
  cutAfter?: number
  /** Send nothing more after this many bytes, without closing. */
  silentAfter?: number
  /** Always send the whole file, whatever part was asked for. */
  ignoreRange?: boolean
}

describe('downloading a build', () => {
  const build = randomBytes(5 * MB)
  let server: http.Server
  let address: string
  let folder: string
  let file: string
  /** What to answer to each request; the last one repeats. */
  let replies: Reply[]
  let requests: { url: string; range?: string }[]

  before(async () => {
    server = http.createServer((req, res) => {
      const reply = replies[Math.min(requests.length, replies.length - 1)]
      requests.push({ url: req.url!, range: req.headers.range })
      const { status = 200, body = build, cutAfter, silentAfter, ignoreRange } = reply
      if (status !== 200) return res.writeHead(status).end('no')

      const etag = `"${createHash('md5').update(body).digest('hex')}"`
      const asked = req.headers['if-range'] === etag && !ignoreRange ? req.headers.range : undefined
      const start = asked ? Number(/^bytes=(\d+)-$/.exec(asked)![1]) : 0
      const rest = body.subarray(start)
      res.writeHead(asked ? 206 : 200, {
        etag,
        'content-length': rest.length,
        ...(asked ? { 'content-range': `bytes ${start}-${body.length - 1}/${body.length}` } : {})
      })
      const sent = cutAfter ?? silentAfter
      if (sent === undefined || sent >= rest.length) return res.end(rest)
      return res.write(rest.subarray(0, sent), () => {
        if (cutAfter !== undefined) setTimeout(() => res.destroy(), 30)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  after(() => {
    server.closeAllConnections()
    server.close()
  })
  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'boly-download-'))
    file = path.join(folder, 'build')
    requests = []
  })
  afterEach(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 }))

  let links = 0
  const download = (options = {}): Promise<void> =>
    downloadFile({
      file,
      getLink: async () => `${address}/build?link=${++links}`,
      retryDelaysMs: [1, 1, 1],
      ...options
    })
  const assertDownloaded = (expected = build): void =>
    assert.ok(fs.readFileSync(file).equals(expected), 'the file is not the one on the server')

  it('gets the whole file and says how far it is', async () => {
    replies = [{}]
    const progress: number[] = []
    await download({
      onProgress: (downloaded: number, total: number) => {
        assert.equal(total, build.length)
        progress.push(downloaded)
      }
    })
    assertDownloaded()
    assert.deepEqual(progress, progress.toSorted((a, b) => a - b))
    assert.equal(progress.at(-1), build.length)
    assert.equal(requests.length, 1)
  })

  it('carries on from the byte it reached when the connection is cut', async () => {
    replies = [{ cutAfter: 2 * MB }, {}]
    const progress: number[] = []
    await download({ onProgress: (downloaded: number) => progress.push(downloaded) })
    assertDownloaded()
    assert.equal(requests.length, 2)
    const from = Number(/^bytes=(\d+)-$/.exec(requests[1].range ?? '')?.[1])
    assert.ok(from > MB && from <= 2 * MB, `it carried on from ${from}`)
    assert.equal(progress.at(-1), build.length)
  })

  it('takes silence for a cut', async () => {
    replies = [{ silentAfter: 2 * MB }, {}]
    const start = Date.now()
    await download({ stallMs: 1000 })
    assertDownloaded()
    assert.equal(requests.length, 2)
    assert.ok(Date.now() - start < 20_000)
  })

  it('asks for a new link every time: they expire', async () => {
    replies = [{ cutAfter: 2 * MB }, { cutAfter: MB }, {}]
    await download()
    assertDownloaded()
    assert.equal(new Set(requests.map(({ url }) => url)).size, 3)
  })

  it('never joins two versions of the file', async () => {
    const newer = randomBytes(4 * MB)
    replies = [{ cutAfter: 2 * MB }, { body: newer }]
    await download()
    assertDownloaded(newer)
  })

  it('starts over when the server does not resume', async () => {
    replies = [{ cutAfter: 2 * MB, ignoreRange: true }, { ignoreRange: true }]
    await download()
    assertDownloaded()
  })

  it('does not give up while each attempt gets further', async () => {
    // Four cuts, with waits for only two in a row.
    const cut = { cutAfter: 1.2 * MB }
    replies = [cut, cut, cut, cut, {}]
    await download({ retryDelaysMs: [1, 1] })
    assertDownloaded()
    assert.equal(requests.length, 5)
  })

  it('gives up when no attempt gets any further', async () => {
    replies = [{ cutAfter: 2 * MB, ignoreRange: true }]
    await assert.rejects(download())
    assert.equal(requests.length, 4)
  })

  it('tries again when the server fails, and gives up soon if nothing arrives', async () => {
    replies = [{ status: 503 }, {}]
    await download()
    assertDownloaded()

    requests = []
    fs.rmSync(file)
    replies = [{ status: 503 }]
    await assert.rejects(download({ retryDelaysMs: [1, 1, 1, 1, 1] }), /503/)
    assert.equal(requests.length, 3)
  })

  it('gives up soon when there is no connection', async () => {
    let asked = 0
    const getLink = async (): Promise<string> => (asked++, 'http://127.0.0.1:1/build')
    await assert.rejects(download({ getLink, retryDelaysMs: [1, 1, 1, 1, 1] }), {
      code: 'ECONNREFUSED'
    })
    assert.equal(asked, 3)
  })

  it('does not insist when the server refuses the file', async () => {
    replies = [{ status: 403 }]
    await assert.rejects(download(), /403/)
    assert.equal(requests.length, 1)
  })

  it('does not insist when the disk cannot take it', async () => {
    replies = [{}]
    await assert.rejects(download({ file: path.join(folder, 'gone', 'build') }), { code: 'ENOENT' })
    assert.equal(requests.length, 1)
  })
})
