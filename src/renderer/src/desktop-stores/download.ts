import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import useGameRoutes, { type LocalGame } from './gameRoutes'

export type InstallPhase = 'downloading' | 'installing'

export interface InstallFailure {
  gameId: number
  gameName: string
  stage: 'download' | 'install'
  /** Picks the message for the player: install_problem_<reason>. */
  reason: string
  error: string
}

// Downloads and installs in progress. It lives as long as the window, so a
// library card created again (the player left and came back) still knows its
// game is downloading, and an install that ends elsewhere is still recorded.
const useDownloadStore = defineStore('download', () => {
  /** What each game is doing, by game id; absent when nothing. */
  const phases = ref<Record<number, InstallPhase>>({})
  const failure = ref<InstallFailure | null>(null)
  const lastInstalled = ref<LocalGame | null>(null)

  // The progress bar follows the last download started.
  const downloadingGameId = ref(0)
  const downloadingGameName = ref('')
  const downloadProgress = ref(0)
  const isDownloading = computed(() => phases.value[downloadingGameId.value] === 'downloading')

  function setupDownloadListeners() {
    // Clear any existing listeners first
    cleanupDownloadListeners()

    window.electronAPI.onDownloadStarted((data) => {
      console.log('Download started:', data)
      phases.value[data.gameId] = 'downloading'
      downloadingGameId.value = data.gameId
      downloadingGameName.value = data.gameName
      downloadProgress.value = 0
    })

    window.electronAPI.onDownloadProgress((data) => {
      if (data.gameId === downloadingGameId.value) {
        downloadProgress.value = data.progress
      }
    })

    window.electronAPI.onInstallStarted((data) => {
      console.log('Install started:', data)
      phases.value[data.gameId] = 'installing'
    })

    window.electronAPI.onInstallComplete((data) => {
      console.log('Install complete:', data)
      delete phases.value[data.gameId]
      const installed: LocalGame = {
        gameId: data.gameId,
        route: data.installPath,
        kind: data.kind,
        root: data.installRoot,
        buildKey: data.buildKey
      }
      useGameRoutes().recordInstalledGame(installed)
      lastInstalled.value = installed
    })

    // Whatever was installed before is still there: the card goes back to
    // offering the update (or the download), and the player is told why.
    window.electronAPI.onInstallFailed((data) => {
      console.error('Install failed:', data)
      delete phases.value[data.gameId]
      failure.value = data
    })
  }

  function cleanupDownloadListeners() {
    try {
      window.electronAPI.removeAllListeners('download-started')
      window.electronAPI.removeAllListeners('download-progress')
      window.electronAPI.removeAllListeners('install-started')
      window.electronAPI.removeAllListeners('install-complete')
      window.electronAPI.removeAllListeners('install-failed')
    } catch (error) {
      console.error('Error cleaning up download listeners:', error)
    }
  }

  return {
    phases,
    failure,
    lastInstalled,
    isDownloading,
    downloadProgress,
    downloadingGameName,
    downloadingGameId,
    setupDownloadListeners,
    cleanupDownloadListeners
  }
})

export default useDownloadStore
