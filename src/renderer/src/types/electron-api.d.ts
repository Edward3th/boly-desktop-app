type AppUpdateState = {
  status: 'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'ready' | 'error'
  version?: string
  percent?: number
  bytesPerSecond?: number
}

// filepath: c:\Users\tiago\Documents\BolyDesk0\Boly\src\renderer\src\types\electron-api.d.ts
/**
 * Type definitions for Electron API
 */
interface ElectronAPIExtended {
  seleccionarArchivo: () => Promise<string>
  seleccionarCarpeta: () => Promise<string>
  playGame: (appData: {
    game_id: number
    appPath: string
    token: string
  }) => Promise<{ success?: boolean; pid?: number; error?: string; reported?: boolean }>
  uninstallGame: (appData: {
    game_id: number
    uninstallerPath: string
  }) => Promise<{ success: boolean; message?: string; error?: string }>
  /**
   * Opens an installed browser-style build in its own window — the same
   * shape as playGame, but for a build with no executable to spawn. Paths
   * are validated in the main process against the real games library before
   * anything becomes servable.
   */
  playLocalGame: (appData: {
    game_id: number
    root: string
    entryPath: string
    token: string
    gameName?: string
  }) => Promise<{ success?: boolean; error?: string; reported?: boolean }>
  /** Closes the open game (native or browser-style) and records its final playtime. */
  endGameSession: (reason?: string) => Promise<void>
  // Sends an event to the API's event_log (see EventReporter in the main process).
  reportEvent: (event: {
    category: string
    code: string
    severity?: 'info' | 'warning' | 'error'
    message?: string | null
    details?: Record<string, unknown> | null
    gameId?: number | null
    httpStatus?: number | null
    requestId?: string | null
    token?: string | null
  }) => Promise<void>
  getLogTail: () => Promise<string>
  isGameRunning: (gameId: number) => Promise<boolean>
  /**
   * buildKey is recorded in the install folder; previousRoot is the folder of
   * the build being replaced, deleted once the new one is in place.
   */
  downloadGame: (appData: {
    game_id: number
    token: string
    gameName: string
    build_id?: number
    buildKey?: string
    previousRoot?: string
  }) => Promise<{ success: boolean; error?: string }>

  // Custom title-bar window controls
  windowMinimize: () => Promise<void>
  windowMaximizeToggle: () => Promise<boolean>
  windowClose: () => Promise<void>
  windowIsMaximized: () => Promise<boolean>
  onWindowMaximized: (callback: (isMaximized: boolean) => void) => void
  searchExeFiles: (baseDir?: string) => Promise<{ files?: string[]; error?: string }>
  /**
   * Each game folder in the library with what launching it means (its .exe,
   * or its index.html) — how the library tells which installs are on disk.
   * gameId and buildKey are absent in folders from before they were recorded.
   */
  listLibraryFolders: () => Promise<{
    folders?: {
      name: string
      root: string
      entry: string
      kind: 'exe' | 'html'
      gameId?: number
      buildKey?: string
    }[]
    error?: string
  }>
  getUpdateState: () => Promise<AppUpdateState>
  onUpdateState: (callback: (state: AppUpdateState) => void) => void
  checkUpdates: () => Promise<void>
  downloadUpdate: () => Promise<void>
  // False when a game is running: installing would close it.
  applyUpdate: () => Promise<boolean>
  getVersion: () => Promise<string>

  // Download event listeners
  onDownloadStarted: (callback: (data: { gameId: number; gameName: string }) => void) => void
  onDownloadProgress: (
    callback: (data: {
      gameId: number
      progress: number
      downloaded: number
      total: number
    }) => void
  ) => void
  onInstallStarted: (callback: (data: { gameId: number }) => void) => void
  onInstallComplete: (
    callback: (data: {
      gameId: number
      /** What launching needs: the .exe, or the build's index.html. */
      installPath: string
      /** Folder the build was extracted into; what uninstalling deletes. */
      installRoot: string
      kind: 'exe' | 'html'
      buildKey?: string
    }) => void
  ) => void
  /** The download or the install failed. What was installed before is untouched. */
  onInstallFailed: (
    callback: (data: {
      gameId: number
      gameName: string
      stage: 'download' | 'install'
      /** Picks the message for the player: install_problem_<reason>. */
      reason: string
      error: string
    }) => void
  ) => void
  onGameStarted: (callback: (data: { gameId: number; pid: number }) => void) => void
  onGameStopped: (callback: (data: { gameId: number }) => void) => void
  /** A game didn't open (see main/services/LaunchProblemReporter.ts). */
  onGameLaunchProblem: (
    callback: (data: {
      gameId: number
      code: string
      stage: string
      message: string
      httpStatus: number | null
      exitCode: number | null
    }) => void
  ) => void

  // Cleanup listeners
  removeAllListeners: (channel: string) => void
}

interface Window {
  electronAPI: ElectronAPIExtended
}
