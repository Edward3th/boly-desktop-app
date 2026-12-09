/* eslint-disable @typescript-eslint/no-require-imports */
import { app, ipcMain, dialog, session } from 'electron'
import { electronApp, optimizer } from '@electron-toolkit/utils'
import { WindowManager } from './services/WindowManager'
import { AuthService } from './services/AuthService'
import { InstallerService } from './services/InstallerService'
import GameService from './services/GameService'
import { UpdaterService } from './services/UpdaterService'
import { LocalGameServer } from './services/LocalGameServer'
import { SharedDeviceService } from './services/SharedDeviceService'
import { LogFile } from './services/LogFile'
import { EventReporter, AppEvent } from './services/EventReporter'
import axios from 'axios'
import fs from 'fs'
import path from 'path'
require('dotenv').config()

// First, so even a failed start leaves a trace in the log file.
LogFile.getInstance().init()
const eventReporter = EventReporter.getInstance()

// Crashes reach the log file and the API's event_log. Listening to
// uncaughtException also replaces Electron's error dialog, which a student
// can't do anything with.
process.on('uncaughtException', (error) => {
  console.error('Uncaught exception in the main process:', error)
  void eventReporter.report({
    category: 'crash',
    code: 'main_uncaught_exception',
    message: `${error.name}: ${error.message}`,
    details: { stack: error.stack?.slice(0, 2000) ?? null }
  })
})
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection in the main process:', reason)
  void eventReporter.report({
    category: 'crash',
    code: 'main_unhandled_rejection',
    message: reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason),
    details: reason instanceof Error ? { stack: reason.stack?.slice(0, 2000) ?? null } : null
  })
})

// Privileges have to be declared before the protocol layer starts, which
// happens on app ready — this cannot move into whenReady().
LocalGameServer.registerScheme()

// Initialize singleton services
const windowManager = WindowManager.getInstance()
const authService = AuthService.getInstance()
const installerService = InstallerService.getInstance()
const gameService = GameService.getInstance()
const updaterService = UpdaterService.getInstance()
const localGameServer = LocalGameServer.getInstance()

// Handle single instance
const gotTheLock = app.requestSingleInstanceLock()
if (!gotTheLock) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    const mainWindow = windowManager.getMainWindow()
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
    } else if (app.isReady()) {
      windowManager.createWindow()
    }
    const deepLinkUrl = argv.find(
      (arg) => arg.startsWith('boly-app://') || arg.startsWith('boly://')
    )
    if (deepLinkUrl) {
      windowManager.send('deep-link-url', deepLinkUrl)
    }
  })
}

// Protocol registration
if (process.defaultApp) {
  if (process.argv.length >= 2) {
    app.setAsDefaultProtocolClient('boly-app', process.execPath, [path.resolve(process.argv[1])])
    app.setAsDefaultProtocolClient('boly', process.execPath, [path.resolve(process.argv[1])])
  }
} else {
  app.setAsDefaultProtocolClient('boly-app')
  app.setAsDefaultProtocolClient('boly')
}

// IPC Handlers
function registerIpcHandlers() {
  // Note: login-with-google removed as requested

  ipcMain.handle('get-version', () => updaterService.getVersion())

  ipcMain.handle('get-current-token', () =>
    windowManager.executeJavaScript('localStorage.getItem("token")')
  )

  ipcMain.handle('close-app', () => app.quit())

  // Custom title-bar window controls
  ipcMain.handle('window-minimize', () => windowManager.getMainWindow()?.minimize())
  ipcMain.handle('window-maximize-toggle', () => {
    const win = windowManager.getMainWindow()
    if (!win) return false
    if (win.isMaximized()) {
      win.unmaximize()
      return false
    }
    win.maximize()
    return true
  })
  ipcMain.handle('window-close', () => windowManager.getMainWindow()?.close())
  ipcMain.handle('window-is-maximized', () => windowManager.getMainWindow()?.isMaximized() ?? false)

  ipcMain.handle('is-game-running', (_event, gameId) => gameService.isActive(gameId))

  ipcMain.handle('get-update-state', () => updaterService.getState())
  ipcMain.handle('check-updates', () => updaterService.checkForUpdates())
  ipcMain.handle('download-update', () => updaterService.downloadUpdate())

  // Installing closes Boly, which would cut off a game in progress.
  ipcMain.handle('apply-update', () => {
    if (gameService.hasActiveSession()) return false
    updaterService.applyUpdate()
    return true
  })

  // API Proxy
  ipcMain.handle('api-request', async (_event, options) => {
    try {
      const { method, path, data, headers } = options
      // @ts-ignore
      const apiBaseUrl = import.meta.env.VITE_APP_API_URL
      const url = `${apiBaseUrl}${path}`
      // The API answers within 30 s (its function limit), so a request still
      // open after 45 s is stuck on the network: fail it instead of leaving
      // the window waiting. It comes back as an error with no status, which
      // the window treats as a network problem, not a rejected session.
      const response = await axios({ url, method, data, headers, timeout: 45 * 1000 })
      return response.data
    } catch (error: any) {
      console.error('API request error:', error)
      return {
        error: true,
        status: error.response?.status,
        message: error.message,
        data: error.response?.data
      }
    }
  })

  ipcMain.handle('search-exe-files', async (_event, baseDir) => {
    try {
      if (baseDir) {
        if (!fs.existsSync(baseDir)) return { error: `Directory does not exist: ${baseDir}` }
        return { files: installerService.searchForExecutablesRecursive(baseDir) }
      }
      return { files: await installerService.findInstalledExecutables() }
    } catch (error) {
      console.error('Error searching for executable files:', error)
      return { error: (error as Error).message }
    }
  })

  ipcMain.handle('list-library-folders', async () => {
    try {
      return { folders: await installerService.listLibraryFolders() }
    } catch (error) {
      console.error('Error listing library folders:', error)
      return { error: (error as Error).message }
    }
  })

  ipcMain.handle('seleccionar-archivo', async () => {
    try {
      const result = await dialog.showOpenDialog({ properties: ['openFile'] })
      return result.filePaths[0]
    } catch (error) {
      console.error('Error selecting file:', error)
      return null
    }
  })

  ipcMain.handle('seleccionar-carpeta', async () => {
    const result = await dialog.showOpenDialog({ properties: ['openDirectory'] })
    return result.filePaths[0]
  })

  // A game's folder has one use at a time: it isn't replaced or deleted while
  // the game is open, nor opened while it's being replaced.
  ipcMain.handle('download-game', async (_event, appData) => {
    const { game_id, token, gameName, build_id, buildKey, previousRoot } = appData
    if (gameService.isActive(game_id)) return { success: false, error: 'The game is open' }
    return installerService.downloadGame({
      game_id,
      token,
      gameName,
      build_id,
      buildKey: typeof buildKey === 'string' ? buildKey : undefined,
      previousRoot: typeof previousRoot === 'string' ? previousRoot : undefined
    })
  })

  ipcMain.handle('play-game', async (_event, appData) => {
    console.log('Play game event triggered')
    if (installerService.isBusy(appData.game_id)) return { error: 'The game is being installed' }
    return gameService.playGame(appData)
  })

  ipcMain.handle('uninstall-game', async (_event, appData) => {
    if (gameService.isActive(appData.game_id) || installerService.isBusy(appData.game_id)) {
      return { success: false, error: 'The game is open or being installed' }
    }
    localGameServer.unregister(appData.game_id)
    return installerService.uninstallGame(appData.game_id, appData.uninstallerPath)
  })

  // Opens an installed browser-style build in its own window, the same way
  // play-game opens a native .exe in its own process. The renderer owns the
  // install registry, so it supplies the paths; LocalGameServer validates
  // them against the real games library before anything is served.
  ipcMain.handle('play-local-game', async (_event, appData) => {
    if (installerService.isBusy(appData.game_id)) return { error: 'The game is being installed' }
    return gameService.playLocalGame(appData)
  })

  // Signing out closes whatever game is open, so the next person to use this
  // PC can't keep playing (and earning achievements) on the previous account.
  // The renderer calls it before the logout request, while the token can
  // still record the final playtime.
  ipcMain.handle('end-game-session', async (_event, reason?: string) => {
    const why = typeof reason === 'string' ? reason : 'ended_from_app'
    await gameService.cleanupActiveGameSession(why)
    await gameService.cleanupActiveLocalGameSession(why)
  })

  // The window reports its own events (sign-outs, its errors). It sends the
  // token it had, because a sign-out event is sent after the token is gone.
  ipcMain.handle('report-event', (_event, payload: AppEvent & { token?: string | null }) => {
    if (!payload || typeof payload !== 'object') return
    const { token, ...event } = payload
    return eventReporter.report(event, typeof token === 'string' ? token : null)
  })

  // The end of the log file, for "Reportar un problema".
  ipcMain.handle('get-log-tail', () => LogFile.getInstance().tail(200))

  // Test IPC
  ipcMain.on('ping', () => console.log('pong'))
}

// App Lifecycle
app.whenReady().then(() => {
  electronApp.setAppUserModelId('com.electron')

  // Before any window exists, so the first navigation can already resolve
  // boly-game:// requests.
  localGameServer.start()

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
    LogFile.getInstance().attach(window.webContents)
  })

  // @ts-ignore
  eventReporter.init(import.meta.env.VITE_APP_API_URL || '')

  // The window or a helper process (GPU, network) dying: the student sees a
  // blank window or a frozen app.
  app.on('render-process-gone', (_event, _contents, details) => {
    console.error('Window process gone:', details)
    void eventReporter.report(
      {
        category: 'crash',
        code: 'window_process_gone',
        message: `${details.reason} (exit code ${details.exitCode})`,
        details: { reason: details.reason, exit_code: details.exitCode }
      },
      null
    )
  })
  app.on('child-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit') return
    console.error('Helper process gone:', details)
    void eventReporter.report({
      category: 'crash',
      code: 'helper_process_gone',
      message: `${details.type} ${details.reason} (exit code ${details.exitCode})`,
      details: { type: details.type, reason: details.reason, exit_code: details.exitCode, name: details.name ?? null }
    })
  })

  // Not in a second instance, about to quit: the first may be installing a game.
  if (gotTheLock) {
    try {
      installerService.prepareLibrary()
    } catch (error) {
      console.error('Could not tidy up the games library:', error)
    }
  }

  // Register Handlers
  registerIpcHandlers()
  // Shared-computer mode: profiles and inactivity sign-out (needs app ready).
  SharedDeviceService.getInstance().init()

  // Create Window
  windowManager.createWindow()

  // Intercept requests to YouTube to fix playback errors (152, 153 etc)
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ['*://*.youtube.com/*', '*://*.youtube-nocookie.com/*'] },
    (details, callback) => {
      // Set Referer to allow restricted videos
      // detailed explanation: 'https://www.youtube.com/' can cause "embedder.identity.denied"
      // because the player detects it's an embed but the referer claims it's the main site.
      // Using a generic trusted domain like google.com or a valid localhost often works better.
      details.requestHeaders['Referer'] = 'https://www.google.com/'

      // Spoof User-Agent to remove "Electron/" which is often blocked or restricted
      details.requestHeaders['User-Agent'] =
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

      // Error 152 Fix: Do NOT spoof Origin as youtube.com.
      // The mismatch between the header and the actual window location triggers the error.
      // Removing the Origin header entirely is often the most compatible approach for Electron.
      if (details.requestHeaders['Origin']) {
        delete details.requestHeaders['Origin']
      }

      // Add Sec-Fetch headers to simulate a legitimate embedded request
      // These help the server validate the "identity" of the requester
      details.requestHeaders['Sec-Fetch-Dest'] = 'iframe'
      details.requestHeaders['Sec-Fetch-Mode'] = 'navigate'
      details.requestHeaders['Sec-Fetch-Site'] = 'cross-site'

      callback({ cancel: false, requestHeaders: details.requestHeaders })
    }
  )

  // Initial version check
  try {
    const win = windowManager.getMainWindow()
    if (win) {
      const version = updaterService.getVersion()
      console.log('Current version:', version)
      win.webContents.send('get-version', version)
    }
  } catch (error) {
    console.error('Error in update setup:', error)
  }

  updaterService.checkForUpdates()

  // Listen for session invalidation to cleanup games
  authService.on('session-invalidated', async () => {
    console.log('Session invalidated event received. Cleaning up games.')
    await gameService.cleanupActiveGameSession('session_invalidated')
    await gameService.cleanupActiveLocalGameSession('session_invalidated')
  })

  const win = windowManager.getMainWindow()
  if (win) {
    win.on('ready-to-show', () => {
      authService.startSessionMonitoring()
    })
  }
})

app.on('open-url', (event, url) => {
  event.preventDefault()
  if (url.startsWith('boly-app://') || url.startsWith('boly://')) {
    const win = windowManager.getMainWindow()
    if (win && !win.isDestroyed()) {
      windowManager.send('deep-link-url', url)
    } else {
      process.env.PENDING_DEEP_LINK_URL = url
    }
  }
})

// The open game closes with Boly, after saving. One that can't be closed (it
// runs as administrator) doesn't keep Boly from quitting.
let gamesClosed = false
async function closeOpenGame(): Promise<void> {
  try {
    await gameService.cleanupActiveGameSession('app_closed')
  } catch (error) {
    console.error('The open game did not close:', error)
  }
  await gameService.cleanupActiveLocalGameSession('app_closed')
  gamesClosed = true
}

app.on('window-all-closed', async () => {
  console.log('Main window closed, cleaning up active game sessions...')
  await closeOpenGame()
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('before-quit', async (event) => {
  if (gameService.hasActiveSession() && !gamesClosed) {
    console.log('App quitting with active game session, cleaning up...')
    event.preventDefault()
    await closeOpenGame()

    // Stop session monitoring
    authService.stopSessionMonitoring()

    app.quit()
  } else {
    authService.stopSessionMonitoring()
  }
})
