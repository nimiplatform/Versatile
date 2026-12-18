import { ref } from 'vue'
import { useProjectStore } from '../stores/projectStore'
import { useSparkStore } from '../stores/sparkStore'
import { usePolishStore } from '../stores/polishStore'
import { useStoryBibleStore } from '../stores/storyBibleStore'
import { useManuscriptStore } from '../stores/manuscriptStore'
import { useArchiveStore } from '../stores/archiveStore'
import { getLatestStateSnapshot } from '../services/dbService'
import { useStateSummarizer } from './useStateSummarizer'
import { useStoryDocuments } from './useStoryDocuments'
import { resume as resumeEmbeddingQueue } from '../services/embeddingQueue'
import { markStale, pruneEmbeddingCache } from '../services/researchDb'
import { resolveEmbeddingConfig } from '../services/embeddingConfig'
import { EMBEDDING_VERSION } from '../config/ai'
import { useDigestBackfill } from './useDigestBackfill'
import { backfillSceneContextV48 } from '../services/dbMetadata'
import { getSlotState, isNimiConnected } from '../services/nimi/nimiSession'
import { isNimiSlotReady } from '../services/nimi/aiBridge'

export function useAppInitialization() {
  const projectStore = useProjectStore()
  const sparkStore = useSparkStore()
  const polishStore = usePolishStore()
  const storyBibleStore = useStoryBibleStore()
  const manuscriptStore = useManuscriptStore()

  const ollamaAvailable = ref(true)
  const modelNotFound = ref(false)
  const showModelBanner = ref(false)
  const adoptedModel = ref('')
  /** Name of the configured embedding model when it is not installed, else ''. */
  const embeddingModelMissing = ref('')
  const hasLoaded = ref(false)

  /**
   * Passive Nimi slot inspection — never probes localhost:11434 and NEVER triggers
   * a Nimi login popup on page load. AI features remain accessible and gate on-demand
   * via `requireNimiRuntime({ feature, slotId })`.
   */
  async function checkModelAvailability() {
    ollamaAvailable.value = true
    modelNotFound.value = false
    showModelBanner.value = false
    adoptedModel.value = ''

    if (!isNimiConnected()) {
      embeddingModelMissing.value = ''
      return
    }
    const embedSlot = getSlotState('embedding')
    embeddingModelMissing.value = embedSlot && !isNimiSlotReady(embedSlot) ? 'embedding' : ''
  }

  async function initializeApp(projectId = null) {
    // Start the network probe, but do not wait for it: the project comes out of
    // IndexedDB and should be on screen regardless of whether Ollama answers.
    const probe = checkModelAvailability()

    let hasProject = false
    if (projectId) {
      await projectStore.loadProject(projectId)
      hasProject = true
    } else {
      hasProject = await projectStore.loadLastProject()
    }

    if (hasProject && projectStore.currentProjectId) {
      await loadProjectData()
    }

    hasLoaded.value = true
    // Settled before returning so callers still see a decided `ollamaAvailable`.
    await probe
  }

  async function loadProjectData() {
    if (!projectStore.currentProjectId) return

    const projectId = projectStore.currentProjectId
    const archiveStore = useArchiveStore()

    // Independent IndexedDB reads, batched. They used to run one after another,
    // so opening a project paid eight sequential round trips before the first
    // panel could render anything.
    await Promise.all([
      sparkStore.loadHistory(projectId),
      polishStore.loadAnnotations(projectId),
      polishStore.loadSnippets(projectId),
      storyBibleStore.loadAll(projectId),
      manuscriptStore.loadManuscript(projectId),
      projectStore.loadAuthorProfile(),
      archiveStore.loadStateSnapshots(projectId)
    ])
    // The session baseline must include the structure, which was not loaded
    // yet when loadProject set it from the root document alone.
    projectStore.resetSessionCount()
    sparkStore.setProjectId(projectId)

    // loadStateSnapshots is newest-first, so its head is the latest snapshot.
    const latest = archiveStore.stateSnapshots?.[0] || (await getLatestStateSnapshot(projectId))
    if (latest) {
      const { snapshotToRecap } = useStateSummarizer()
      projectStore.lastSessionRecap = snapshotToRecap(latest.state)
    }

    const { regenerateAllDocuments } = useStoryDocuments()
    await regenerateAllDocuments(projectStore.currentProjectId)
    // Compared against the model the indexer will actually use, not the shipped
    // default. Comparing to the default meant switching embedding models never
    // marked anything stale, so the corpus kept its old vectors while new
    // queries were embedded with the new model — retrieval quietly went blind.
    const activeEmbedding = resolveEmbeddingConfig()
    const stale = await markStale(
      projectStore.currentProjectId,
      activeEmbedding.provider,
      activeEmbedding.model,
      EMBEDDING_VERSION
    )
    if (stale > 0) {
      console.info(`[resume] Marked ${stale} chunks stale (model/version change)`)
    }
    // Passive background embedding queue: only run when Nimi Runtime is already
    // connected AND the optional `embedding` slot is actually ready (never trigger a popup on load).
    const embedSlot = getSlotState('embedding')
    if (isNimiConnected() && isNimiSlotReady(embedSlot)) {
      const recovered = await resumeEmbeddingQueue(projectStore.currentProjectId)
      if (recovered > 0) {
        console.info(`[resume] Re-indexing ${recovered} unembedded chunks`)
      }
    }

    // pruneEmbeddingCache was written but never called from anywhere, so the
    // Dexie embeddingCache table grew without bound for the life of the install.
    // Once per app start is enough — it is an LRU trim, not a hot path.
    try {
      const pruned = await pruneEmbeddingCache()
      if (pruned > 0) {
        console.info(`[resume] Pruned ${pruned} stale embedding cache entries`)
      }
    } catch (e) {
      console.warn('[resume] Embedding cache prune failed (non-fatal):', e)
    }

    // Derived-artifact backfill, at idle, after the project is usable.
    //
    // `useDigestBackfill` (offline-first verdict Phase 3) and
    // `backfillSceneContextV48` (roadmap Phase 1) were both written with no
    // caller: the persistent analysis queue existed and nothing ever enqueued
    // into it, so a hand-written manuscript never got digests, and scene
    // context columns only ever filled at generation-commit time. Fire and
    // forget — neither may delay the editor or surface as an error.
    void (async () => {
      try {
        const backfill = useDigestBackfill()
        await backfill.enqueue(projectId, manuscriptStore.subsections as any[])
        const done = await backfill.run(projectId)
        if (done > 0) console.info(`[resume] Built ${done} scene digest(s) in the background`)
        // Chapter and volume digests follow the scene digests; the timeline
        // and the earlier-chapters block read them. A rollup used to happen
        // only at the end of a generation run, so a hand-written or imported
        // manuscript never got one.
        if (done > 0) {
          const { rollupProjectDigests } = await import('../services/generation/digestContext')
          await rollupProjectDigests({ projectId })
        }
        const hydrated = await backfillSceneContextV48(projectId)
        if (hydrated > 0) console.info(`[resume] Hydrated scene context on ${hydrated} scene(s)`)
      } catch (e) {
        console.warn('[resume] Digest backfill failed (non-fatal):', e)
      }
    })()
  }

  return {
    ollamaAvailable,
    modelNotFound,
    showModelBanner,
    adoptedModel,
    embeddingModelMissing,
    hasLoaded,
    checkModelAvailability,
    initializeApp,
    loadProjectData
  }
}
