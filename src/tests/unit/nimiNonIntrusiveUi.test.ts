import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { ref, reactive } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'

const mockNimiSessionState = reactive({
  mode: 'guest',
  connected: false,
  displayName: '本地访客',
  syncState: 'guest-local',
  lastSyncedAt: null,
  syncError: null,
  pendingDirtyProjectIds: [],
  activeConflicts: [],
  guestImportPrompt: { visible: false },
  sessionEpoch: 0,
  slotStates: {}
})

vi.mock('@/services/nimi/nimiSession', () => ({
  nimiSessionState: mockNimiSessionState,
  openNimiCenter: vi.fn(() => true),
  onNimiLibraryChange: vi.fn(() => () => {}),
  isNimiConnected: vi.fn(() => mockNimiSessionState.connected),
  getSlotState: vi.fn(() => null),
  syncAllDirtyProjectsToRuntime: vi.fn(async () => ({ committed: 0, conflicts: [] })),
  isNimiConnectionRequiredError: vi.fn(() => false)
}))

vi.mock('@/services/dbService', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return {
    ...actual,
    getAllProjects: vi.fn(async () => []),
    getManuscript: vi.fn(async () => null),
    getProjectCover: vi.fn(async () => null)
  }
})

vi.mock('@/composables/useWritingStats', () => ({
  useWritingStats: () => ({
    load: vi.fn(async () => {}),
    buildGrid: vi.fn(() => []),
    seriesFor: vi.fn(() => []),
    wordsThisWeek: ref(0),
    streaks: ref({ current: 0, best: 0 }),
    activeDays: ref(0),
    bestDay: ref(null),
    bestWeekday: ref(null),
    totalWordsWritten: ref(0)
  })
}))

const mockEmbeddingModelMissing = ref('embedding')

vi.mock('@/composables/useAppInitialization', () => ({
  useAppInitialization: () => ({
    ollamaAvailable: ref(true),
    embeddingModelMissing: mockEmbeddingModelMissing,
    initializeApp: vi.fn(async () => {}),
    checkModelAvailability: vi.fn(async () => {})
  })
}))

vi.mock('@/composables/useExportImport', () => ({
  useExportImport: () => ({
    importStatus: ref(''),
    showImportModal: ref(false),
    handleExport: vi.fn(),
    handleExportPDF: vi.fn(),
    handleExportRtf: vi.fn(),
    handleImport: vi.fn()
  })
}))

vi.mock('@/composables/useFlowSession', () => ({
  useFlowSession: () => ({
    isRunning: ref(false),
    showSessionEndModal: ref(false),
    sessionWordCountEnd: ref(0),
    startSession: vi.fn(),
    endSession: vi.fn(),
    startNewSession: vi.fn(),
    dismissModal: vi.fn(),
    destroy: vi.fn()
  })
}))

vi.mock('@/composables/useKeyboardShortcuts', () => ({
  useKeyboardShortcuts: vi.fn()
}))

const { default: WorkspaceView } = await import('@/views/WorkspaceView.vue')
const { default: AppShell } = await import('@/components/layout/AppShell.vue')
const { default: EditorView } = await import('@/views/EditorView.vue')

function makeTestRouter(initialPath = '/workspace') {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/workspace', component: { template: '<div />' } },
      { path: '/editor/:projectId', component: { template: '<div />' } }
    ]
  })
  return router.push(initialPath).then(() => router.isReady().then(() => router))
}

describe('Non-intrusive Nimi UI contract', () => {
  const originalResizeObserver = globalThis.ResizeObserver

  beforeAll(() => {
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver
    }
  })

  afterAll(() => {
    if (originalResizeObserver === undefined) {
      delete (globalThis as Record<string, unknown>).ResizeObserver
    } else {
      globalThis.ResizeObserver = originalResizeObserver
    }
  })

  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mockNimiSessionState.mode = 'guest'
    mockNimiSessionState.connected = false
    mockNimiSessionState.syncState = 'guest-local'
    mockEmbeddingModelMissing.value = 'embedding'
  })

  it('WorkspaceView header contains zero persistent Nimi status badges and zero extra model pills', async () => {
    const router = await makeTestRouter('/workspace')
    const wrapper = mount(WorkspaceView, {
      global: {
        plugins: [router],
        stubs: {
          WritingStatsPanel: true,
          Sparkline: true,
          EmptyState: true,
          ImportNovelModal: true,
          NewProjectDialog: true
        }
      }
    })
    await flushPromises()

    const header = wrapper.find('header')
    expect(header.exists()).toBe(true)
    expect(header.find('[data-test="nimi-storage-indicator"]').exists()).toBe(false)
    expect(header.find('nimi-model-pill').exists()).toBe(false)
    expect(header.text()).not.toContain('本地访客草稿')
    expect(header.text()).not.toContain('同步到 Nimi PC')
    wrapper.unmount()
  })

  it('AppShell editor toolbar omits NimiStorageIndicator while preserving the in-place writing model pill', async () => {
    const router = await makeTestRouter('/editor/1')
    const wrapper = mount(AppShell, {
      global: {
        plugins: [router],
        stubs: {
          SidebarNav: true,
          EditorBreadcrumb: true,
          CommandPalette: true,
          GoalProgressBar: true,
          ProjectSettingsModal: true,
          BranchManagerModal: true,
          ImportNovelModal: true,
          StoryLookupModal: true,
          CompileManuscript: true,
          StoryAssistantChat: true,
          RecapBanner: true,
          BookAnalysisBanner: true,
          ContextStatusIndicator: true,
          GuardrailIndicator: true,
          BranchSwitcher: true
        }
      }
    })
    await flushPromises()

    const header = wrapper.find('header')
    expect(header.exists()).toBe(true)
    expect(header.find('[data-test="nimi-storage-indicator"]').exists()).toBe(false)
    expect(header.text()).not.toContain('本地访客草稿')

    const pills = header.findAll('nimi-model-pill')
    expect(pills).toHaveLength(1)
    expect(pills[0].attributes('slot-id')).toBe('writing')
    wrapper.unmount()
  })

  it('EditorView renders zero persistent optional-embedding nag banner even when embedding slot is unconfigured', async () => {
    mockNimiSessionState.mode = 'nimi'
    mockNimiSessionState.connected = true
    mockEmbeddingModelMissing.value = 'embedding'

    const router = await makeTestRouter('/editor/1')
    const wrapper = mount(EditorView, {
      global: {
        plugins: [router],
        stubs: {
          AppShell: { template: '<div data-test="stub-app-shell"><slot name="editor" /></div>' },
          FlowEditor: true,
          SettingsModal: true,
          TemplatePicker: true,
          NewProjectDialog: true,
          AuthModal: true,
          SearchOverlay: true,
          CharacterBubble: true,
          CharacterChatSession: true,
          Modal: true,
          ActivityToast: true,
          ActivityDrawer: true,
          PolishDrawer: true,
          StoryBiblePanel: true,
          RevisePanel: true,
          StoryCanvas: true,
          SubsectionOutline: true,
          ChapterManager: true,
          StoryNetwork: true,
          TimelineView: true,
          ArchiveDrawer: true,
          ResearchPanel: true,
          RelatedPanel: true,
          StoryGeneratorPanel: true,
          VoiceLabPanel: true,
          StoryShapePanel: true,
          ConsistencyPanel: true,
          OrchestrationPanel: true,
          BetaReaderPanel: true,
          WhatIfPanel: true,
          CostDashboard: true
        }
      }
    })
    await flushPromises()

    expect(wrapper.text()).not.toContain('语义检索模型槽位')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.find('[role="status"]').exists()).toBe(false)
    wrapper.unmount()
  })
})
