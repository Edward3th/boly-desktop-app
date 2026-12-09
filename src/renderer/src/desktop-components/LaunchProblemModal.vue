<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import AlertModal from '@/components/AlertModal.vue'
import useDownloadStore from '@/desktop-stores/download'

// Tells the player why a game didn't open or couldn't be installed. The main
// process sends one 'game-launch-problem' or 'install-failed' per failure
// (main/services/LaunchProblemReporter.ts and InstallerService.ts) and has
// already reported it to Boly, so the support team can see it too.

interface Problem {
  /** Whose texts to use: <kind>_title, and <kind>_<code> for the reason. */
  kind: 'launch_problem' | 'install_problem'
  code: string
  gameName?: string
  /** What support asks for: kept short enough to read out over the phone. */
  technical: string
}

const { t, te } = useI18n()
const downloadStore = useDownloadStore()
const problem = ref<Problem | null>(null)
const copied = ref(false)

const title = computed(() =>
  problem.value ? t(`${problem.value.kind}_title`, { game: problem.value.gameName ?? '' }) : ''
)

const reason = computed(() => {
  if (!problem.value) return ''
  const { kind, code } = problem.value
  return t(te(`${kind}_${code}`) ? `${kind}_${code}` : `${kind}_unknown`)
})

function show(shown: Problem): void {
  copied.value = false
  problem.value = shown
}

async function copyDetails(): Promise<void> {
  try {
    await navigator.clipboard.writeText(problem.value?.technical ?? '')
    copied.value = true
    setTimeout(() => (copied.value = false), 2000)
  } catch {
    // Clipboard unavailable: the text stays selectable on screen.
  }
}

onMounted(() => {
  window.electronAPI.onGameLaunchProblem((data) => {
    const parts = [`${data.stage}/${data.code}`, `game ${data.gameId}`]
    if (data.httpStatus !== null) parts.push(`HTTP ${data.httpStatus}`)
    if (data.exitCode !== null) parts.push(`exit ${data.exitCode}`)
    show({
      kind: 'launch_problem',
      code: data.code,
      technical: `${parts.join(' · ')} — ${data.message}`
    })
  })
})

watch(
  () => downloadStore.failure,
  (failure) => {
    if (!failure) return
    show({
      kind: 'install_problem',
      code: failure.reason,
      gameName: failure.gameName,
      technical: `${failure.stage}/${failure.reason} · game ${failure.gameId} — ${failure.error}`
    })
  }
)

onUnmounted(() => {
  window.electronAPI.removeAllListeners('game-launch-problem')
})
</script>

<template>
  <AlertModal class="launch-problem" :show="problem !== null" @close="problem = null">
    <template #header>
      <h3 class="launch-problem-title">{{ title }}</h3>
    </template>
    <template #body>
      <p class="launch-problem-reason">{{ reason }}</p>
      <p class="launch-problem-reported">{{ t('launch_problem_reported') }}</p>
      <div class="launch-problem-technical">
        <span class="launch-problem-label">{{ t('launch_problem_details') }}</span>
        <code>{{ problem?.technical }}</code>
      </div>
    </template>
    <template #footer>
      <button type="button" class="alert-modal-close-button launch-problem-copy" @click="copyDetails">
        {{ copied ? t('launch_problem_copied') : t('launch_problem_copy') }}
      </button>
    </template>
  </AlertModal>
</template>

<style scoped>
.launch-problem :deep(.alert-modal-container) {
  width: min(440px, 90%);
}

.launch-problem-title {
  margin: 0;
}

.launch-problem-reason {
  margin: 0 0 0.75rem;
  line-height: 1.4;
}

.launch-problem-reported {
  margin: 0 0 0.75rem;
  font-size: 0.85rem;
  opacity: 0.75;
}

.launch-problem-technical {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}

.launch-problem-label {
  font-size: 0.7rem;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  opacity: 0.6;
}

.launch-problem-technical code {
  font-size: 0.75rem;
  word-break: break-word;
  user-select: text;
  background: rgba(0, 0, 0, 0.25);
  border-radius: 6px;
  padding: 0.4rem 0.5rem;
}

.launch-problem-copy {
  margin-right: 0.5rem;
  cursor: pointer;
}
</style>
