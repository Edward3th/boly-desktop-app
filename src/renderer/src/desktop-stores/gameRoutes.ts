import { defineStore } from 'pinia'
import { useGames } from '../stores'

export interface LocalGameList {
  localGames: LocalGame[]
  localUninstallers: LocalUninstaller[]
  /**
   * gameId -> buildKey, carried across a disk rescan. searchForExes() can
   * rediscover an .exe on disk but has no way to know which build produced
   * it, so without this the build key would be lost on every library refresh
   * and no game would ever report an available update.
   */
  rediscoverableBuildKeys: Record<number, string>
}

// How the app runs an installed build: spawn the executable, or open the
// extracted index.html in the player.
export type LocalGameKind = 'exe' | 'html'

export interface LocalGame {
  gameId: number
  /** What launching needs: the .exe, or the build's index.html. */
  route: string
  /** Absent on entries written before html builds existed — those are all exes. */
  kind?: LocalGameKind
  /** Folder the build was extracted into; what uninstalling deletes. */
  root?: string
  /**
   * The game's file_name.desktop at install time — the S3 key of the build
   * that was installed. Approving a new build changes that key, so comparing
   * it against the current one is how the library knows an update exists.
   * Absent on entries written before update detection, and on installs the
   * disk rescan rediscovers (it only sees files, not which build they came
   * from) — those simply don't claim an update either way.
   */
  buildKey?: string
}

export interface LocalUninstaller {
  gameId: number
  route: string
}

// Recorded at install-complete with the game id in hand, as opposed to
// rebuilt by matching an .exe name. Every install that sends installRoot
// qualifies; html entries always did.
const isRecordedInstall = (game: LocalGame) => Boolean(game.root) || game.kind === 'html'

/**
 * Whether an installed game must be updated before it can be played: its
 * approved build is not the one on disk. A downloadable build that isn't
 * known to be on disk (an install from before builds were recorded) counts as
 * outdated too — the player re-downloads it once and it's tracked from then
 * on. Legacy embedded games (a Vue route, not a storage key) never update.
 */
export const buildNeedsUpdate = (installedKey?: string, currentKey?: string | null): boolean =>
  typeof currentKey === 'string' &&
  currentKey !== '' &&
  !currentKey.startsWith('/') &&
  installedKey !== currentKey

// The folder a game is installed into, named after the game in whatever
// language the app was in at the time — keep in step with installFolder in
// main/services/buildFolder.ts.
const installFolderName = (gameName: string) =>
  gameName.replace(/[^\w\sáéíóúÁÉÍÓÚñÑ]/g, '').trim()

const normalizePath = (p: string) => p.replace(/[\\/]+$/, '').toLowerCase()
const samePath = (a: string, b: string) => normalizePath(a) === normalizePath(b)
const isInside = (file: string, dir: string) => {
  const f = normalizePath(file)
  const d = normalizePath(dir)
  return f.startsWith(d) && (f[d.length] === '\\' || f[d.length] === '/')
}

const useGameRoutes = defineStore('gameRoutes', {
  state: (): LocalGameList => ({
    localGames: JSON.parse(localStorage.getItem('localGames') || '[]'),
    localUninstallers: JSON.parse(localStorage.getItem('localUninstallers') || '[]'),
    rediscoverableBuildKeys: {}
  }),
  getters: {
    getRouteItems: (state) => state.localGames,
    getUninstallerItems: (state) => state.localUninstallers
  },
  actions: {
    addGameToRoute(game: LocalGame) {
      const existingGame = this.localGames.find(
        (g) => g.gameId === game.gameId || g.route === game.route
      )
      if (!existingGame) {
        console.log('adding game: ' + game.route)
        this.localGames.push(game)
        this.saveToLocalStorage()
      }
    },
    addUninstallerToRoute(uninstaller: { gameId: number; route: string }) {
      const existingUninstaller = this.localUninstallers.find(
        (u) => u.gameId === uninstaller.gameId || u.route === uninstaller.route
      )
      if (!existingUninstaller) {
        console.log('adding uninstaller: ' + uninstaller.route)
        this.localUninstallers.push(uninstaller)
        this.saveToLocalStorage()
      }
    },
    removeGameFromRoute(game: { gameId: number; route: string }) {
      this.localGames = this.localGames.filter(
        (g) => g.gameId !== game.gameId && g.route !== game.route
      )
      this.saveToLocalStorage()
    },
    removeUninstallerFromRoute(uninstaller: { gameId: number; route: string }) {
      this.localUninstallers = this.localUninstallers.filter(
        (u) => u.gameId !== uninstaller.gameId && u.route !== uninstaller.route
      )
      this.saveToLocalStorage()
    },
    // Record an install the moment it finishes, with the game id already known.
    // searchForExes() cannot recover html builds — it scans for .exe files and
    // maps them back to a game by file name — so for those this is the only
    // thing that puts them in the list. Upserts, so reinstalling to a new path
    // replaces the old entry instead of leaving a stale duplicate.
    recordInstalledGame(game: LocalGame) {
      this.localGames = [...this.localGames.filter((g) => g.gameId !== game.gameId), game]
      // An uninstaller left over from the build this one replaced points into
      // a folder that's gone (or is about to be).
      this.localUninstallers = this.localUninstallers.filter(
        (u) => u.gameId !== game.gameId || (game.root !== undefined && isInside(u.route, game.root))
      )
      this.saveToLocalStorage()
    },

    // Drop what a disk rescan can rediscover, and keep what it cannot.
    // searchForExes() rebuilds the exe-name matches right after this runs,
    // but that only works for legacy installers, whose file_name.desktop IS
    // the .exe name. A zip build's is an S3 key (builds/<game>/<build>/x.zip),
    // so dropping its recorded entry here made every installed zip build look
    // uninstalled the next time the library loaded — after a restart, the
    // player had to download it again. Whether recorded installs are still on
    // disk is checked by syncWithLibraryFolders() instead.
    clearRoute() {
      // Stash the build each dropped install came from, so the rescan can put
      // it back — see rediscoverableBuildKeys.
      for (const game of this.localGames) {
        if (!isRecordedInstall(game) && game.buildKey) {
          this.rediscoverableBuildKeys[game.gameId] = game.buildKey
        }
      }
      this.localGames = this.localGames.filter(isRecordedInstall)
      this.localUninstallers = []
      this.saveToLocalStorage()
    },
    saveToLocalStorage() {
      console.log('saving games and uninstallers')
      localStorage.setItem('localGames', JSON.stringify(this.localGames))
      localStorage.setItem('localUninstallers', JSON.stringify(this.localUninstallers))
    },
    async searchForExes() {
      const gamesStore = useGames()
      try {
        const result = await window.electronAPI.searchExeFiles()

        if (result && result.files && Array.isArray(result.files)) {
          console.log('Found exe files:', result.files)
          for (const filePath of result.files) {
            const fileName = filePath.split('\\').pop() || filePath.split('/').pop() || ''
            const directoryPath =
              filePath.substring(0, filePath.lastIndexOf('\\') + 1) ||
              filePath.substring(0, filePath.lastIndexOf('/') + 1)

            const gameId = await gamesStore.getGameIdByFileName(fileName)
            console.log('Game ID for file:', fileName, 'is', gameId)

            if (gameId) {
              const game: LocalGame = {
                gameId,
                route: filePath,
                kind: 'exe',
                buildKey: this.rediscoverableBuildKeys[gameId]
              }
              this.addGameToRoute(game)
              const uninstallerPath = directoryPath + 'unins000.exe'
              const uninstaller = { gameId, route: uninstallerPath }
              this.addUninstallerToRoute(uninstaller)
            }
          }
        } else if (result && result.error) {
          console.error('Error searching for exe files:', result.error)
        }

        await this.syncWithLibraryFolders()
        return this.localGames
      } catch (error) {
        console.error('Error in searchForExes:', error)
        return this.localGames
      }
    },

    // Reconcile recorded installs with the library folder on disk: forget the
    // ones whose folder is gone (deleted by hand, say) or holds another game,
    // and recover installs there's no record of, by the game their folder says
    // it holds or, in older ones, by the folder's name. The latter covers zip
    // builds installed while clearRoute() still dropped them, so those come
    // back without another download. Either way the build comes from the
    // folder's marker; a folder without one predates it, and
    // buildNeedsUpdate() treats that install as outdated.
    async syncWithLibraryFolders() {
      const result = await window.electronAPI.listLibraryFolders()
      if (!result.folders) {
        // Without a listing there's no telling what's gone — keep everything.
        console.error('Error listing library folders:', result.error)
        return
      }
      const folders = result.folders

      this.localGames = this.localGames.filter((game) => {
        if (!game.root) return true
        const folder = folders.find((f) => samePath(f.root, game.root!))
        return folder !== undefined && (folder.gameId ?? game.gameId) === game.gameId
      })

      const gamesStore = useGames()
      if (gamesStore.games.length === 0) {
        await gamesStore.getAll()
      }

      for (const folder of folders) {
        const claimants = this.localGames.filter((game) =>
          game.root ? samePath(game.root, folder.root) : isInside(game.route, folder.root)
        )
        // The folder knows which build it holds even when the list doesn't: a
        // rescan rebuilds legacy entries without one, and Boly may have been
        // closed between an update finishing and the list hearing about it.
        for (const game of claimants) {
          if (!folder.buildKey || game.buildKey === folder.buildKey) continue
          game.buildKey = folder.buildKey
          if (game.root) Object.assign(game, { route: folder.entry, kind: folder.kind })
        }
        if (claimants.length > 0) continue

        const gameId =
          folder.gameId ??
          gamesStore.games.find((g) =>
            Object.values(g.name ?? {}).some(
              (name) => name && installFolderName(name) === folder.name.trim()
            )
          )?.game_id
        if (!gameId || this.localGames.some((g) => g.gameId === gameId)) continue

        console.log('Recovered install from its folder:', folder.root, '-> game', gameId)
        this.localGames.push({
          gameId,
          route: folder.entry,
          kind: folder.kind,
          root: folder.root,
          buildKey: folder.buildKey
        })
      }

      this.saveToLocalStorage()
    }
  }
})

export default useGameRoutes
