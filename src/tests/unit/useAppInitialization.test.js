import { describe, it, expect, vi, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

vi.mock('@/services/dbService', () => ({ getLatestStateSnapshot: vi.fn() }))
vi.mock('@/services/embeddingQueue', () => ({ resume: vi.fn(async () => 0) }))
vi.mock('@/services/researchDb', () => ({
  markStale: vi.fn(async () => 0),
  pruneEmbeddingCache: vi.fn(async () => 0)
}))
vi.mock('@/services/dbMetadata', () => ({
  backfillSceneContextV48: vi.fn(async () => 0)
}))
vi.mock('@/composables/useDigestBackfill', () => ({
  useDigestBackfill: () => ({ enqueue: vi.fn(async () => {}), run: vi.fn(async () => 0) })
}))
vi.mock('@/composables/useStateSummarizer', () => ({
  useStateSummarizer: () => ({ snapshotToRecap: vi.fn(() => null) })
}))
vi.mock('@/composables/useStoryDocuments', () => ({
  useStoryDocuments: () => ({ regenerateAllDocuments: vi.fn(async () => {}) })
}))

const mockRequireRuntimeScope = vi.fn()
const mockIsNimiConnected = vi.fn(() => false)
const mockGetSlotState = vi.fn(() => null)

vi.mock('@/services/nimi/nimiSession', () => ({
  isNimiConnected: mockIsNimiConnected,
  getSlotState: mockGetSlotState,
  requireRuntimeScope: mockRequireRuntimeScope
}))

let projectStoreStub
vi.mock('@/stores/projectStore', () => ({ useProjectStore: () => projectStoreStub }))
vi.mock('@/stores/sparkStore', () => ({
  useSparkStore: () => ({ loadHistory: vi.fn(async () => {}), setProjectId: vi.fn() })
}))
vi.mock('@/stores/polishStore', () => ({
  usePolishStore: () => ({
    loadAnnotations: vi.fn(async () => {}),
    loadSnippets: vi.fn(async () => {})
  })
}))
vi.mock('@/stores/storyBibleStore', () => ({
  useStoryBibleStore: () => ({ loadAll: vi.fn(async () => {}) })
}))
vi.mock('@/stores/manuscriptStore', () => ({
  useManuscriptStore: () => ({ loadManuscript: vi.fn(async () => {}), subsections: [] })
}))
vi.mock('@/stores/archiveStore', () => ({
  useArchiveStore: () => ({ loadStateSnapshots: vi.fn(async () => {}), stateSnapshots: [] })
}))

const mockFetch = vi.fn()

let useAppInitialization
beforeEach(async () => {
  vi.resetModules()
  vi.clearAllMocks()
  setActivePinia(createPinia())
  global.fetch = mockFetch
  mockIsNimiConnected.mockReturnValue(false)
  mockGetSlotState.mockReturnValue(null)
  projectStoreStub = {
    currentProjectId: null,
    lastSessionRecap: null,
    loadProject: vi.fn(async (id) => {
      projectStoreStub.currentProjectId = id
    }),
    loadLastProject: vi.fn(async () => false),
    loadAuthorProfile: vi.fn(async () => {}),
    resetSessionCount: vi.fn()
  }
  ;({ useAppInitialization } = await import('@/composables/useAppInitialization'))
})

describe('useAppInitialization — passive guest-preview boot', () => {
  it('initializes passively without probing localhost Ollama or triggering Nimi login', async () => {
    const app = useAppInitialization()
    await app.initializeApp()

    expect(projectStoreStub.loadLastProject).toHaveBeenCalledTimes(1)
    expect(mockRequireRuntimeScope).not.toHaveBeenCalled()
    expect(mockFetch).not.toHaveBeenCalled()
    expect(app.hasLoaded.value).toBe(true)
  })

  it('checkModelAvailability classifies exact app-shell postures passively without prompts', async () => {
    const app = useAppInitialization()
    await app.checkModelAvailability()
    expect(app.embeddingModelMissing.value).toBe('')

    // Connected with unavailable embedding slot -> flagged missing without prompting
    mockIsNimiConnected.mockReturnValue(true)
    mockGetSlotState.mockReturnValue({
      slotId: 'embedding',
      source: 'local',
      posture: 'local-unavailable',
      ready: false
    })
    await app.checkModelAvailability()
    expect(app.embeddingModelMissing.value).toBe('embedding')

    // Retained transient disconnect (configured posture but ready: false) -> still flagged not ready
    mockGetSlotState.mockReturnValue({
      slotId: 'embedding',
      source: 'local',
      posture: 'local-configured',
      ready: false
    })
    await app.checkModelAvailability()
    expect(app.embeddingModelMissing.value).toBe('embedding')

    // Connected with ready local-configured slot -> clear
    mockGetSlotState.mockReturnValue({
      slotId: 'embedding',
      source: 'local',
      posture: 'local-configured',
      ready: true
    })
    await app.checkModelAvailability()
    expect(app.embeddingModelMissing.value).toBe('')
    expect(mockFetch).not.toHaveBeenCalled()
    expect(mockRequireRuntimeScope).not.toHaveBeenCalled()
  })

  it('loads project data cleanly and skips embedding queue when embedding slot is unavailable', async () => {
    const { resume } = await import('@/services/embeddingQueue')
    mockIsNimiConnected.mockReturnValue(true)
    mockGetSlotState.mockReturnValue({
      slotId: 'embedding',
      source: 'local',
      posture: 'local-unavailable',
      ready: false
    })

    const app = useAppInitialization()
    await app.initializeApp('proj-42')

    expect(projectStoreStub.loadProject).toHaveBeenCalledWith('proj-42')
    expect(resume).not.toHaveBeenCalled()
    expect(mockRequireRuntimeScope).not.toHaveBeenCalled()
  })
})
