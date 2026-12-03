import { defineStore } from 'pinia'
import axios from 'axios'
import type { LibraryGameStats, LibraryStatsResponse } from '@/types'

// The API takes at most this many games per request.
const MAX_GAMES_PER_REQUEST = 200

// What the library cards show — play time and an achievement summary — for
// every card in one request (GET /v1/games/library/stats). Each card used to
// ask for its own play time and achievements: two requests per game, about 90
// for a full library, which is what overloads the API when a whole class
// opens the app at once. The views load; the cards only read.
const useLibraryStats = defineStore('libraryStats', {
  state: () => ({
    byGame: {} as Record<number, LibraryGameStats>,
    // Games whose request is still out: their cards show "…".
    pending: {} as Record<number, true>,
    // Bumped by a refresh, so the answer to an older request is dropped.
    generation: 0
  }),
  actions: {
    /**
     * Loads these games' stats. `refresh` (a view opening) forgets everything
     * loaded before, so a play time from an earlier visit or another account
     * never shows; otherwise only games not loaded yet are asked for.
     */
    async load(gameIds: number[], options: { refresh?: boolean } = {}) {
      if (options.refresh) {
        this.byGame = {}
        this.pending = {}
        this.generation++
      }
      const ids = [...new Set(gameIds)].filter((id) => id && !this.byGame[id] && !this.pending[id])
      if (ids.length === 0) return

      const generation = this.generation
      for (const id of ids) this.pending[id] = true
      const chunks: number[][] = []
      for (let i = 0; i < ids.length; i += MAX_GAMES_PER_REQUEST) {
        chunks.push(ids.slice(i, i + MAX_GAMES_PER_REQUEST))
      }

      await Promise.all(
        chunks.map(async (chunk) => {
          try {
            // In the URL itself: the IPC interceptor (main.ts) forwards only
            // the path, so axios `params` would never reach the API.
            const { data } = await axios.get<LibraryStatsResponse>(
              `/v1/games/library/stats?ids=${chunk.join(',')}`
            )
            if (generation !== this.generation) return
            for (const stats of data.games) this.byGame[stats.game_id] = stats
          } catch (error) {
            // The cards then read as nothing recorded, as they did when their
            // own requests failed.
            console.error('Error fetching library stats:', error)
          } finally {
            if (generation === this.generation) for (const id of chunk) delete this.pending[id]
          }
        })
      )
    }
  }
})

export default useLibraryStats
