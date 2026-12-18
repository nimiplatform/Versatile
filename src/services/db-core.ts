import Dexie, { type Table } from 'dexie'
import { reactive } from 'vue'
import { SCHEMA_VERSIONS } from './db-schema'
import { MIGRATIONS } from './db-migrations'
import { DEFAULT_VOLUME_COLOR } from '../config/volumeColors'

// Demo account (test/test123) seeds on empty DB in dev/test only — never in production builds.
const DEV_MODE = import.meta.env.DEV === true

export const GUEST_DB_NAME = 'versatile-guest'
export const ACCOUNT_DB_PREFIX = 'versatile-account-'

/**
 * Row shapes are not modelled yet — every table is `any`-rowed. What this buys us is
 * *table-name* safety: `db.charcters` is a compile error, `db.characters` is not.
 */
export type VersatileTable = Table<any, any>

/** Every table declared across all `SCHEMA_VERSIONS` in `db-schema.ts`. */
export interface VersatileTables {
  aiResponseCache: VersatileTable
  analysisQueue: VersatileTable
  annotations: VersatileTable
  authorProfile: VersatileTable
  branches: VersatileTable
  chapterDigests: VersatileTable
  characterRelationships: VersatileTable
  characters: VersatileTable
  chatSessions: VersatileTable
  contentVectors: VersatileTable
  dailyGoals: VersatileTable
  dialogueIndex: VersatileTable
  embeddingCache: VersatileTable
  entityStates: VersatileTable
  evalPreferences: VersatileTable
  evalResults: VersatileTable
  genRuns: VersatileTable
  generationCallLedger: VersatileTable
  graphCheckpoints: VersatileTable
  agentDecisions: VersatileTable
  generatedStories: VersatileTable
  projectCovers: VersatileTable
  compileEditions: VersatileTable
  graphEdges: VersatileTable
  graphGroupsV2: VersatileTable
  humanReviewStudies: VersatileTable
  humanReviewSessions: VersatileTable
  humanReviewResponses: VersatileTable
  graphNodeInstances: VersatileTable
  graphNodeParents: VersatileTable
  graphNodePositions: VersatileTable
  groupEdges: VersatileTable
  locations: VersatileTable
  manuscripts: VersatileTable
  optimizationSessions: VersatileTable
  pendingDeletions: VersatileTable
  plotThreads: VersatileTable
  sceneDigests: VersatileTable
  sceneLabels: VersatileTable
  projectBlurbs: VersatileTable
  projects: VersatileTable
  researchChunks: VersatileTable
  researchDocuments: VersatileTable
  researchTags: VersatileTable
  revisionComments: VersatileTable
  sections: VersatileTable
  sessionArchive: VersatileTable
  snapshots: VersatileTable
  snippets: VersatileTable
  sparkHistory: VersatileTable
  storyDocuments: VersatileTable
  storyElements: VersatileTable
  storyShapeAnalysis: VersatileTable
  storyStateSnapshots: VersatileTable
  subsections: VersatileTable
  users: VersatileTable
  voiceProfiles: VersatileTable
  volumeDigests: VersatileTable
  volumeEntities: VersatileTable
  volumes: VersatileTable
}

export type VersatileDB = Dexie & VersatileTables

export interface RecoveryOutcome {
  recovered: boolean
  deletedLocalReplica: boolean
  backupSaved: boolean
  requiresManualRecovery: boolean
  error?: string
}

const safeReactive = <T extends object>(target: T): T =>
  typeof reactive === 'function' ? (reactive(target) as T) : target

export const dbRecoveryState = safeReactive({
  corrupted: false,
  dbName: GUEST_DB_NAME,
  backupSaved: false,
  canRebuildFromRuntime: false,
  message: ''
})

export function accountDbName(accountKeyHash: string): string {
  const safe = accountKeyHash.replace(/[^a-z0-9_-]/gi, '').slice(0, 48) || 'default'
  return `${ACCOUNT_DB_PREFIX}${safe}`
}

export function isAccountWorkingReplicaName(name: string): boolean {
  return typeof name === 'string' && name.startsWith(ACCOUNT_DB_PREFIX)
}

export function createVersatileDexie(dbName: string): VersatileDB {
  const instance = new Dexie(dbName) as VersatileDB
  for (const { version, stores } of SCHEMA_VERSIONS) {
    let v = instance.version(version).stores(stores as Record<string, string | null>)
    const upgrade = MIGRATIONS[version as keyof typeof MIGRATIONS]
    if (upgrade) v = v.upgrade(upgrade)
  }

  instance.on('ready', async () => {
    const volumeCount = await instance.volumes.count()
    if (volumeCount === 0) {
      await instance.volumes.add({
        title: 'Default',
        description: 'Default volume for all content',
        color: DEFAULT_VOLUME_COLOR,
        sectionIds: []
      })
    }

    if (DEV_MODE && import.meta.env.MODE === 'test') {
      const userCount = await instance.users.count()
      if (userCount === 0) {
        const testUser = await instance.users.add({
          username: 'test',
          passwordHash: 'ecd71870d1963316a97e3ac3408c9835ad8cf0f3c1bc703527c30265534f75ae',
          displayName: 'Test User',
          createdAt: new Date().toISOString()
        })
        const projectsWithoutUser = await instance.projects.filter((p: any) => !p.userId).toArray()
        for (const p of projectsWithoutUser) {
          await instance.projects.update(p.id, { userId: testUser })
        }
      }
    }
  })

  return instance
}

let _activeDbName = GUEST_DB_NAME
let _activeDb: VersatileDB = createVersatileDexie(GUEST_DB_NAME)
let _replicaBackedByRuntime = false
let _hasUncommittedLocalChanges = false
let _onReplicaRebuilt: (() => Promise<void> | void) | null = null

export function getActiveDbName(): string {
  return _activeDbName
}

export function getActiveDexie(): VersatileDB {
  return _activeDb
}

export function isRebuildableWorkingReplica(name: string = _activeDbName): boolean {
  return isAccountWorkingReplicaName(name) && _replicaBackedByRuntime
}

export function setReplicaRuntimeBacking(backed: boolean): void {
  _replicaBackedByRuntime = backed && isAccountWorkingReplicaName(_activeDbName)
}

export function setUncommittedLocalChanges(dirty: boolean): void {
  _hasUncommittedLocalChanges = Boolean(dirty)
}

export function hasUncommittedLocalChanges(): boolean {
  return _hasUncommittedLocalChanges
}

export function onWorkingReplicaRebuilt(handler: (() => Promise<void> | void) | null): () => void {
  _onReplicaRebuilt = handler
  return () => {
    if (_onReplicaRebuilt === handler) _onReplicaRebuilt = null
  }
}

/**
 * Live proxy over the currently active isolated Dexie database (`versatile-guest`
 * when disconnected, or `versatile-account-<hash>` when connected to Nimi Runtime).
 * All existing `db.*` services transparently follow account/guest isolation switches.
 */
export const db: VersatileDB = new Proxy({} as VersatileDB, {
  get(_target, prop) {
    const value = Reflect.get(_activeDb, prop, _activeDb)
    return typeof value === 'function' ? value.bind(_activeDb) : value
  },
  set(_target, prop, value) {
    return Reflect.set(_activeDb, prop, value, _activeDb)
  },
  has(_target, prop) {
    return Reflect.has(_activeDb, prop)
  },
  ownKeys() {
    return Reflect.ownKeys(_activeDb)
  },
  getOwnPropertyDescriptor(_target, prop) {
    return Reflect.getOwnPropertyDescriptor(_activeDb, prop)
  }
})

/**
 * Table lookup by runtime-computed name. Use this instead of `db[name]`.
 */
export function table(name: string): VersatileTable {
  return (_activeDb as unknown as Record<string, VersatileTable>)[name]
}

const recoveryFlag = 'versatile_db_recovery'

/**
 * Backup file name for pre-recovery exports. Pure (takes the date) so the
 * recovery path's naming is unit-testable without touching Blob/URL.
 */
export function backupFileName(at: Date = new Date()): string {
  return `versatile-recovery-${at.toISOString().split('T')[0]}.json`
}

/**
 * Save a database dump through the browser download shelf.
 */
export function downloadBackup(dump: Record<string, unknown[]>): boolean {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return false
  try {
    const blob = new Blob([JSON.stringify(dump)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = backupFileName()
    anchor.style.display = 'none'
    const host =
      (document.activeElement instanceof Element
        ? document.activeElement.closest('[role="dialog"]')
        : null) ??
      document.querySelector('[role="dialog"]') ??
      document.body
    host.appendChild(anchor)
    anchor.click()
    anchor.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    return true
  } catch {
    return false
  }
}

async function deleteIndexedDbByName(name: string): Promise<void> {
  await Dexie.delete(name)
}

/**
 * Safe corruption recovery:
 * - NEVER deletes a guest database (`versatile-guest`) automatically, especially not when backup fails.
 * - NEVER deletes a working replica that holds uncommitted local changes when backup fails.
 * - ONLY automatically resets a rebuildable Runtime-backed working replica (`versatile-account-*`)
 *   when durable state lives safely in Nimi Runtime and there are no uncommitted local changes.
 */
export async function recoverCorruptedDatabase(
  err: Error,
  options: {
    targetDb?: VersatileDB
    exportFn?: () => Promise<Record<string, unknown[]>>
    downloadFn?: (dump: Record<string, unknown[]>) => boolean
    deleteFn?: (name: string) => Promise<void>
  } = {}
): Promise<RecoveryOutcome> {
  const target = options.targetDb ?? _activeDb
  const targetName = target.name
  const exportFn = options.exportFn ?? (() => exportDatabase(target))
  const downloadFn = options.downloadFn ?? downloadBackup
  const deleteFn = options.deleteFn ?? deleteIndexedDbByName

  const rebuildable = isRebuildableWorkingReplica(targetName) && !_hasUncommittedLocalChanges

  // Case 1: Clean rebuildable working replica backed by durable Nimi Runtime storage.
  // Safe to wipe local working replica ONLY (durable Runtime state is never touched).
  if (rebuildable) {
    console.warn(
      `[DB] Working replica "${targetName}" corrupted (${err.name}); rebuilding from Nimi Runtime.`
    )
    try {
      target.close()
    } catch {
      // ignore close error on broken handle
    }
    await deleteFn(targetName)
    if (target === _activeDb) {
      _activeDb = createVersatileDexie(targetName)
      _ready = _activeDb.open().then(() => {
        try {
          localStorage.removeItem(recoveryFlag)
        } catch {
          // ignore storage errors
        }
      })
      await _ready
      if (_onReplicaRebuilt) {
        await _onReplicaRebuilt()
      }
    }
    dbRecoveryState.corrupted = false
    dbRecoveryState.dbName = targetName
    dbRecoveryState.backupSaved = false
    dbRecoveryState.canRebuildFromRuntime = true
    dbRecoveryState.message = ''
    return {
      recovered: true,
      deletedLocalReplica: true,
      backupSaved: false,
      requiresManualRecovery: false
    }
  }

  // Case 2: Guest database or working replica with uncommitted local edits.
  // Attempt backup, and NEVER silently delete the database (especially if backup fails).
  let backupSaved = false
  try {
    const dump = await exportFn()
    backupSaved = downloadFn(dump)
  } catch (backupErr) {
    console.warn(
      '[DB] Pre-recovery backup failed; preserving local database untouched for manual recovery:',
      backupErr instanceof Error ? backupErr.message : String(backupErr)
    )
    backupSaved = false
  }

  try {
    target.close()
  } catch {
    // ignore close error
  }

  dbRecoveryState.corrupted = true
  dbRecoveryState.dbName = targetName
  dbRecoveryState.backupSaved = backupSaved
  dbRecoveryState.canRebuildFromRuntime =
    isAccountWorkingReplicaName(targetName) && _replicaBackedByRuntime
  dbRecoveryState.message = backupSaved
    ? '本地数据库打开失败，已尝试导出备份。为避免数据丢失，系统不会自动清空本地库，请使用数据库恢复工具处理。'
    : '本地数据库打开失败且自动备份未完成。为保护本地草稿，系统已中止清空操作，请手动导出或检查浏览器存储。'

  return {
    recovered: false,
    deletedLocalReplica: false,
    backupSaved,
    requiresManualRecovery: true,
    error: err.message
  }
}

let _ready: Promise<void> | undefined
export async function ready(): Promise<void> {
  if (!_ready) {
    _ready = _activeDb
      .open()
      .then(() => {
        try {
          localStorage.removeItem(recoveryFlag)
        } catch {
          // ignore
        }
        dbRecoveryState.corrupted = false
        dbRecoveryState.dbName = _activeDbName
        dbRecoveryState.message = ''
      })
      .catch(async (err: Error) => {
        const outcome = await recoverCorruptedDatabase(err)
        if (!outcome.recovered) {
          console.error(
            '[DB] Database open failed; destructive auto-reset blocked to protect user data:',
            err
          )
        }
      })
  }
  return _ready
}

/**
 * Switch the active Dexie database (e.g. between `versatile-guest` and `versatile-account-<hash>`).
 * Optionally purges the previous account working database (never purges `versatile-guest`).
 */
export async function switchActiveDatabase(
  nextDbName: string,
  options: { purgePrevious?: boolean; backedByRuntime?: boolean } = {}
): Promise<VersatileDB> {
  const prevName = _activeDbName
  const prevDb = _activeDb

  if (prevName === nextDbName) {
    if (options.backedByRuntime !== undefined) {
      setReplicaRuntimeBacking(options.backedByRuntime)
    }
    if (!_activeDb.isOpen()) {
      await _activeDb.open()
    }
    return _activeDb
  }

  try {
    prevDb.close()
  } catch {
    // ignore close failures
  }

  if (options.purgePrevious && isAccountWorkingReplicaName(prevName)) {
    await deleteIndexedDbByName(prevName).catch((err) => {
      console.warn(`[DB] Failed to purge previous working DB "${prevName}":`, err)
    })
  }

  _activeDbName = nextDbName
  _activeDb = createVersatileDexie(nextDbName)
  _replicaBackedByRuntime = Boolean(
    options.backedByRuntime && isAccountWorkingReplicaName(nextDbName)
  )
  _hasUncommittedLocalChanges = false
  _ready = _activeDb.open().then(() => {
    dbRecoveryState.corrupted = false
    dbRecoveryState.dbName = _activeDbName
    dbRecoveryState.message = ''
  })
  await _ready
  return _activeDb
}

/**
 * Purge a private account working replica database (`versatile-account-*`).
 * Refuses to delete `versatile-guest`.
 */
export async function purgeAccountWorkingDatabase(targetName?: string): Promise<boolean> {
  const nameToPurge = targetName ?? _activeDbName
  if (!isAccountWorkingReplicaName(nameToPurge)) {
    return false
  }
  if (_activeDbName === nameToPurge) {
    await switchActiveDatabase(GUEST_DB_NAME, { purgePrevious: true, backedByRuntime: false })
    return true
  }
  await deleteIndexedDbByName(nameToPurge)
  return true
}

/**
 * Inspect whether the isolated `versatile-guest` database contains non-empty user projects.
 */
export async function inspectGuestDatabase(): Promise<{
  count: number
  projectNames: string[]
  projectIds: Array<string | number>
}> {
  if (_activeDbName === GUEST_DB_NAME) {
    if (!_activeDb.isOpen()) await _activeDb.open()
    const projects = await _activeDb.projects.toArray()
    return {
      count: projects.length,
      projectNames: projects.map((p: any) => String(p.name || 'Untitled')),
      projectIds: projects.map((p: any) => p.id)
    }
  }
  const guestDb = createVersatileDexie(GUEST_DB_NAME)
  try {
    await guestDb.open()
    const projects = await guestDb.projects.toArray()
    return {
      count: projects.length,
      projectNames: projects.map((p: any) => String(p.name || 'Untitled')),
      projectIds: projects.map((p: any) => p.id)
    }
  } finally {
    guestDb.close()
  }
}

/**
 * Read a full export dump of the `versatile-guest` database (used only when the
 * user explicitly chooses to import guest drafts into a connected Nimi account).
 */
export async function exportGuestDatabase(): Promise<Record<string, unknown[]>> {
  if (_activeDbName === GUEST_DB_NAME) {
    if (!_activeDb.isOpen()) await _activeDb.open()
    return exportDatabase(_activeDb)
  }
  const guestDb = createVersatileDexie(GUEST_DB_NAME)
  try {
    await guestDb.open()
    return await exportDatabase(guestDb)
  } finally {
    guestDb.close()
  }
}

/**
 * Clear all user rows from `versatile-guest` (called only after explicit user choice:
 * either after confirmed import or explicit discard).
 */
export async function clearGuestDatabase(): Promise<void> {
  const clearTables = async (target: VersatileDB) => {
    await target.transaction('rw', target.tables, async () => {
      for (const tbl of target.tables) {
        await tbl.clear()
      }
    })
  }
  if (_activeDbName === GUEST_DB_NAME) {
    if (!_activeDb.isOpen()) await _activeDb.open()
    await clearTables(_activeDb)
    return
  }
  const guestDb = createVersatileDexie(GUEST_DB_NAME)
  try {
    await guestDb.open()
    await clearTables(guestDb)
  } finally {
    guestDb.close()
  }
}

export async function exportDatabase(target: VersatileDB = _activeDb) {
  const dump: Record<string, unknown[]> = {}
  for (const tbl of target.tables) {
    dump[tbl.name] = await tbl.toArray()
  }
  return dump
}

export async function importDatabase(
  data: Record<string, unknown[]>,
  target: VersatileDB = _activeDb
) {
  await target.transaction('rw', target.tables, async () => {
    for (const tbl of target.tables) {
      await tbl.clear()
      const rows = data[tbl.name]
      if (rows && rows.length > 0) {
        await tbl.bulkAdd(rows)
      }
    }
  })
}
