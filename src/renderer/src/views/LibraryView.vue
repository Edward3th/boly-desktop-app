<script lang="ts" setup>
import LibraryItem from '@/components/games/LibraryItem.vue'
import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useAuth, useUser, useLibraryStats } from '../stores'
import axios from 'axios'
import type { Game } from '@/types'

const auth = useAuth()
const user = useUser()
const libraryStats = useLibraryStats()
const router = useRouter()
const isLoading = ref(true)
const ownedGames = ref<Game[]>([])

// Redirect if not logged in
if (!auth.isLoggedIn) {
  router.back()
}

async function fetchOwnedGames() {
  if (!user.userId) return

  try {
    const response = await axios.get(`/v1/games/user/${user.userId}`)
    if (response.status === 200 && response.data) {
      const gamesList = response.data[0]?.game || []
      console.log('Extracted games list:', gamesList)

      ownedGames.value = gamesList.map((game: Game) => {
        if (!game.banner_url) {
          game.banner_url = 'banner.jpg'
        }
        return game
      })
      // Every card's achievements in one request.
      libraryStats.load(ownedGames.value.map((game) => game.game_id), { refresh: true })
    }
  } catch (error) {
    console.error('Error fetching owned games:', error)
  }
}

onMounted(async () => {
  if (auth.isLoggedIn && user.userId) {
    try {
      // First fetch user data
      const response = await axios.get(`/v1/users/${user.userId}`)
      if (response.status === 200) {
        user.setUser(response.data)
        // Then fetch owned games
        await fetchOwnedGames()
      }
    } catch (error) {
      console.error('Error fetching user data:', error)
    } finally {
      isLoading.value = false
    }
  } else {
    isLoading.value = false
  }
})
</script>

<template>
  <div v-if="isLoading" class="section">
    <div class="main-container">
      <div class="list skeleton-loading">
        <LibraryItem v-for="n in 4" :key="n" :loading="true" :item="{} as any" />
      </div>
    </div>
  </div>
  <div v-else class="section">
    <div class="main-container">
      <div>
        <div class="title-container">
          <h1>{{ $t('user_games', { user: user.username }) }}</h1>
        </div>
      </div>
      <div class="title-container">
        <div class="game-count">{{ $t('all_games') }} ({{ ownedGames.length }})</div>
      </div>
      <div v-if="ownedGames.length > 0" class="list">
        <LibraryItem v-for="item in ownedGames" :key="item.game_id" :item="item" />
      </div>
      <div v-else class="empty-library">
        <p>{{ $t('no_owned_games') }}</p>
        <button class="browse-button" @click="router.push('/games')">
          {{ $t('browse_games') }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
h2 {
  font-family: 'Anton', Impact, Haettenschweiler, 'Arial Narrow Bold', sans-serif;
  font-style: italic;
  text-align: left;
  width: 100%;
}

.title-container {
  display: flex;
  flex-direction: row;
  justify-content: center;
  align-items: center;
}

.title-container h1 {
  font-family: 'Anton', Impact, Haettenschweiler, 'Arial Narrow Bold', sans-serif;
  font-style: italic;
  text-align: center;
  width: 100%;
  margin-bottom: 10px;
}

.game-count {
  text-align: center;
  width: 300px;
  font-family: 'Anton', Impact, Haettenschweiler, 'Arial Narrow Bold', sans-serif;
  padding: 2px 40px;
  border-radius: 5px;
  background-color: var(--boly-button-pink);
}

.list {
  flex: 1;
  display: flex;
  justify-content: center;
  gap: 55px;
  flex-wrap: wrap;
  padding: 40px;
}

.empty-library {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2rem;
  padding: 4rem;
  text-align: center;
}

.empty-library p {
  font-size: 1.2rem;
  color: var(--color-text);
  opacity: 0.8;
}

.browse-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0.75rem 2rem;
  border: none;
  border-radius: 5px;
  background-color: var(--boly-button-pink);
  color: white;
  font-family: 'Anton', Impact, sans-serif;
  font-style: italic;
  font-size: 1.1rem;
  cursor: pointer;
  transition: opacity 0.2s;
}

.browse-button:hover {
  opacity: 0.9;
}
</style>
