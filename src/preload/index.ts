import { contextBridge, ipcRenderer } from 'electron'
import { electronAPI } from '@electron-toolkit/preload'

// Custom APIs for renderer
const api = {}

// Use `contextBridge` APIs to expose Electron APIs to
// renderer only if context isolation is enabled, otherwise
// just add to the DOM global.
if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI)
    contextBridge.exposeInMainWorld('api', api)
    contextBridge.exposeInMainWorld('electronAPI', {
      seleccionarArchivo: () => ipcRenderer.invoke('seleccionar-archivo'),
      seleccionarCarpeta: () => ipcRenderer.invoke('seleccionar-carpeta'),
      playGame: (appData) => ipcRenderer.invoke('play-game', appData),
      downloadGame: (appData) => ipcRenderer.invoke('download-game', appData),
      uninstallGame: (appData) => ipcRenderer.invoke('uninstall-game', appData),
      playLocalGame: (appData) => ipcRenderer.invoke('play-local-game', appData),
      endGameSession: (reason?: string) => ipcRenderer.invoke('end-game-session', reason),
      reportEvent: (event) => ipcRenderer.invoke('report-event', event),
      getLogTail: () => ipcRenderer.invoke('get-log-tail'),
      isGameRunning: (gameId) => ipcRenderer.invoke('is-game-running', gameId),
      windowMinimize: () => ipcRenderer.invoke('window-minimize'),
      windowMaximizeToggle: () => ipcRenderer.invoke('window-maximize-toggle'),
      windowClose: () => ipcRenderer.invoke('window-close'),
      windowIsMaximized: () => ipcRenderer.invoke('window-is-maximized'),
      onWindowMaximized: (callback) => {
        ipcRenderer.on('window-maximized', () => callback(true))
        ipcRenderer.on('window-unmaximized', () => callback(false))
      },
      searchExeFiles: (baseDir) => ipcRenderer.invoke('search-exe-files', baseDir),
      listLibraryFolders: () => ipcRenderer.invoke('list-library-folders'),
      apiRequest: (options) => ipcRenderer.invoke('api-request', options),
      getUpdateState: () => ipcRenderer.invoke('get-update-state'),
      checkUpdates: () => ipcRenderer.invoke('check-updates'),
      downloadUpdate: () => ipcRenderer.invoke('download-update'),
      getVersion: () => ipcRenderer.invoke('get-version'),
      onDeepLinkUrl: (callback) => {
        ipcRenderer.on('deep-link-url', (_event, url) => callback(url))
      },
      onUpdateState: (callback) => {
        ipcRenderer.on('update-state', (_event, state) => callback(state))
      },
      applyUpdate: () => ipcRenderer.invoke('apply-update'),
      onDownloadStarted: (callback) => {
        ipcRenderer.on('download-started', (_event, ...args) => callback(...args))
      },
      onDownloadProgress: (callback) => {
        ipcRenderer.on('download-progress', (_event, ...args) => callback(...args))
      },
      onDownloadComplete: (callback) => {
        ipcRenderer.on('download-complete', (_event, ...args) => callback(...args))
      },
      onDownloadError: (callback) => {
        ipcRenderer.on('download-error', (_event, ...args) => callback(...args))
      },
      onInstallStarted: (callback) => {
        ipcRenderer.on('install-started', (_event, ...args) => callback(...args))
      },
      onInstallError: (callback) => {
        ipcRenderer.on('install-error', (_event, ...args) => callback(...args))
      },
      onInstallComplete: (callback) => {
        ipcRenderer.on('install-complete', (_event, ...args) => callback(...args))
      },
      onGameStarted: (callback) => {
        ipcRenderer.on('game-started', (_event, ...args) => callback(...args))
      },
      onGameStopped: (callback) => {
        ipcRenderer.on('game-stopped', (_event, ...args) => callback(...args))
      },
      onGameLaunchProblem: (callback) => {
        ipcRenderer.on('game-launch-problem', (_event, ...args) => callback(...args))
      },
      removeAllListeners: (channel) => {
        if (
          [
            'download-started',
            'download-progress',
            'download-complete',
            'download-error',
            'install-started',
            'install-error',
            'install-complete',
            'game-started',
            'game-stopped',
            'game-launch-problem'
          ].includes(channel)
        ) {
          ipcRenderer.removeAllListeners(channel)
        }
      }
    })
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in dts)
  window.electron = electronAPI
  // @ts-ignore (define in dts)
  window.api = api
  // @ts-ignore (define in dts)
  window.electronAPI = {
    seleccionarArchivo: () => ipcRenderer.invoke('seleccionar-archivo'),
    seleccionarCarpeta: () => ipcRenderer.invoke('seleccionar-carpeta'),
    playGame: (appData) => ipcRenderer.invoke('play-game', appData),
    downloadGame: (appData) => ipcRenderer.invoke('download-game', appData),
    uninstallGame: (appData) => ipcRenderer.invoke('uninstall-game', appData),
    playLocalGame: (appData) => ipcRenderer.invoke('play-local-game', appData),
    endGameSession: (reason?: string) => ipcRenderer.invoke('end-game-session', reason),
    reportEvent: (event) => ipcRenderer.invoke('report-event', event),
    getLogTail: () => ipcRenderer.invoke('get-log-tail'),
    isGameRunning: (gameId) => ipcRenderer.invoke('is-game-running', gameId),
    windowMinimize: () => ipcRenderer.invoke('window-minimize'),
    windowMaximizeToggle: () => ipcRenderer.invoke('window-maximize-toggle'),
    windowClose: () => ipcRenderer.invoke('window-close'),
    windowIsMaximized: () => ipcRenderer.invoke('window-is-maximized'),
    onWindowMaximized: (callback) => {
      ipcRenderer.on('window-maximized', () => callback(true))
      ipcRenderer.on('window-unmaximized', () => callback(false))
    },
    searchExeFiles: (baseDir) => ipcRenderer.invoke('search-exe-files', baseDir),
    listLibraryFolders: () => ipcRenderer.invoke('list-library-folders'),
    apiRequest: (options) => ipcRenderer.invoke('api-request', options),
    getUpdateState: () => ipcRenderer.invoke('get-update-state'),
    checkUpdates: () => ipcRenderer.invoke('check-updates'),
    downloadUpdate: () => ipcRenderer.invoke('download-update'),
    getVersion: () => ipcRenderer.invoke('get-version'), // Added proper method to get version
    onDeepLinkUrl: (callback) => {
      ipcRenderer.on('deep-link-url', (_event, url) => callback(url))
    },
    onUpdateState: (callback) => {
      ipcRenderer.on('update-state', (_event, state) => callback(state))
    },
    applyUpdate: () => ipcRenderer.invoke('apply-update'),
    onDownloadStarted: (callback) => {
      ipcRenderer.on('download-started', (_event, ...args) => callback(...args))
    },
    onDownloadProgress: (callback) => {
      ipcRenderer.on('download-progress', (_event, ...args) => callback(...args))
    },
    onDownloadComplete: (callback) => {
      ipcRenderer.on('download-complete', (_event, ...args) => callback(...args))
    },
    onDownloadError: (callback) => {
      ipcRenderer.on('download-error', (_event, ...args) => callback(...args))
    },
    onInstallStarted: (callback) => {
      ipcRenderer.on('install-started', (_event, ...args) => callback(...args))
    },
    onInstallError: (callback) => {
      ipcRenderer.on('install-error', (_event, ...args) => callback(...args))
    },
    onInstallComplete: (callback) => {
      ipcRenderer.on('install-complete', (_event, ...args) => callback(...args))
    },
    onGameStarted: (callback) => {
      ipcRenderer.on('game-started', (_event, ...args) => callback(...args))
    },
    onGameStopped: (callback) => {
      ipcRenderer.on('game-stopped', (_event, ...args) => callback(...args))
    },
    onGameLaunchProblem: (callback) => {
      ipcRenderer.on('game-launch-problem', (_event, ...args) => callback(...args))
    },
    removeAllListeners: (channel) => {
      if (
        [
          'download-started',
          'download-progress',
          'download-complete',
          'download-error',
          'install-started',
          'install-error',
          'install-complete',
          'game-started',
          'game-stopped',
          'game-launch-problem'
        ].includes(channel)
      ) {
        ipcRenderer.removeAllListeners(channel)
      }
    }
  }
}
