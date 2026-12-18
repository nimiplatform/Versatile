import { defineStore } from 'pinia'
import { ref } from 'vue'
import {
  addSnapshot,
  getSnapshots,
  getSnapshot,
  deleteSnapshot,
  updateSubsection
} from '../services/dbService'
import { useLoading } from '../utils/useLoading'

export const useSnapshotStore = defineStore('snapshot', () => {
  const {
    items: snapshots,
    isLoading,
    load: loadSnapshots
  } = useLoading((projectId, chapterId = null) => getSnapshots(projectId, chapterId))
  const autoSaveEnabled = ref(true)
  const autoSaveInterval = ref(5)
  let intervalTimer: ReturnType<typeof setInterval> | null = null

  /** Bumped on every write so an open history drawer knows to refresh. */
  const lastWriteId = ref<any>(null)

  async function saveNewSnapshot(projectId: any, chapterId: any, content: any, label = '') {
    if (!projectId || chapterId === null) return null
    const id = await addSnapshot(projectId, chapterId, content, label)
    // No reload here. This ran after every autosave and re-read every snapshot
    // for the chapter — content included — whether or not anything was
    // showing them. The drawer refreshes itself while it is open.
    lastWriteId.value = id
    return id
  }

  async function restoreSnapshot(id: any, projectId: any) {
    const snapshot = await getSnapshot(id)
    if (!snapshot) return null
    const { chapterId, content, knowledgeSnapshot } = snapshot

    if (!knowledgeSnapshot) {
      await updateSubsection(chapterId, { content })
      await loadSnapshots(projectId, chapterId)
      return snapshot
    }

    const { db } = await import('../services/db-core')
    const { executeAtomicBranchMutation } = await import('../services/db-branches')

    await executeAtomicBranchMutation(projectId, async () => {
      await db.transaction('rw', [db.subsections, db.sceneDigests, db.entityStates], async () => {
        const existing = await db.subsections.get(chapterId)
        if (existing) {
          await db.subsections.update(chapterId, {
            content,
            ...(knowledgeSnapshot?.subsectionMeta || {})
          })
        } else if (knowledgeSnapshot?.subsectionRow) {
          await db.subsections.put(knowledgeSnapshot.subsectionRow)
        }

        await db.sceneDigests.where({ projectId, subsectionId: chapterId }).delete()
        if (knowledgeSnapshot.sceneDigest) {
          await db.sceneDigests.put(knowledgeSnapshot.sceneDigest)
        }
        await db.entityStates.where({ projectId, sceneId: String(chapterId) }).delete()
        if (
          Array.isArray(knowledgeSnapshot.entityStates) &&
          knowledgeSnapshot.entityStates.length
        ) {
          await db.entityStates.bulkPut(knowledgeSnapshot.entityStates)
        }
      })
    })

    await loadSnapshots(projectId, chapterId)
    return snapshot
  }

  async function removeSnapshot(id: any, projectId: any) {
    const snapshot = await getSnapshot(id)
    await deleteSnapshot(id)
    if (snapshot) {
      await loadSnapshots(projectId, snapshot.chapterId)
    }
  }

  function startAutoSave(projectId: any, chapterId: any, getContentFn: any) {
    stopAutoSave()
    if (!autoSaveEnabled.value) return
    intervalTimer = setInterval(
      async () => {
        const content = getContentFn()
        if (content) {
          await saveNewSnapshot(projectId, chapterId, content, 'auto')
        }
      },
      autoSaveInterval.value * 60 * 1000
    )
  }

  function stopAutoSave() {
    if (intervalTimer) {
      clearInterval(intervalTimer)
      intervalTimer = null
    }
  }

  function setAutoSaveEnabled(enabled: any) {
    autoSaveEnabled.value = enabled
  }

  function setAutoSaveInterval(minutes: any) {
    autoSaveInterval.value = minutes
  }

  return {
    snapshots,
    isLoading,
    autoSaveEnabled,
    autoSaveInterval,
    loadSnapshots,
    saveNewSnapshot,
    lastWriteId,
    restoreSnapshot,
    removeSnapshot,
    startAutoSave,
    stopAutoSave,
    setAutoSaveEnabled,
    setAutoSaveInterval
  }
})
