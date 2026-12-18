import { reactive } from 'vue'
import {
  getNimiShell,
  waitForNimiShell,
  requireNimiRuntime,
  isNimiConnectionRequiredResult,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  type NimiAppScope,
  type NimiAppSessionSnapshot,
  type NimiRequireRuntimeAction,
  type NimiRequireRuntimeBlockedResult,
  type NimiRequireRuntimeReason,
  type NimiShellElement,
  type NimiShellSlotState
} from '@nimiplatform/app-shell'
import {
  GUEST_DB_NAME,
  accountDbName,
  switchActiveDatabase,
  purgeAccountWorkingDatabase,
  inspectGuestDatabase,
  clearGuestDatabase,
  createVersatileDexie,
  setReplicaRuntimeBacking,
  setUncommittedLocalChanges,
  onWorkingReplicaRebuilt
} from '../db-core'
import {
  captureProjectBundleFromDb,
  commitAllProjectsToRuntime,
  commitBookToRuntime,
  deleteLocalProjectBundle,
  hydrateLibraryFromRuntime,
  importBundleAsNewProject,
  resetManagedStorageTracking,
  isManifestConflictError,
  resolveConflictKeepBoth,
  resolveConflictKeepLocal,
  resolveConflictReloadRemote,
  type BookConflictRecord,
  type ProjectBundle
} from './managedStorage'
import { refreshChapterLocale } from '../../composables/useChapterI18n'

export type VersatileSlotId = 'writing' | 'planning' | 'review' | 'embedding' | 'decision'

export type NimiSyncState =
  | 'guest-local'
  | 'hydrating'
  | 'synced'
  | 'dirty'
  | 'saving'
  | 'conflict'
  | 'disconnected'
  | 'error'

export interface GuestImportPromptState {
  visible: boolean
  projectCount: number
  projectNames: string[]
  busy: boolean
  error: string | null
}

export class NimiConnectionRequiredError extends Error {
  readonly reasonCode = NIMI_CONNECTION_REQUIRED_REASON_CODE
  readonly reason: NimiRequireRuntimeReason
  readonly prompted: boolean
  readonly slotId?: string

  constructor(result: NimiRequireRuntimeBlockedResult, feature?: string) {
    const label = feature ? ` (${feature})` : ''
    super(`Nimi Runtime connection required${label}: ${result.reason}`)
    this.name = 'NimiConnectionRequiredError'
    this.reason = result.reason
    this.prompted = result.prompted
    this.slotId = result.slotId
  }
}

export function isNimiConnectionRequiredError(err: unknown): err is NimiConnectionRequiredError {
  if (err instanceof NimiConnectionRequiredError) return true
  if (!err || typeof err !== 'object') return false
  return (err as { reasonCode?: unknown }).reasonCode === NIMI_CONNECTION_REQUIRED_REASON_CODE
}

export interface NimiSessionReactiveState {
  shellReady: boolean
  mode: 'guest' | 'nimi'
  connected: boolean
  retainedDisconnected: boolean
  accountKey: string | null
  displayName: string
  handle: string | null
  syncState: NimiSyncState
  lastSyncedAt: string | null
  syncError: string | null
  pendingDirtyProjectIds: string[]
  activeConflicts: BookConflictRecord[]
  guestImportPrompt: GuestImportPromptState
  revokedReason: string | null
  sessionEpoch: number
  slotStates: Record<string, NimiShellSlotState>
}

const safeReactive = <T extends object>(target: T): T =>
  typeof reactive === 'function' ? (reactive(target) as T) : target

export const nimiSessionState = safeReactive<NimiSessionReactiveState>({
  shellReady: false,
  mode: 'guest',
  connected: false,
  retainedDisconnected: false,
  accountKey: null,
  displayName: '本地访客',
  handle: null,
  syncState: 'guest-local',
  lastSyncedAt: null,
  syncError: null,
  pendingDirtyProjectIds: [],
  activeConflicts: [],
  guestImportPrompt: {
    visible: false,
    projectCount: 0,
    projectNames: [],
    busy: false,
    error: null
  },
  revokedReason: null,
  sessionEpoch: 0,
  slotStates: {}
})

let attachedShell: NimiShellElement | null = null
let activeScope: NimiAppScope | null = null
let activeAccountKey: string | null = null
let activeAccountDb: string | null = null
let initialized = false
let guestPromptHandledForAccount = new Set<string>()
let inFlightAbortController: AbortController | null = null
let activePurgePromise: Promise<void> | null = null
let scopeListenersCleanup: (() => void) | null = null
const dataChangeListeners = new Set<() => void>()

/**
 * Session-scoped AbortSignal shared by in-flight AI turns/embeddings.
 * Aborted immediately on sign-out, revocation, or account switch even if
 * `scope.signal` has not aborted yet.
 */
export function getSessionAbortSignal(): AbortSignal {
  if (!inFlightAbortController || inFlightAbortController.signal.aborted) {
    inFlightAbortController = new AbortController()
  }
  return inFlightAbortController.signal
}

function abortInFlightSessionWork(reason = 'Session ended'): void {
  if (inFlightAbortController && !inFlightAbortController.signal.aborted) {
    inFlightAbortController.abort(new DOMException(reason, 'AbortError'))
  }
  inFlightAbortController = null
}

export function onNimiLibraryChange(listener: () => void): () => void {
  dataChangeListeners.add(listener)
  return () => dataChangeListeners.delete(listener)
}

function notifyLibraryChanged(): void {
  for (const listener of dataChangeListeners) {
    try {
      listener()
    } catch {
      // ignore listener errors
    }
  }
}

async function hashAccountKey(raw: string): Promise<string> {
  const bytes = new TextEncoder().encode(raw)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest))
    .slice(0, 12)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

function deriveAccountKey(
  snapshot: NimiAppSessionSnapshot | null | undefined,
  viewKey?: string | null
): string | null {
  if (snapshot?.identity?.status === 'signed-in') {
    const user = snapshot.identity.user
    return user?.accountId || user?.handle || snapshot.identity.viewKey || viewKey || null
  }
  return viewKey || null
}

function refreshShellSlots(shell: NimiShellElement | null): void {
  if (!shell || typeof shell.listSlotStates !== 'function') return
  const next: Record<string, NimiShellSlotState> = {}
  for (const slot of shell.listSlotStates()) {
    next[slot.slotId] = slot
  }
  nimiSessionState.slotStates = next
}

export function getActiveNimiScope(): NimiAppScope | null {
  if (activeScope && !activeScope.signal.aborted) return activeScope
  const shell = attachedShell ?? getNimiShell()
  if (shell?.scope && !shell.scope.signal.aborted) {
    activeScope = shell.scope
    return activeScope
  }
  return null
}

export function isNimiConnected(): boolean {
  return getActiveNimiScope() !== null
}

export function getSlotState(slotId: VersatileSlotId): NimiShellSlotState | null {
  const shell = attachedShell ?? getNimiShell()
  if (shell && typeof shell.getSlotState === 'function') {
    const live = shell.getSlotState(slotId)
    if (live) return live
  }
  return nimiSessionState.slotStates[slotId] ?? null
}

export function openNimiCenter(target?: Parameters<NimiShellElement['openCenter']>[0]): boolean {
  const shell = attachedShell ?? getNimiShell()
  if (!shell || typeof shell.openCenter !== 'function') return false
  shell.openCenter(target)
  return true
}

/**
 * Gate any user-initiated Nimi-powered feature (AI generation, planning, review,
 * embeddings, or explicit Nimi PC library sync).
 *
 * - Never called during passive startup/hydration!
 * - When disconnected or when `slotId` is unconfigured/blocked, `<nimi-shell>`
 *   opens its contextual dismissible drawer and returns a structured blocked result.
 * - Callers check `isNimiConnectionRequiredResult(res)` or catch
 *   `NimiConnectionRequiredError` to cancel cleanly WITHOUT showing a red error toast.
 */
export async function requireRuntimeScope(options: {
  feature: string
  action?: NimiRequireRuntimeAction
  slotId?: VersatileSlotId
  silent?: boolean
  signal?: AbortSignal
}): Promise<NimiAppScope> {
  const reqOpts = {
    feature: options.feature,
    action: options.action ?? 'ai',
    slotId: options.slotId,
    silent: options.silent,
    signal: options.signal
  }
  const result =
    attachedShell && attachedShell.ready && typeof attachedShell.requireRuntime === 'function'
      ? await attachedShell.requireRuntime(reqOpts)
      : await requireNimiRuntime({
          ...reqOpts,
          timeoutMs: getNimiShell() ? 15_000 : 50
        })
  if (isNimiConnectionRequiredResult(result)) {
    throw new NimiConnectionRequiredError(result, options.feature)
  }
  activeScope = result.scope
  return result.scope
}

/**
 * Reset all in-memory Pinia stores and caches on sign-out, revocation, or account switch.
 */
export async function clearInMemoryAppStores(): Promise<void> {
  try {
    const { clearEmbeddingCache } = await import('../embeddingService')
    clearEmbeddingCache()
  } catch {
    // ignore if embeddingService not loaded
  }
  try {
    const { useProjectStore } = await import('../../stores/projectStore')
    const ps = useProjectStore()
    ps.currentProjectId = null
    ps.currentProjectName = ''
    ps.currentDescription = ''
    ps.documentContent = ''
    ps.wordCount = 0
    ps.lastSavedAt = null
    ps.lastSessionRecap = null
  } catch {
    // pinia may not be mounted in isolated tests
  }
  try {
    const { useManuscriptStore } = await import('../../stores/manuscriptStore')
    const ms = useManuscriptStore()
    ms.sections = []
    ms.subsections = []
    ms.activeSectionId = null
    ms.activeSubsectionId = null
  } catch {
    // ignore
  }
  try {
    const { useStoryBibleStore } = await import('../../stores/storyBibleStore')
    const sb = useStoryBibleStore()
    sb.characters = []
    sb.locations = []
    sb.plotThreads = []
    sb.storyBibleReady = false
    sb.voiceProfile.isExtracted = false
    sb.voiceProfile.profile = null
  } catch {
    // ignore
  }
  try {
    const { useStoryGraphStore } = await import('../../stores/storyGraphStore')
    const sg = useStoryGraphStore()
    sg.edges = []
    sg.groupEdges = []
    sg.nodePositions = {}
    sg.nodeInstances = {}
    sg.selectedEdge = null
    sg.selectedNode = null
  } catch {
    // ignore
  }
  try {
    const { useBranchStore } = await import('../../stores/branchStore')
    const bs = useBranchStore()
    bs.branches = []
    bs.activeBranchId = null
  } catch {
    // ignore
  }
  try {
    const { useSnapshotStore } = await import('../../stores/snapshotStore')
    const ss = useSnapshotStore()
    ss.snapshots = []
  } catch {
    // ignore
  }
  try {
    const { useSparkStore } = await import('../../stores/sparkStore')
    useSparkStore().history = []
  } catch {
    // ignore
  }
  try {
    const { usePolishStore } = await import('../../stores/polishStore')
    const pol = usePolishStore()
    pol.annotations = []
    pol.snippets = []
  } catch {
    // ignore
  }
  try {
    const { useArchiveStore } = await import('../../stores/archiveStore')
    const arch = useArchiveStore()
    arch.stateSnapshots = []
  } catch {
    // ignore
  }
  try {
    const { useCharacterChatStore } = await import('../../stores/characterChatStore')
    useCharacterChatStore().clearSession()
  } catch {
    // ignore
  }
}

async function handleAuthenticatedScope(
  scope: NimiAppScope,
  snapshot: NimiAppSessionSnapshot | null | undefined,
  viewKey?: string | null
): Promise<void> {
  const nextAccountKey = deriveAccountKey(snapshot, viewKey ?? scope.viewKey) ?? scope.viewKey
  const accountChanged = activeAccountKey !== null && activeAccountKey !== nextAccountKey
  const wasDisconnectedSameAccount =
    activeAccountKey === nextAccountKey && nimiSessionState.retainedDisconnected

  activeScope = scope
  nimiSessionState.connected = true
  nimiSessionState.retainedDisconnected = false
  nimiSessionState.revokedReason = null

  const identityUser = snapshot?.identity?.status === 'signed-in' ? snapshot.identity.user : null
  nimiSessionState.displayName = identityUser?.displayName || identityUser?.handle || 'Nimi 用户'
  nimiSessionState.handle = identityUser?.handle || null
  nimiSessionState.accountKey = nextAccountKey

  // Account switch: abort active AI, purge previous account's private working replica
  // and in-memory stores, and bump `sessionEpoch` to tear down mounted editor views!
  if (accountChanged) {
    abortInFlightSessionWork('Account switched')
    resetManagedStorageTracking()
    await clearInMemoryAppStores()
    if (activeAccountDb) {
      await purgeAccountWorkingDatabase(activeAccountDb)
    }
    nimiSessionState.pendingDirtyProjectIds = []
    nimiSessionState.activeConflicts = []
    nimiSessionState.guestImportPrompt.visible = false
    nimiSessionState.sessionEpoch += 1
  }

  activeAccountKey = nextAccountKey
  const hash = await hashAccountKey(nextAccountKey)
  const targetDbName = accountDbName(hash)
  activeAccountDb = targetDbName

  // Same-account reconnect after transient disconnect: preserve uncommitted local edits
  // without wiping them, then let user/sync flush against expectedSha256!
  if (wasDisconnectedSameAccount && nimiSessionState.mode === 'nimi') {
    setReplicaRuntimeBacking(true)
    if (nimiSessionState.pendingDirtyProjectIds.length > 0) {
      nimiSessionState.syncState = 'dirty'
      await syncAllDirtyProjectsToRuntime().catch((err) => {
        nimiSessionState.syncState = isManifestConflictError(err) ? 'conflict' : 'error'
        nimiSessionState.syncError = err instanceof Error ? err.message : String(err)
      })
    } else {
      nimiSessionState.syncState = 'synced'
    }
    notifyLibraryChanged()
    return
  }

  nimiSessionState.mode = 'nimi'
  nimiSessionState.syncState = 'hydrating'
  nimiSessionState.syncError = null

  try {
    await switchActiveDatabase(targetDbName, {
      purgePrevious: accountChanged,
      backedByRuntime: true
    })
    await hydrateLibraryFromRuntime(scope)
    nimiSessionState.syncState = 'synced'
    nimiSessionState.lastSyncedAt = new Date().toISOString()
    nimiSessionState.pendingDirtyProjectIds = []
    nimiSessionState.activeConflicts = []

    // Check isolated guest DB once per account connection: NEVER silently merge!
    if (!guestPromptHandledForAccount.has(nextAccountKey)) {
      const guestInfo = await inspectGuestDatabase()
      if (guestInfo.count > 0) {
        nimiSessionState.guestImportPrompt = {
          visible: true,
          projectCount: guestInfo.count,
          projectNames: guestInfo.projectNames,
          busy: false,
          error: null
        }
      } else {
        guestPromptHandledForAccount.add(nextAccountKey)
      }
    }
  } catch (err) {
    nimiSessionState.syncState = 'error'
    nimiSessionState.syncError = err instanceof Error ? err.message : String(err)
  }

  notifyLibraryChanged()
}

/**
 * Purge private working DB and in-memory stores on sign-out or revocation,
 * returning cleanly to isolated `versatile-guest` mode.
 */
export async function purgePrivateSessionAndReturnToGuest(reason?: string): Promise<void> {
  if (reason && reason !== 'pending-revocation') {
    nimiSessionState.revokedReason = reason
  }
  if (activePurgePromise) {
    return activePurgePromise
  }

  activePurgePromise = (async () => {
    abortInFlightSessionWork(reason || 'Session ended')
    activeScope = null

    const previousDb = activeAccountDb
    activeAccountKey = null
    activeAccountDb = null
    resetManagedStorageTracking()

    await clearInMemoryAppStores()
    if (previousDb) {
      await purgeAccountWorkingDatabase(previousDb)
    } else {
      await switchActiveDatabase(GUEST_DB_NAME, { purgePrevious: true, backedByRuntime: false })
    }

    nimiSessionState.mode = 'guest'
    nimiSessionState.connected = false
    nimiSessionState.retainedDisconnected = false
    nimiSessionState.accountKey = null
    nimiSessionState.displayName = '本地访客'
    nimiSessionState.handle = null
    nimiSessionState.syncState = 'guest-local'
    nimiSessionState.syncError = null
    nimiSessionState.pendingDirtyProjectIds = []
    nimiSessionState.activeConflicts = []
    nimiSessionState.guestImportPrompt.visible = false
    nimiSessionState.revokedReason =
      reason && reason !== 'pending-revocation'
        ? reason
        : nimiSessionState.revokedReason || reason || null
    nimiSessionState.sessionEpoch += 1

    notifyLibraryChanged()
  })().finally(() => {
    activePurgePromise = null
  })

  return activePurgePromise
}

/**
 * Handle transient disconnect where the user's view/drafts are retained
 * (`nimi:disconnected` with `retained: true` and `snapshot.webView !== null`).
 * NEVER wipes uncommitted local working edits; surfaces honest disconnected status.
 */
function handleRetainedDisconnect(): void {
  activeScope = null
  nimiSessionState.connected = false
  nimiSessionState.retainedDisconnected = true
  nimiSessionState.syncState = 'disconnected'
  nimiSessionState.syncError =
    '与 Nimi PC 连接已断开，当前修改仅保存在本地临时副本，重新连接后可继续同步。'
}

/**
 * Mark a project as having uncommitted edits (called after local Dexie writes).
 */
export function markProjectDirty(projectId: string | number | null | undefined): void {
  if (projectId == null) return
  const key = String(projectId)
  if (nimiSessionState.mode !== 'nimi') {
    nimiSessionState.syncState = 'guest-local'
    return
  }
  if (!nimiSessionState.pendingDirtyProjectIds.includes(key)) {
    nimiSessionState.pendingDirtyProjectIds.push(key)
  }
  setUncommittedLocalChanges(true)
  if (!nimiSessionState.connected) {
    nimiSessionState.syncState = 'disconnected'
  } else if (nimiSessionState.syncState !== 'saving' && nimiSessionState.syncState !== 'conflict') {
    nimiSessionState.syncState = 'dirty'
  }
}

/**
 * Explicitly save/sync one project to Nimi PC Runtime managed storage.
 * If disconnected, triggers `requireNimiRuntime({ action: 'storage' })` when `interactive: true`.
 */
export async function syncProjectToRuntime(
  projectId: string | number,
  options: { interactive?: boolean; feature?: string } = {}
): Promise<{ synced: boolean; conflict?: BookConflictRecord }> {
  let scope = getActiveNimiScope()
  if (!scope) {
    if (options.interactive) {
      scope = await requireRuntimeScope({
        feature: options.feature ?? '同步到 Nimi PC 书库',
        action: 'storage'
      })
    } else {
      markProjectDirty(projectId)
      return { synced: false }
    }
  }

  // If the user just connected from guest mode, switch to the account DB and surface
  // the explicit guest-import prompt first rather than silently syncing guest DB.
  if (nimiSessionState.mode !== 'nimi') {
    const shell = attachedShell ?? getNimiShell()
    await handleAuthenticatedScope(scope, shell?.snapshot, scope.viewKey)
    if (nimiSessionState.guestImportPrompt.visible) {
      return { synced: false }
    }
  }

  nimiSessionState.syncState = 'saving'
  nimiSessionState.syncError = null
  try {
    await commitBookToRuntime(scope, projectId)
    const key = String(projectId)
    nimiSessionState.pendingDirtyProjectIds = nimiSessionState.pendingDirtyProjectIds.filter(
      (id) => id !== key
    )
    nimiSessionState.activeConflicts = nimiSessionState.activeConflicts.filter(
      (c) => String(c.projectId) !== key
    )
    if (nimiSessionState.pendingDirtyProjectIds.length === 0) {
      setUncommittedLocalChanges(false)
      nimiSessionState.syncState =
        nimiSessionState.activeConflicts.length > 0 ? 'conflict' : 'synced'
    } else {
      nimiSessionState.syncState = 'dirty'
    }
    nimiSessionState.lastSyncedAt = new Date().toISOString()
    return { synced: true }
  } catch (err) {
    if (isManifestConflictError(err)) {
      const conflict = err.conflict
      const existingIdx = nimiSessionState.activeConflicts.findIndex(
        (c) => c.bookUid === conflict.bookUid
      )
      if (existingIdx >= 0) nimiSessionState.activeConflicts[existingIdx] = conflict
      else nimiSessionState.activeConflicts.push(conflict)
      nimiSessionState.syncState = 'conflict'
      nimiSessionState.syncError = err.message
      return { synced: false, conflict }
    }
    nimiSessionState.syncState = nimiSessionState.connected ? 'error' : 'disconnected'
    nimiSessionState.syncError = err instanceof Error ? err.message : String(err)
    throw err
  }
}

/**
 * Sync all dirty/local projects to Nimi PC Runtime managed storage.
 */
export async function syncAllDirtyProjectsToRuntime(
  options: { interactive?: boolean; feature?: string } = {}
): Promise<{ committed: number; conflicts: BookConflictRecord[] }> {
  let scope = getActiveNimiScope()
  if (!scope) {
    if (options.interactive) {
      scope = await requireRuntimeScope({
        feature: options.feature ?? '同步书库到 Nimi PC',
        action: 'storage'
      })
    } else {
      return { committed: 0, conflicts: [] }
    }
  }

  // If the user just connected from guest mode, hydrate account DB and prompt for
  // explicit guest import instead of silently merging guest DB into the account.
  if (nimiSessionState.mode !== 'nimi') {
    const shell = attachedShell ?? getNimiShell()
    await handleAuthenticatedScope(scope, shell?.snapshot, scope.viewKey)
    if (nimiSessionState.guestImportPrompt.visible) {
      return { committed: 0, conflicts: [] }
    }
  }

  nimiSessionState.syncState = 'saving'
  nimiSessionState.syncError = null
  try {
    const result = await commitAllProjectsToRuntime(scope)
    nimiSessionState.activeConflicts = result.conflicts
    if (result.conflicts.length > 0) {
      nimiSessionState.syncState = 'conflict'
      nimiSessionState.syncError = `检测到 ${result.conflicts.length} 本书存在并发修改冲突，已保留双方版本。`
    } else {
      nimiSessionState.pendingDirtyProjectIds = []
      setUncommittedLocalChanges(false)
      nimiSessionState.syncState = 'synced'
      nimiSessionState.lastSyncedAt = new Date().toISOString()
    }
    return result
  } catch (err) {
    nimiSessionState.syncState = nimiSessionState.connected ? 'error' : 'disconnected'
    nimiSessionState.syncError = err instanceof Error ? err.message : String(err)
    throw err
  }
}

/**
 * Explicit user decision: import non-empty guest drafts from `versatile-guest`
 * into the currently connected Nimi account library, commit durably to Runtime,
 * and ONLY clear guest DB after Runtime commit succeeds!
 */
export async function acceptGuestDraftImport(): Promise<{ importedCount: number }> {
  const scope = getActiveNimiScope()
  if (!scope || nimiSessionState.mode !== 'nimi') {
    throw new Error('请先连接到 Nimi PC 后再导入本地访客草稿。')
  }

  nimiSessionState.guestImportPrompt.busy = true
  nimiSessionState.guestImportPrompt.error = null
  const importedProjectIds: Array<string | number> = []

  try {
    const guestDb = createVersatileDexie(GUEST_DB_NAME)
    const guestBundles: ProjectBundle[] = []
    try {
      await guestDb.open()
      const guestProjects = await guestDb.projects.toArray()
      for (const proj of guestProjects) {
        const bundle = await captureProjectBundleFromDb(guestDb, proj.id)
        if (bundle) {
          guestBundles.push(bundle)
        }
      }
    } finally {
      guestDb.close()
    }

    for (const bundle of guestBundles) {
      const newProjectId = await importBundleAsNewProject(bundle)
      importedProjectIds.push(newProjectId)
      // Commit durably to Runtime before clearing guest DB — throws on failure without touching guest DB!
      await commitBookToRuntime(scope, newProjectId)
    }

    // Only clear guest DB after ALL imported books are durably committed to Nimi Runtime.
    await clearGuestDatabase()
    if (activeAccountKey) guestPromptHandledForAccount.add(activeAccountKey)
    nimiSessionState.guestImportPrompt.visible = false
    nimiSessionState.guestImportPrompt.projectCount = 0
    nimiSessionState.guestImportPrompt.projectNames = []
    nimiSessionState.syncState = 'synced'
    nimiSessionState.lastSyncedAt = new Date().toISOString()
    notifyLibraryChanged()
    return { importedCount: importedProjectIds.length }
  } catch (err) {
    // Roll back any partially imported local projects completely so nothing half-imports
    for (const pid of importedProjectIds) {
      await deleteLocalProjectBundle(pid).catch(() => {})
    }
    nimiSessionState.guestImportPrompt.error = err instanceof Error ? err.message : String(err)
    throw err
  } finally {
    nimiSessionState.guestImportPrompt.busy = false
  }
}

/**
 * Explicit user decision: discard local guest drafts (clears `versatile-guest`)
 * without merging into the authenticated Nimi account.
 */
export async function discardGuestDraftImport(): Promise<void> {
  nimiSessionState.guestImportPrompt.busy = true
  nimiSessionState.guestImportPrompt.error = null
  try {
    await clearGuestDatabase()
    if (activeAccountKey) guestPromptHandledForAccount.add(activeAccountKey)
    nimiSessionState.guestImportPrompt.visible = false
    nimiSessionState.guestImportPrompt.projectCount = 0
    nimiSessionState.guestImportPrompt.projectNames = []
  } finally {
    nimiSessionState.guestImportPrompt.busy = false
  }
}

/**
 * Resolve a book conflict via one of three explicit user choices.
 */
export async function resolveBookConflict(
  bookUid: string,
  strategy: 'reload-remote' | 'keep-local' | 'keep-both'
): Promise<void> {
  const scope = getActiveNimiScope()
  if (!scope) throw new Error('需要先连接 Nimi PC 才能处理同步冲突。')
  const conflict = nimiSessionState.activeConflicts.find((c) => c.bookUid === bookUid)
  if (!conflict) return

  if (strategy === 'reload-remote') {
    await resolveConflictReloadRemote(scope, bookUid)
  } else if (strategy === 'keep-local') {
    await resolveConflictKeepLocal(scope, conflict)
  } else {
    await resolveConflictKeepBoth(scope, conflict)
  }

  nimiSessionState.activeConflicts = nimiSessionState.activeConflicts.filter(
    (c) => c.bookUid !== bookUid
  )
  if (nimiSessionState.activeConflicts.length === 0) {
    nimiSessionState.syncState =
      nimiSessionState.pendingDirtyProjectIds.length > 0 ? 'dirty' : 'synced'
    nimiSessionState.syncError = null
    nimiSessionState.lastSyncedAt = new Date().toISOString()
  }
  notifyLibraryChanged()
}

/**
 * Bind listeners onto a `<nimi-shell>` element cleanly.
 * Passive initialization NEVER triggers Nimi login popup or opens Nimi Center.
 */
export function attachToNimiShell(shell: NimiShellElement): () => void {
  if (scopeListenersCleanup) {
    scopeListenersCleanup()
    scopeListenersCleanup = null
  }
  attachedShell = shell
  nimiSessionState.shellReady = Boolean(shell.ready)
  refreshShellSlots(shell)
  refreshChapterLocale()

  const onReady = (ev: Event) => {
    const detail = (
      ev as CustomEvent<{ shell: NimiShellElement; snapshot: NimiAppSessionSnapshot }>
    ).detail
    nimiSessionState.shellReady = true
    refreshShellSlots(shell)
    const scope = shell.scope
    if (scope && !scope.signal.aborted) {
      void handleAuthenticatedScope(scope, detail?.snapshot ?? shell.snapshot, scope.viewKey)
    }
  }

  const onScopeChange = (ev: Event) => {
    const detail = (ev as CustomEvent<{ scope: NimiAppScope | null; viewKey: string | null }>)
      .detail
    const nextScope = detail?.scope ?? null
    const nextViewKey = detail?.viewKey ?? null
    const snapshot = shell.snapshot
    refreshShellSlots(shell)

    if (nextScope && !nextScope.signal.aborted) {
      void handleAuthenticatedScope(nextScope, snapshot, nextViewKey)
      return
    }

    // CRITICAL: On transient Web disconnect, <nimi-shell> emits `nimi:disconnected({ retained: true })`
    // AND immediately `nimi:scope-change({ scope: null, viewKey })` while `snapshot.webView` is non-null.
    // Never purge uncommitted drafts on a retained transient disconnect!
    const shellRetainsView = Boolean(nextViewKey && snapshot?.webView)
    const isRetainedDisconnect =
      shellRetainsView &&
      !snapshot?.pendingRevocation &&
      (snapshot?.identity?.status === 'signed-in' || nimiSessionState.retainedDisconnected)

    if (isRetainedDisconnect) {
      handleRetainedDisconnect()
      return
    }

    // Real sign-out, revocation, or unretained scope teardown: purge private working DB + stores!
    if (nimiSessionState.mode === 'nimi' || activeAccountKey !== null) {
      void purgePrivateSessionAndReturnToGuest(
        snapshot?.pendingRevocation ? 'pending-revocation' : undefined
      )
    } else {
      activeScope = null
      nimiSessionState.connected = false
    }
  }

  const onDisconnected = (ev: Event) => {
    const detail = (ev as CustomEvent<{ manual: boolean; retained: boolean }>).detail
    if (detail?.retained) {
      handleRetainedDisconnect()
    } else if (nimiSessionState.mode === 'nimi' || activeAccountKey !== null) {
      void purgePrivateSessionAndReturnToGuest(detail?.manual ? 'signed-out' : 'disconnected')
    }
  }

  const onRevoked = (ev: Event) => {
    const detail = (ev as CustomEvent<{ reasonCode?: string }>).detail
    void purgePrivateSessionAndReturnToGuest(detail?.reasonCode || 'revoked')
  }

  const onStateChange = (ev: Event) => {
    const detail = (ev as CustomEvent<{ snapshot: NimiAppSessionSnapshot }>).detail
    const snapshot = detail?.snapshot ?? shell.snapshot
    refreshShellSlots(shell)
    if (snapshot?.identity?.status === 'signed-in' && snapshot.identity.user) {
      nimiSessionState.displayName =
        snapshot.identity.user.displayName || snapshot.identity.user.handle || 'Nimi 用户'
      nimiSessionState.handle = snapshot.identity.user.handle || null
    }
    if (
      snapshot?.pendingRevocation &&
      (nimiSessionState.mode === 'nimi' || activeAccountKey !== null)
    ) {
      void purgePrivateSessionAndReturnToGuest('pending-revocation')
    }
  }

  const onSlotChange = (ev: Event) => {
    const detail = (ev as CustomEvent<{ slotId: string; slot: NimiShellSlotState }>).detail
    if (detail?.slotId && detail?.slot) {
      nimiSessionState.slotStates = {
        ...nimiSessionState.slotStates,
        [detail.slotId]: detail.slot
      }
    }
  }

  shell.addEventListener('nimi:ready', onReady)
  shell.addEventListener('nimi:scope-change', onScopeChange)
  shell.addEventListener('nimi:disconnected', onDisconnected)
  shell.addEventListener('nimi:revoked', onRevoked)
  shell.addEventListener('nimi:state-change', onStateChange)
  shell.addEventListener('nimi:slot-change', onSlotChange)

  // Register working-replica rebuild callback so Runtime re-hydrates automatically if a clean replica was corrupted
  onWorkingReplicaRebuilt(async () => {
    const scope = getActiveNimiScope()
    if (scope && nimiSessionState.mode === 'nimi') {
      await hydrateLibraryFromRuntime(scope)
      notifyLibraryChanged()
    }
  })

  // Passive initial check (NEVER calls requireNimiRuntime without silent: true!)
  if (shell.scope && !shell.scope.signal.aborted) {
    void handleAuthenticatedScope(shell.scope, shell.snapshot, shell.scope.viewKey)
  }

  scopeListenersCleanup = () => {
    shell.removeEventListener('nimi:ready', onReady)
    shell.removeEventListener('nimi:scope-change', onScopeChange)
    shell.removeEventListener('nimi:disconnected', onDisconnected)
    shell.removeEventListener('nimi:revoked', onRevoked)
    shell.removeEventListener('nimi:state-change', onStateChange)
    shell.removeEventListener('nimi:slot-change', onSlotChange)
  }

  return scopeListenersCleanup
}

/**
 * Passive startup hook called once at app mount.
 * Waits for `<nimi-shell>` if mounted in DOM without EVER opening Nimi Center.
 */
export async function initNimiSession(root?: ParentNode): Promise<void> {
  if (initialized) return
  initialized = true

  const existing = getNimiShell(root)
  if (existing) {
    attachToNimiShell(existing)
    return
  }

  if (typeof document === 'undefined') return
  try {
    const shell = await waitForNimiShell({ root, timeoutMs: 10_000 })
    attachToNimiShell(shell)
  } catch {
    // Running outside Nimi host or in test environment: stay in isolated guest mode cleanly.
  }
}

/** Test helper to reset module-level session state cleanly between Vitest cases. */
export function __resetNimiSessionForTest(): void {
  if (scopeListenersCleanup) {
    scopeListenersCleanup()
    scopeListenersCleanup = null
  }
  attachedShell = null
  activeScope = null
  activeAccountKey = null
  activeAccountDb = null
  initialized = false
  guestPromptHandledForAccount = new Set()
  inFlightAbortController?.abort()
  inFlightAbortController = null
  activePurgePromise = null
  resetManagedStorageTracking()
  nimiSessionState.shellReady = false
  nimiSessionState.mode = 'guest'
  nimiSessionState.connected = false
  nimiSessionState.retainedDisconnected = false
  nimiSessionState.accountKey = null
  nimiSessionState.displayName = '本地访客'
  nimiSessionState.handle = null
  nimiSessionState.syncState = 'guest-local'
  nimiSessionState.lastSyncedAt = null
  nimiSessionState.syncError = null
  nimiSessionState.pendingDirtyProjectIds = []
  nimiSessionState.activeConflicts = []
  nimiSessionState.guestImportPrompt = {
    visible: false,
    projectCount: 0,
    projectNames: [],
    busy: false,
    error: null
  }
  nimiSessionState.revokedReason = null
  nimiSessionState.sessionEpoch = 0
  nimiSessionState.slotStates = {}
}
