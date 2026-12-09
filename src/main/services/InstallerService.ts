import { app } from 'electron'
import fs from 'fs'
import path from 'path'
import axios from 'axios'
import { exec } from 'child_process'
import { promisify } from 'util'
import extract from 'extract-zip'
import { WindowManager } from './WindowManager'
import { EventReporter } from './EventReporter'
import { codeForValidationFailure, type LaunchProblemCode } from './LaunchProblemReporter'
import { removeAchievementManifest } from './buildManifest'
import { downloadFile } from './fileDownload'
import {
  INCOMING,
  belongsToAnother,
  installFolder,
  isTransitional,
  readMarker,
  recoverLibrary,
  removeFolder,
  renameWhenFree,
  swapBuild,
  writeMarker,
  type BuildMarker
} from './buildFolder'

export interface InstallRequest {
  game_id: number
  token: string
  gameName: string
  /** A specific build, possibly still under review, instead of the live one. */
  build_id?: number
  /** The build being fetched, recorded in its folder. */
  buildKey?: string
  /** Folder of the build it replaces, deleted if the new one lands elsewhere. */
  previousRoot?: string
}

interface InstalledBuild {
  root: string
  entry: string
  kind: 'exe' | 'html'
}

export interface LibraryFolder extends InstalledBuild, BuildMarker {
  name: string
}

// What the player is told; the window turns it into a translated message.
type InstallProblemCode = LaunchProblemCode | 'disk_full' | 'bad_build'

class BadBuildError extends Error {}

// The API's answer to a download: a link to the file, or why not.
const LINK_PATH = '/v1/games/url'

function problemCode(stage: 'download' | 'install', error: unknown): InstallProblemCode {
  if (error instanceof BadBuildError) return 'bad_build'
  if (axios.isAxiosError(error) && error.response) {
    return error.config?.url?.endsWith(LINK_PATH)
      ? codeForValidationFailure(error.response.status)
      : 'server'
  }
  const { code = '' } = error as NodeJS.ErrnoException
  if (code === 'ENOSPC') return 'disk_full'
  if (['EPERM', 'EACCES', 'EBUSY'].includes(code)) return 'blocked'
  return stage === 'download' ? 'offline' : 'unknown'
}

export class InstallerService {
  private static instance: InstallerService
  /** Games being downloaded or installed. */
  private busy = new Set<number>()
  /** The library is only read between these: a folder is missing halfway through a swap. */
  private swaps: Promise<unknown> = Promise.resolve()
  private leftoversRemoved: Promise<unknown> = Promise.resolve()

  private constructor() {
    // Singleton pattern
  }

  public static getInstance(): InstallerService {
    if (!InstallerService.instance) {
      InstallerService.instance = new InstallerService()
    }
    return InstallerService.instance
  }

  public getLibraryPath(): string {
    const appName = 'Boly'
    let libraryRoot = ''

    if (process.platform === 'win32') {
      libraryRoot = process.env.LOCALAPPDATA || path.join(app.getPath('home'), 'AppData', 'Local')
    } else {
      libraryRoot = app.getPath('appData')
    }

    const libPath = path.join(libraryRoot, appName, 'Games')

    if (!fs.existsSync(libPath)) {
      try {
        fs.mkdirSync(libPath, { recursive: true })
      } catch (e) {
        console.error('Failed to create library path:', e)
      }
    }
    return libPath
  }

  // Strictly below a library root — never the root itself, so a bad path
  // can't wipe the whole library — checked on the resolved path and, for
  // whatever part of it exists, on the real path (no symlink escapes).
  private isInsideLibrary(candidate: string): boolean {
    const libraryRoots = [
      this.getLibraryPath(),
      path.join(app.getPath('documents'), 'My Games') // legacy installs
    ].filter((root) => fs.existsSync(root))
    const isInside = (root: string, child: string): boolean => {
      const relative = path.relative(root, child)
      return relative !== '' && relative !== '..' &&
        !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
    }
    const resolved = path.resolve(candidate)
    const existing = fs.existsSync(resolved) ? resolved : path.dirname(resolved)
    return libraryRoots.some(
      (root) =>
        isInside(path.resolve(root), resolved) &&
        (!fs.existsSync(existing) ||
          isInside(fs.realpathSync(root), fs.realpathSync(existing)))
    )
  }

  private downloadsPath(): string {
    return path.join(app.getPath('temp'), 'boly-downloads')
  }

  // Once at start, before anything reads the library: undo an update that was
  // cut halfway, and delete the leftovers (they can be GBs) in the background.
  public prepareLibrary(): void {
    const { restored, leftovers } = recoverLibrary(this.getLibraryPath())
    for (const root of restored) {
      console.warn('An update was cut halfway; the previous build is back:', root)
      void EventReporter.getInstance().report({
        category: 'install',
        code: 'previous_build_restored',
        severity: 'warning',
        gameId: readMarker(root).gameId,
        message: `An update was cut halfway and the previous build is back: ${path.basename(root)}`
      })
    }

    const temp = app.getPath('temp')
    leftovers.push(
      this.downloadsPath(),
      // Where downloads went until 1.15.2, which left the failed ones behind.
      ...fs
        .readdirSync(temp)
        .filter((name) => /^descarga_\d+\.(zip|exe)$/.test(name))
        .map((name) => path.join(temp, name))
    )
    this.leftoversRemoved = Promise.all(
      leftovers.map((leftover) =>
        removeFolder(leftover).catch((err) => console.error('Could not delete a leftover:', err))
      )
    )
  }

  public isBusy(gameId: number): boolean {
    return this.busy.has(gameId)
  }

  // Downloads a game and installs it, or replaces its installed build. Until
  // the new build is complete the installed one isn't touched, so whatever
  // goes wrong the player keeps it and can try again.
  public async downloadGame(request: InstallRequest): Promise<{ success: boolean; error?: string }> {
    const { game_id: gameId, gameName, buildKey } = request
    if (this.busy.has(gameId)) return { success: false, error: 'Already being installed' }
    this.busy.add(gameId)

    const window = WindowManager.getInstance()
    let stage: 'download' | 'install' = 'download'
    let workFolder: string | undefined
    try {
      window.send('download-started', { gameId, gameName })
      await this.leftoversRemoved
      fs.mkdirSync(this.downloadsPath(), { recursive: true })
      workFolder = fs.mkdtempSync(path.join(this.downloadsPath(), `${gameId}-`))
      const file = await this.fetchBuild(request, workFolder)

      stage = 'install'
      window.send('install-started', { gameId })
      const { root, entry, kind } = await this.installBuild(file, request)
      console.log(`Installed ${kind} build, entry point:`, entry)
      window.send('install-complete', {
        gameId,
        installPath: entry,
        installRoot: root,
        kind,
        buildKey
      })
      return { success: true }
    } catch (error) {
      const message = this.reportFailure(request, stage, error)
      return { success: false, error: message }
    } finally {
      this.busy.delete(gameId)
      if (workFolder) {
        void removeFolder(workFolder).catch((err) => console.error('Could not delete a download:', err))
      }
    }
  }

  // Tells the player and sends it to event_log.
  private reportFailure(
    { game_id: gameId, gameName, previousRoot }: InstallRequest,
    stage: 'download' | 'install',
    error: unknown
  ): string {
    const reason = problemCode(stage, error)
    const response = axios.isAxiosError(error) ? error.response : undefined
    const message = String(response?.data?.message ?? (error as Error)?.message ?? error)
      // Windows errors quote whole paths: the names are enough, and the player
      // may have to read this out to support.
      .replace(/'[^']*\\([^'\\]+)'/g, "'$1'")
    console.error(`Game ${gameId} not installed (${stage}, ${reason}):`, message)
    WindowManager.getInstance().send('install-failed', {
      gameId,
      gameName,
      stage,
      reason,
      error: message
    })
    void EventReporter.getInstance().report({
      category: 'install',
      code: `${stage}_failed`,
      gameId,
      httpStatus: response?.status,
      message: message.slice(0, 500),
      details: { reason, updating: previousRoot !== undefined }
    })
    return message
  }

  private async fetchBuild(request: InstallRequest, workFolder: string): Promise<string> {
    const { game_id, build_id } = request
    // @ts-ignore
    const apiBaseUrl = import.meta.env.VITE_APP_API_URL
    const file = path.join(workFolder, 'build')
    let isInstaller = false
    let lastUpdate = 0

    await downloadFile({
      file,
      getLink: async () => {
        // A long download can outlive the token it started with.
        const token = (await WindowManager.getInstance().currentToken()) ?? request.token
        const { data } = await axios.post(
          `${apiBaseUrl}${LINK_PATH}`,
          { token, game_id, is_web: false, build_id },
          { headers: { Authorization: `Bearer ${token}` }, timeout: 45 * 1000 }
        )
        // Legacy games are Inno Setup installers (exe); dev-uploaded builds
        // are plain zips.
        isInstaller = data.file_type !== 'zip'
        return data.url
      },
      onProgress: (downloaded, total) => {
        if (Date.now() - lastUpdate < 100) return
        lastUpdate = Date.now()
        WindowManager.getInstance().send('download-progress', {
          gameId: game_id,
          progress: total > 0 ? (downloaded / total) * 100 : 0,
          downloaded,
          total
        })
      }
    })
    if (!isInstaller) return file
    // Windows only runs it with its extension.
    await renameWhenFree(file, `${file}.exe`)
    return `${file}.exe`
  }

  private async installBuild(file: string, request: InstallRequest): Promise<InstalledBuild> {
    const { game_id: gameId, gameName, buildKey, previousRoot } = request
    const root = installFolder(this.getLibraryPath(), gameId, gameName)
    const build = file.endsWith('.exe')
      ? await this.runInstaller(file, root, { gameId, buildKey })
      : await this.installZip(file, root, { gameId, buildKey })
    if (previousRoot) await this.removePreviousBuild(previousRoot, root, gameId)
    return build
  }

  // The build an update replaced, when it lived in another folder (the game
  // was renamed, installed in another language, or is a legacy install under
  // My Games) — otherwise the old copy lingers.
  private async removePreviousBuild(previousRoot: string, root: string, gameId: number): Promise<void> {
    try {
      let previous = path.resolve(previousRoot)
      if (fs.existsSync(previous) && !fs.statSync(previous).isDirectory()) {
        previous = path.dirname(previous)
      }
      const relative = path.relative(previous, path.resolve(root))
      const containsCurrent = relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
      if (containsCurrent || !fs.existsSync(previous) || !this.isInsideLibrary(previous)) return
      if (belongsToAnother(previous, gameId)) return
      console.log('Removing the previous build:', previous)
      await removeFolder(previous)
    } catch (err) {
      console.error('Failed to remove the previous build:', err)
    }
  }

  // Legacy games: an installer that writes the folder itself.
  private async runInstaller(
    installer: string,
    root: string,
    marker: BuildMarker
  ): Promise<InstalledBuild> {
    await promisify(exec)(`"${installer}" /DIR="${root}" /SILENT`)
    if (this.searchForExecutablesRecursive(root).length === 0) {
      console.log('Nothing installed — the download is the game itself, not an installer')
      fs.mkdirSync(root, { recursive: true })
      fs.copyFileSync(installer, path.join(root, `${path.basename(root)}.exe`))
    }
    writeMarker(root, marker)
    const entry = this.resolveBuildEntry(root)
    if (!entry) throw new BadBuildError('The installer left no executable')
    return { root, entry: entry.path, kind: entry.kind }
  }

  // Dev-uploaded builds: a plain zip of the game folder. Extracted next to the
  // installed build and swapped in once it's known to be complete.
  //
  // Two shapes are supported, matching what the API accepts on upload:
  //   - an executable  -> spawned as a process (kind 'exe')
  //   - an index.html  -> opened in the app's player (kind 'html')
  // An executable wins when a build somehow ships both, so a desktop game that
  // also bundles web content keeps behaving as a desktop game.
  //
  // The entry is what launching needs, the root is the folder uninstalling has
  // to delete, and for a nested index.html those are not the same directory.
  private async installZip(zip: string, root: string, marker: BuildMarker): Promise<InstalledBuild> {
    const staging = root + INCOMING
    try {
      await removeFolder(staging)
      fs.mkdirSync(staging)
      await extract(zip, { dir: staging }).catch((error) => {
        // Windows errors (a full disk, say) name the system call; a damaged zip doesn't.
        throw error.syscall ? error : new BadBuildError(error.message)
      })

      // boly/achievements.json is for Boly, not the player (it names hidden
      // achievements): drop it before the build goes live.
      const removedManifests = removeAchievementManifest(staging)
      if (removedManifests.length > 0) console.log('Removed achievement manifest from the build:', removedManifests)

      const entry = this.resolveBuildEntry(staging)
      if (!entry) throw new BadBuildError('No executable or index.html found in the extracted build')
      writeMarker(staging, marker)

      const swap = swapBuild(root)
      this.swaps = Promise.allSettled([this.swaps, swap])
      await swap
      return { root, entry: path.join(root, path.relative(staging, entry.path)), kind: entry.kind }
    } finally {
      await removeFolder(staging).catch((err) => console.error('Failed to clean up staging folder:', err))
    }
  }

  // What launching an extracted zip build means: its executable, or failing
  // that its index.html. Shared by the install itself and the library rescan
  // so a rediscovered install launches exactly what the original one did.
  public resolveBuildEntry(root: string): { path: string; kind: 'exe' | 'html' } | null {
    const exeFiles = this.searchForExecutablesRecursive(root)
    const gameExeFiles = exeFiles.filter((filePath) => {
      const fileName = path.basename(filePath).toLowerCase()
      return (
        !fileName.startsWith('unins') &&
        !fileName.includes('crash') &&
        !fileName.includes('setup') &&
        !fileName.includes('install') &&
        !fileName.includes('update')
      )
    })

    const exePath = gameExeFiles[0] ?? exeFiles[0]
    if (exePath) return { path: exePath, kind: 'exe' }

    const entryPoint = this.findEntryPointHtml(root)
    return entryPoint ? { path: entryPoint.path, kind: 'html' } : null
  }

  // Every game folder in the library with what launching it means. Lets the
  // renderer check that a recorded install is still on disk, and recover
  // installs it has no record of: zip builds can't be matched by executable
  // name (their file_name.desktop is an S3 key, not an .exe), only by what
  // their folder says it holds or, in older ones, by the folder's name.
  public async listLibraryFolders(): Promise<LibraryFolder[]> {
    await this.swaps
    const libraryPath = this.getLibraryPath()
    const folders: LibraryFolder[] = []
    for (const dirent of fs.readdirSync(libraryPath, { withFileTypes: true })) {
      if (!dirent.isDirectory() || isTransitional(dirent.name)) continue
      const root = path.join(libraryPath, dirent.name)
      const entry = this.resolveBuildEntry(root)
      if (entry) {
        folders.push({
          name: dirent.name,
          root,
          entry: entry.path,
          kind: entry.kind,
          ...readMarker(root)
        })
      }
    }
    return folders
  }

  // Every .exe of the installed games: legacy installs are recognised by theirs.
  public async findInstalledExecutables(): Promise<string[]> {
    await this.swaps
    const roots = [this.getLibraryPath(), path.join(app.getPath('documents'), 'My Games')]
    return roots
      .filter((root) => fs.existsSync(root))
      .flatMap((root) =>
        this.searchForExecutablesRecursive(root).filter(
          (file) => !isTransitional(path.relative(root, file).split(path.sep)[0])
        )
      )
  }

  // The index.html a browser-style build starts from. Engines nest their export
  // as often as not (Vite emits dist/, Unity WebGL and Godot their own folders),
  // and a build can contain several html files, so the shallowest index.html
  // wins: it is the page that pulls in everything below it.
  public findEntryPointHtml(dir: string, depth = 0): { path: string; depth: number } | null {
    let best: { path: string; depth: number } | null = null
    try {
      for (const file of fs.readdirSync(dir)) {
        const filePath = path.join(dir, file)
        try {
          if (fs.statSync(filePath).isDirectory()) {
            const nested = this.findEntryPointHtml(filePath, depth + 1)
            if (nested && (!best || nested.depth < best.depth)) {
              best = nested
            }
          } else if (file.toLowerCase() === 'index.html') {
            // Nothing above this level can be shallower — stop descending here.
            return { path: filePath, depth }
          }
        } catch (err) {
          console.error(`Error accessing ${filePath}:`, err)
        }
      }
    } catch (err) {
      console.error(`Error reading directory ${dir}:`, err)
    }
    return best
  }

  public searchForExecutablesRecursive(dir: string, fileList: string[] = []): string[] {
    try {
      const files = fs.readdirSync(dir)

      files.forEach((file: string) => {
        const filePath = path.join(dir, file)
        try {
          if (fs.statSync(filePath).isDirectory()) {
            this.searchForExecutablesRecursive(filePath, fileList)
          } else if (file.toLowerCase().endsWith('.exe')) {
            fileList.push(filePath)
          }
        } catch (err) {
          console.error(`Error accessing ${filePath}:`, err)
        }
      })
      return fileList
    } catch (err) {
      console.error(`Error reading directory ${dir}:`, err)
      return fileList
    }
  }

  public async uninstallGame(game_id: number, uninstallerPath: string): Promise<any> {
    try {
      if (!Number.isInteger(game_id) || game_id <= 0 || typeof uninstallerPath !== 'string') {
        return { success: false, error: 'Invalid uninstall request' }
      }

      if (!this.isInsideLibrary(uninstallerPath)) {
        return { success: false, error: 'Uninstall target is outside the games library' }
      }

      // Zip builds have no Inno Setup uninstaller, so the caller passes either
      // the extracted folder itself or a file inside it; both mean "delete that
      // folder". Only an existing FILE is treated as a real uninstaller to run.
      const existsAsDirectory =
        fs.existsSync(uninstallerPath) && fs.statSync(uninstallerPath).isDirectory()
      if (belongsToAnother(existsAsDirectory ? uninstallerPath : path.dirname(uninstallerPath), game_id)) {
        return { success: false, error: 'That folder holds another game' }
      }

      console.log('Uninstalling game:', game_id, 'using uninstaller:', uninstallerPath)

      if (existsAsDirectory) {
        console.log('Uninstall target is a folder, deleting it:', uninstallerPath)
        fs.rmSync(uninstallerPath, { recursive: true, force: true })
        return { success: true, message: 'Game uninstalled successfully' }
      }

      if (!fs.existsSync(uninstallerPath)) {
        // Standalone exe or a path that has already gone — fall back to the
        // folder that contained it.
        const gameDir = path.dirname(uninstallerPath)
        console.log('No uninstaller found, deleting game folder:', gameDir)
        if (!fs.existsSync(gameDir)) {
          return { success: false, error: 'Game folder not found at: ' + gameDir }
        }
        // A file sitting directly in a library root would make that root the
        // folder to delete.
        if (!this.isInsideLibrary(gameDir)) {
          return { success: false, error: 'Uninstall target is outside the games library' }
        }
        fs.rmSync(gameDir, { recursive: true, force: true })
        return { success: true, message: 'Game uninstalled successfully' }
      }

      const command = `"${uninstallerPath}" /SILENT`
      console.log('Executing uninstall command:', command)

      return new Promise((resolve) => {
        exec(command, (err, stdout, stderr) => {
          if (err) {
            console.error('Uninstall error:', err.message)
            console.error('Stderr:', stderr)
            resolve({
              success: false,
              error: err.message
            })
          } else {
            console.log('Uninstall completed successfully')
            console.log('Stdout:', stdout)
            resolve({
              success: true,
              message: 'Game uninstalled successfully'
            })
          }
        })
      })
    } catch (error) {
      return { success: false, error: String(error) }
    }
  }
}
