import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import {
  installFolder,
  isTransitional,
  readMarker,
  recoverLibrary,
  removeFolder,
  swapBuild,
  writeMarker
} from '../src/main/services/buildFolder'

const OLD = { 'Game.exe': 'old', 'data/level1': 'old', 'data/only-in-old': 'old' }
const NEW = { 'Game.exe': 'new', 'data/level1': 'new' }

function put(folder: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true })
    fs.writeFileSync(path.join(folder, name), content)
  }
}

function contents(folder: string): Record<string, string> {
  const files = fs.readdirSync(folder, { recursive: true, withFileTypes: true })
  return Object.fromEntries(
    files
      .filter((file) => file.isFile())
      .map((file) => path.join(file.parentPath ?? file.path, file.name))
      .map((file) => [
        path.relative(folder, file).replaceAll('\\', '/'),
        fs.readFileSync(file, 'utf8')
      ])
      .sort()
  )
}

// A power cut: this same file, run on its own, stops dead just before one of
// the steps of a swap.
if (process.env.CUT_AT) {
  let steps = 0
  const step = (): void => {
    if (++steps === Number(process.env.CUT_AT)) process.exit(1)
  }
  const { renameSync } = fs
  const { rm } = fs.promises
  fs.renameSync = (...args) => (step(), renameSync(...args))
  fs.promises.rm = (...args) => (step(), rm(...args))
  swapBuild(process.env.GAME_FOLDER!).then(() => process.exit(0))
} else {
  let library: string
  let game: string
  beforeEach(() => {
    library = fs.mkdtempSync(path.join(os.tmpdir(), 'boly-library-'))
    game = path.join(library, 'Game')
  })
  afterEach(() => fs.rmSync(library, { recursive: true, force: true, maxRetries: 5 }))

  describe('replacing a build', () => {
    it('leaves only the new one', async () => {
      put(game, OLD)
      put(`${game}.incoming`, NEW)
      await swapBuild(game)
      assert.deepEqual(contents(game), NEW)
      assert.deepEqual(fs.readdirSync(library), ['Game'])
    })

    it('works when there was nothing installed', async () => {
      put(`${game}.incoming`, NEW)
      await swapBuild(game)
      assert.deepEqual(contents(game), NEW)
      assert.deepEqual(fs.readdirSync(library), ['Game'])
    })

    it('puts the installed one back when the new one cannot take its place', async () => {
      put(game, OLD) // and no .incoming: an antivirus took it
      await assert.rejects(swapBuild(game), { code: 'ENOENT' })
      assert.deepEqual(contents(game), OLD)
      assert.deepEqual(fs.readdirSync(library), ['Game'])
    })

    const windows = { skip: process.platform !== 'win32' }

    it('waits for whoever is holding the files', windows, async () => {
      put(game, OLD)
      put(`${game}.incoming`, NEW)
      const handle = fs.openSync(path.join(game, 'Game.exe'), 'r')
      setTimeout(() => fs.closeSync(handle), 600)
      await swapBuild(game, 5000)
      assert.deepEqual(contents(game), NEW)
    })

    it('keeps the installed one when its files never come free', windows, async () => {
      put(game, OLD)
      put(`${game}.incoming`, NEW)
      const handle = fs.openSync(path.join(game, 'Game.exe'), 'r')
      try {
        await assert.rejects(swapBuild(game, 500))
        assert.deepEqual(contents(game), OLD)
      } finally {
        fs.closeSync(handle)
      }
    })
  })

  describe('a power cut while replacing a build', () => {
    // Up to the last step, and once more with no cut at all.
    for (let cut = 1; cut <= 7; cut++) {
      it(`leaves a whole build, cut before step ${cut}`, async () => {
        const other = path.join(library, 'Other')
        put(game, OLD)
        put(other, OLD)
        put(`${game}.incoming`, NEW)
        const { status } = spawnSync(process.execPath, [__filename], {
          env: { ...process.env, CUT_AT: String(cut), GAME_FOLDER: game, NODE_TEST_CONTEXT: '' }
        })
        assert.equal(status, cut <= 6 ? 1 : 0)

        const { leftovers } = recoverLibrary(library)
        await Promise.all(leftovers.map(removeFolder))
        assert.deepEqual(contents(game), cut <= 3 ? OLD : NEW)
        assert.deepEqual(contents(other), OLD)
        assert.deepEqual(fs.readdirSync(library), ['Game', 'Other'])
      })
    }

    it('never brings back a build that was being deleted', () => {
      put(`${game}.discarded`, { 'Game.exe': 'old' })
      assert.deepEqual(recoverLibrary(library).restored, [])
      assert.equal(fs.existsSync(game), false)
    })
  })

  describe('the folder of a game', () => {
    const install = (id: number, name: string): string => {
      const folder = installFolder(library, id, name)
      put(folder, NEW)
      writeMarker(folder, { gameId: id, buildKey: `builds/${id}/1/game.zip` })
      return path.basename(folder)
    }

    it('is named after it, without symbols', () => {
      assert.equal(install(1, 'Duelistas de la Historia: ¡Ecos!'), 'Duelistas de la Historia Ecos')
      assert.equal(install(1, 'Duelistas de la Historia: ¡Ecos!'), 'Duelistas de la Historia Ecos')
      assert.equal(install(2, '¿Jugamos? …'), 'Jugamos')
    })

    it('is its own even if another name comes out the same', () => {
      assert.equal(install(1, 'A+B'), 'AB')
      assert.equal(install(2, 'AB'), 'AB 2')
      assert.equal(install(1, 'A+B'), 'AB')
      assert.equal(install(2, 'AB'), 'AB 2')
    })

    it('is never the library itself', () => {
      assert.equal(install(7, '数学'), 'Game 7')
      assert.equal(install(8, '   '), 'Game 8')
    })

    it('is recognised by the markers of older versions', () => {
      put(game, NEW)
      assert.deepEqual(readMarker(game), {})
      assert.equal(installFolder(library, 5, 'Game'), game)

      fs.writeFileSync(path.join(game, '.boly-build.json'), '{"buildKey":"builds/5/93/Game.zip"}')
      assert.deepEqual(readMarker(game), { gameId: 5, buildKey: 'builds/5/93/Game.zip' })
      assert.equal(installFolder(library, 5, 'Game'), game)
      assert.equal(installFolder(library, 6, 'Game'), path.join(library, 'Game 6'))

      fs.writeFileSync(path.join(game, '.boly-build.json'), '{"buildKey":"Game.exe"}')
      assert.deepEqual(readMarker(game), { gameId: undefined, buildKey: 'Game.exe' })
    })

    it('is never mistaken for one of a replacement', () => {
      for (const name of ['a.incoming', 'b.previous', 'c.discarded']) {
        assert.equal(isTransitional(name), true)
        assert.equal(isTransitional(install(9, name)), false)
      }
    })
  })
}
