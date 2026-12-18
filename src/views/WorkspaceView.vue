<script setup>
import { ref, onMounted, onBeforeUnmount } from 'vue'
import { useRouter } from 'vue-router'
import { useAuthStore } from '../stores/authStore'
import { getAllProjects, getManuscript, getProjectCover } from '../services/dbService'
import { seedSampleStory } from '../services/seedSampleStory'
import { editedAgo } from '../utils/relativeTime'
import { useWritingStats } from '../composables/useWritingStats'
import WritingStatsPanel from '../components/workspace/WritingStatsPanel.vue'
import Sparkline from '../components/workspace/Sparkline.vue'
import BaseButton from '../components/ui/BaseButton.vue'
import BaseIcon from '../components/shared/BaseIcon.vue'
import EmptyState from '../components/shared/EmptyState.vue'
import ImportNovelModal from '../components/import/ImportNovelModal.vue'
import NewProjectDialog from '../components/layout/NewProjectDialog.vue'
import { onNimiLibraryChange } from '../services/nimi/nimiSession'

const router = useRouter()
const auth = useAuthStore()

const projects = ref([])
const loading = ref(true)
const showCreate = ref(false)
const showImportNovel = ref(false)
const seedingSample = ref(false)
const coverUrls = ref({})
let stopLibraryListener = null

function revokeCoverUrls() {
  for (const url of Object.values(coverUrls.value)) {
    if (typeof url === 'string' && url.startsWith('blob:')) URL.revokeObjectURL(url)
  }
  coverUrls.value = {}
}

onBeforeUnmount(() => {
  revokeCoverUrls()
  stopLibraryListener?.()
})

const {
  load: loadWritingStats,
  buildGrid,
  seriesFor,
  wordsThisWeek,
  streaks,
  activeDays,
  bestDay,
  bestWeekday,
  totalWordsWritten
} = useWritingStats()

const heatmapColumns = ref([])

async function refreshProjects() {
  loading.value = true
  try {
    // Single-user local/Nimi library: show every project in the currently isolated DB
    // (`versatile-guest` or `versatile-account-<hash>`).
    const raw = await getAllProjects()
    revokeCoverUrls()
    const nextCoverUrls = {}
    projects.value = await Promise.all(
      raw.map(async (p) => {
        const [manuscript, cover] = await Promise.all([getManuscript(p.id), getProjectCover(p.id)])
        const lastEdited =
          [p.updatedAt, manuscript?.updatedAt].filter(Boolean).sort().at(-1) || p.updatedAt
        const wordCount = typeof p.wordCount === 'number' ? p.wordCount : manuscript?.wordCount || 0
        if (cover?.blob instanceof Blob) nextCoverUrls[p.id] = URL.createObjectURL(cover.blob)
        return { ...p, wordCount, updatedAt: lastEdited }
      })
    )
    coverUrls.value = nextCoverUrls

    const startFrom = Object.fromEntries(
      projects.value
        .filter((p) => p.source === 'import' || typeof p.importedWords === 'number')
        .map((p) => [String(p.id), typeof p.importedWords === 'number' ? p.importedWords : 'first'])
    )
    await loadWritingStats(
      projects.value.map((p) => p.id),
      startFrom
    )
    heatmapColumns.value = buildGrid(26)
  } finally {
    loading.value = false
  }
}

onMounted(async () => {
  await refreshProjects()
  stopLibraryListener = onNimiLibraryChange(() => {
    void refreshProjects()
  })
})

function formatWords(count) {
  if (!count) return 'Empty draft'
  return `${count.toLocaleString()} ${count === 1 ? 'word' : 'words'}`
}

function openProject(projectId) {
  router.push(`/editor/${projectId}`)
}

async function openSample() {
  seedingSample.value = true
  try {
    const { projectId } = await seedSampleStory(auth.localUser?.id ?? null)
    openProject(projectId)
  } finally {
    seedingSample.value = false
  }
}
</script>

<template>
  <!-- Manuscript Mono · projects as a manuscript index: hairline-ruled rows, no glass/glow. -->
  <div class="min-h-dvh bg-manuscript text-text-primary overflow-y-auto">
    <header
      class="h-14 border-b border-border-subtle flex items-center justify-between gap-4 px-6 lg:px-8"
    >
      <div class="flex items-center gap-4">
        <span class="font-manuscript text-sm uppercase tracking-[0.2em] text-text-primary">
          Versatile
        </span>
      </div>
      <div class="flex items-center gap-3">
        <span class="text-text-secondary text-xs hidden sm:inline">
          {{ auth.activeDisplayName }}
        </span>
      </div>
    </header>

    <main class="max-w-3xl mx-auto px-6 lg:px-8 py-10 animate-fade-in">
      <div class="flex items-end justify-between mb-8">
        <div>
          <h1 class="type-display text-base text-text-primary">Your projects</h1>
          <p class="text-sm text-text-secondary mt-1">
            {{
              projects.length
                ? 'Pick up where you left off.'
                : 'Start a project, or open the sample to see the tools on a real draft.'
            }}
          </p>
        </div>
        <div class="flex items-center gap-2">
          <BaseButton
            variant="ghost"
            size="lg"
            icon="book-open"
            data-test="import-novel"
            @click="showImportNovel = true"
          >
            Import a novel
          </BaseButton>
          <BaseButton variant="primary" size="lg" icon="plus" @click="showCreate = true">
            New
          </BaseButton>
        </div>
      </div>

      <WritingStatsPanel
        v-if="!loading && projects.length > 0"
        class="mb-8"
        :columns="heatmapColumns"
        :words-this-week="wordsThisWeek"
        :streaks="streaks"
        :active-days="activeDays"
        :best-day="bestDay"
        :best-weekday="bestWeekday"
        :total-words-written="totalWordsWritten"
      />

      <div
        v-if="loading"
        class="flex flex-col items-center justify-center py-20 text-text-secondary gap-3"
      >
        <svg class="animate-spin h-6 w-6 text-accent" viewBox="0 0 24 24" fill="none">
          <circle
            class="opacity-25"
            cx="12"
            cy="12"
            r="10"
            stroke="currentColor"
            stroke-width="4"
          />
          <path
            class="opacity-75"
            fill="currentColor"
            d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
          />
        </svg>
        <span class="text-sm">Loading projects…</span>
      </div>

      <EmptyState
        v-else-if="projects.length === 0"
        icon="book-open"
        title="No projects yet"
        description="Create your first project and begin writing — or open the sample story: two chapters, a small story bible, every panel with something to show."
        action-label="Create project"
        class="border-t border-border-subtle"
        @action="showCreate = true"
      >
        <BaseButton
          variant="ghost"
          size="sm"
          icon="book-marked"
          custom-class="mt-3"
          :loading="seedingSample"
          :disabled="seedingSample"
          data-test="open-sample"
          @click="openSample"
        >
          Open the sample story
        </BaseButton>
        <BaseButton
          variant="ghost"
          size="sm"
          icon="book-open"
          custom-class="mt-1"
          data-test="import-novel-empty"
          @click="showImportNovel = true"
        >
          Import a novel you have already written
        </BaseButton>
      </EmptyState>

      <div v-else class="border-t border-border-subtle">
        <BaseButton
          v-for="project in projects"
          :key="project.id"
          variant="ghost"
          size="lg"
          custom-class="group w-full flex items-start gap-3 border-b border-border-subtle px-2 py-4 text-left"
          @click="openProject(project.id)"
        >
          <span
            class="mt-0.5 w-9 h-12 rounded-sm border border-border-subtle bg-bg-panel overflow-hidden flex items-center justify-center shrink-0"
            aria-hidden="true"
          >
            <img
              v-if="coverUrls[project.id]"
              :src="coverUrls[project.id]"
              alt=""
              class="w-full h-full object-cover"
            />
            <BaseIcon v-else name="book" :size="14" class="text-text-hint" />
          </span>
          <span class="min-w-0 flex-1 flex flex-col gap-1">
            <span class="w-full flex items-baseline justify-between gap-4">
              <span
                class="min-w-0 truncate text-base font-medium text-text-primary group-hover:text-accent transition-colors"
              >
                {{ project.name }}
              </span>
              <span v-if="project.genre" class="shrink-0 text-xs text-text-hint">
                {{ project.genre }}
              </span>
            </span>
            <span class="w-full flex items-center justify-between gap-4">
              <span class="text-xs text-text-hint">
                <template v-if="project.authorName">
                  {{ project.authorName }}
                  <span aria-hidden="true" class="px-1">·</span>
                </template>
                {{ formatWords(project.wordCount) }}
                <span aria-hidden="true" class="px-1">·</span>
                {{ editedAgo(project.updatedAt) }}
              </span>
              <Sparkline :points="seriesFor(project.id)" />
            </span>
          </span>
        </BaseButton>
      </div>
    </main>

    <NewProjectDialog :show="showCreate" @close="showCreate = false" />
    <ImportNovelModal :show="showImportNovel" @close="showImportNovel = false" />
  </div>
</template>
