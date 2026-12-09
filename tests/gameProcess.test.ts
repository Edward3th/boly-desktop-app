import assert from 'node:assert/strict'
import { execFileSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, afterEach, before, describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { askToClose, forceClose, isRunning, startGame } from '../src/main/services/gameProcess'

// Comes with Windows.
const COMPILER = 'C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe'

interface OpenGame {
  process: ChildProcess
  /** The game's own process, when a launcher started it. */
  pid: number
  args: string[]
  saved: () => boolean
}

describe('a game', { skip: process.platform !== 'win32' }, () => {
  let folder: string
  let exe: string
  const opened: ChildProcess[] = []

  before(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'boly games & more '))
    exe = path.join(folder, 'Test Game.exe')
    const source = path.resolve('tests/fixtures/Game.cs')
    execFileSync(COMPILER, ['/nologo', '/target:winexe', `/out:${exe}`, source])
  })
  afterEach(() => Promise.all(opened.filter(isRunning).map(forceClose)))
  after(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10 }))

  const open = async (...args: string[]): Promise<OpenGame> => {
    const save = path.join(folder, `save ${opened.length}`)
    const child = await startGame(exe, [save, ...args])
    opened.push(child)
    for (let i = 0; i < 600 && !fs.existsSync(`${save}.open`); i++) await sleep(50)
    const [pid, , ...received] = fs.readFileSync(`${save}.open`, 'utf8').trim().split(/\r?\n/)
    return { process: child, pid: Number(pid), args: received, saved: () => fs.existsSync(save) }
  }

  it('gets its arguments as they are', async () => {
    const args = ['-boly_events_dir', "C:\\Users\\José & Ana\\it's 100%\\events", '-key', 'a"b^c']
    const game = await open(...args)
    assert.deepEqual(game.args, args)
    assert.equal(game.pid, game.process.pid)
  })

  it('has time to save when it is closed', async () => {
    const game = await open()
    assert.equal(isRunning(game.process), true)
    assert.equal(await askToClose(game.process), true)
    assert.equal(isRunning(game.process), false)
    assert.equal(game.saved(), true)
    assert.equal(game.process.exitCode, 0)
  })

  it('has time to save when a launcher started it', async () => {
    const game = await open('launcher')
    assert.notEqual(game.pid, game.process.pid)
    assert.equal(await askToClose(game.process), true)
    assert.equal(game.saved(), true)
  })

  it('that refuses to close is left open until forced', async () => {
    const game = await open('stubborn')
    assert.equal(await askToClose(game.process, 500), false)
    assert.equal(isRunning(game.process), true)
    assert.equal(await forceClose(game.process), true)
    assert.equal(isRunning(game.process), false)
  })

  it('does not outlive its launcher when forced', async () => {
    const game = await open('launcher', 'stubborn')
    assert.equal(await askToClose(game.process, 500), false)
    assert.equal(await forceClose(game.process), true)
    assert.throws(() => process.kill(game.pid, 0), { code: 'ESRCH' })
  })

  it('that cannot start says so', async () => {
    const broken = path.join(folder, 'Broken.exe')
    fs.writeFileSync(broken, 'half a download')
    await assert.rejects(startGame(broken, []))
    await assert.rejects(startGame(path.join(folder, 'Missing.exe'), []), { code: 'ENOENT' })
  })
})
