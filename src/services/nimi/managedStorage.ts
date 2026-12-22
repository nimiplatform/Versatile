import type { NimiAppScope } from '@nimiplatform/app-shell'
import {
  db,
  table,
  getActiveDbName,
  setUncommittedLocalChanges,
  type VersatileDB,
  type VersatileTable
} from '../db-core'

export type NimiAppRuntimeClient = NimiAppScope['client']

export const RUNTIME_LIBRARY_INDEX_PATH = 'library/index.json'
export const MAX_STORAGE_JSON_BYTES = 240 * 1024 // Safegard under Runtime's 256 KiB single-JSON ceiling
export const KNOWLEDGE_CHUNK_TARGET_BYTES = 180 * 1024

/**
 * Every Dexie table scoped by `projectId` that represents durable author data.
 * Rebuildable caches (`aiResponseCache`, `embeddingCache`, `contentVectors`,
 * `analysisQueue`, `graphCheckpoints`) are deliberately excluded.
 */
export const PROJECT_KNOWLEDGE_TABLES = [
  'characters',
  'characterRelationships',
  'locations',
  'plotThreads',
  'storyElements',
  'graphEdges',
  'groupEdges',
  'graphGroupsV2',
  'graphNodeInstances',
  'graphNodeParents',
  'graphNodePositions',
  'voiceProfiles',
  'storyDocuments',
  'researchDocuments',
  'researchTags',
  'sceneDigests',
  'chapterDigests',
  'volumeDigests',
  'entityStates',
  'dialogueIndex',
  'storyShapeAnalysis',
  'authorProfile',
  'projectBlurbs',
  'compileEditions',
  'dailyGoals',
  'annotations',
  'revisionComments',
  'snippets',
  'sparkHistory',
  'evalResults',
  'evalPreferences',
  'optimizationSessions',
  'chatSessions',
  'generatedStories',
  'storyStateSnapshots',
  'sessionArchive',
  'generationCallLedger'
] as const

export interface BlobRef {
  path: string
  sha256: string
  sizeBytes: number
}

export interface SceneBlobRef extends BlobRef {
  id: string | number
  sectionId: string | number
  branchId?: string | number | null
}

export interface SnapshotBlobRef extends BlobRef {
  id: string | number
  chapterId: string | number
  timestamp: string
  label: string
}

export interface BookManifestV1 {
  schemaVersion: 1
  bookUid: string
  revision: number
  updatedAt: string
  project: Record<string, unknown>
  blobs: {
    structure: BlobRef
    scenes: SceneBlobRef[]
    snapshots: SnapshotBlobRef[]
    knowledge: BlobRef[]
  }
}

export type LibraryCatalogEntry = {
  bookUid: string
  name: string
  genre?: string
  wordCount: number
  updatedAt: string
  manifestPath: string
  manifestSha256: string
  revision: number
}

export type LibraryCatalogV1 = {
  schemaVersion: 1
  updatedAt: string
  books: LibraryCatalogEntry[]
}

export interface ProjectBundle {
  bookUid: string
  project: Record<string, unknown>
  manuscripts: Record<string, unknown>[]
  volumes: Record<string, unknown>[]
  volumeEntities: Record<string, unknown>[]
  branches: Record<string, unknown>[]
  sections: Record<string, unknown>[]
  subsections: Record<string, unknown>[]
  snapshots: Record<string, unknown>[]
  knowledge: Record<string, Record<string, unknown>[]>
}

export interface BookConflictRecord {
  bookUid: string
  projectId: string | number
  expectedSha256: string | null
  remoteSha256: string | null
  remoteUpdatedAt: string | null
  localBundle: ProjectBundle
  remoteManifest: BookManifestV1 | null
  remoteBundle: ProjectBundle | null
}

export class ManifestConflictError extends Error {
  readonly code = 'MANIFEST_CONFLICT'
  readonly conflict: BookConflictRecord

  constructor(message: string, conflict: BookConflictRecord) {
    super(message)
    this.name = 'ManifestConflictError'
    this.conflict = conflict
  }
}

export function isManifestConflictError(err: unknown): err is ManifestConflictError {
  return (
    err instanceof ManifestConflictError ||
    (Boolean(err) &&
      typeof err === 'object' &&
      (err as { code?: unknown }).code === 'MANIFEST_CONFLICT')
  )
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

// Session-scoped tracking of manifest SHA-256 and already-uploaded immutable blobs.
const manifestShaByBook = new Map<string, string>()
const manifestRevisionByBook = new Map<string, number>()
const uploadedBlobPaths = new Set<string>()

export function resetManagedStorageTracking(): void {
  manifestShaByBook.clear()
  manifestRevisionByBook.clear()
  uploadedBlobPaths.clear()
}

export function getKnownManifestSha256(bookUid: string): string | null {
  return manifestShaByBook.get(bookUid) ?? null
}

export function setKnownManifestSha256(bookUid: string, sha256: string, revision = 1): void {
  manifestShaByBook.set(bookUid, sha256)
  manifestRevisionByBook.set(bookUid, revision)
}

export function normalizeBookUid(raw?: unknown): string {
  if (typeof raw === 'string' && /^book-[a-z0-9_-]{4,64}$/i.test(raw.trim())) {
    return raw.trim()
  }
  const random =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '')
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
  return `book-${random}`
}

export function bookManifestPath(bookUid: string): string {
  return `books/${bookUid}/manifest.json`
}

export function bookBlobPath(bookUid: string, kind: string, sha256: string): string {
  const hex = sha256.startsWith('sha256:') ? sha256.slice('sha256:'.length) : sha256
  return `books/${bookUid}/blobs/${kind}-${hex}.json`
}

export async function sha256Bytes(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer)
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
  return `sha256:${hex}`
}

function encodeJson(value: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(value))
}

function decodeJson<T>(bytes: Uint8Array): T {
  return JSON.parse(decoder.decode(bytes)) as T
}

function isNotFoundError(err: unknown): boolean {
  const rawMsg = String((err as { message?: unknown })?.message ?? err ?? '').toLowerCase()
  const normMsg = rawMsg.replace(/[-_]/g, ' ')
  const rawCode = String(
    (err as { code?: unknown; reasonCode?: unknown })?.reasonCode ??
      (err as { code?: unknown })?.code ??
      ''
  )
  const normCode = rawCode.replace(/-/g, '_').toUpperCase()
  const status =
    (err as { status?: unknown; statusCode?: unknown })?.status ??
    (err as { statusCode?: unknown })?.statusCode
  return (
    normCode === 'APP_STORAGE_ENTRY_NOT_FOUND' ||
    normCode === 'NOT_FOUND' ||
    normCode.includes('NOT_FOUND') ||
    normCode.includes('ENOENT') ||
    status === 404 ||
    rawMsg.includes('app_storage_entry_not_found') ||
    normMsg.includes('not found') ||
    normMsg.includes('enoent') ||
    normMsg.includes('does not exist') ||
    normMsg.includes('no such')
  )
}

function isPreconditionOrConflictError(err: unknown): boolean {
  const rawMsg = String((err as { message?: unknown })?.message ?? err ?? '').toLowerCase()
  const normMsg = rawMsg.replace(/[-_]/g, ' ')
  const rawCode = String(
    (err as { code?: unknown; reasonCode?: unknown })?.reasonCode ??
      (err as { code?: unknown })?.code ??
      ''
  )
  const normCode = rawCode.replace(/-/g, '_').toLowerCase()
  const status =
    (err as { status?: unknown; statusCode?: unknown })?.status ??
    (err as { statusCode?: unknown })?.statusCode
  return (
    status === 409 ||
    status === 412 ||
    normMsg.includes('conflict') ||
    normMsg.includes('precondition') ||
    rawMsg.includes('expectedsha256') ||
    normMsg.includes('sha256 mismatch') ||
    normMsg.includes('already exists') ||
    normMsg.includes('412') ||
    normMsg.includes('409') ||
    normCode.includes('conflict') ||
    normCode.includes('precondition') ||
    normCode.includes('already_exists') ||
    normCode.includes('mismatch')
  )
}

async function readAssetBytes(
  assets: NimiAppRuntimeClient['storage']['assets'],
  relativePath: string
): Promise<{ bytes: Uint8Array; sha256: string }> {
  const result = await assets.read({ relativePath })
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of result.body) {
    chunks.push(chunk)
    total += chunk.byteLength
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  const actualSha = await sha256Bytes(out)
  if (result.asset?.sha256 && actualSha !== result.asset.sha256) {
    throw new Error(
      `Asset integrity check failed for ${relativePath}: expected ${result.asset.sha256}, got ${actualSha}`
    )
  }
  return { bytes: out, sha256: actualSha }
}

async function readVerifiedBlob<T>(
  assets: NimiAppRuntimeClient['storage']['assets'],
  ref: BlobRef
): Promise<T> {
  const { bytes, sha256 } = await readAssetBytes(assets, ref.path)
  if (sha256 !== ref.sha256) {
    throw new Error(`Blob digest mismatch at ${ref.path}: expected ${ref.sha256}, got ${sha256}`)
  }
  return decodeJson<T>(bytes)
}

async function uploadContentBlob(
  assets: NimiAppRuntimeClient['storage']['assets'],
  bookUid: string,
  kind: string,
  payload: unknown
): Promise<BlobRef> {
  const bytes = encodeJson(payload)
  const digest = await sha256Bytes(bytes)
  const relativePath = bookBlobPath(bookUid, kind, digest)

  if (!uploadedBlobPaths.has(relativePath)) {
    const written = await assets.write({
      relativePath,
      body: bytes,
      mediaType: 'application/json',
      overwrite: true
    })
    if (written.sha256 && written.sha256 !== digest) {
      throw new Error(`Uploaded blob digest mismatch for ${relativePath}`)
    }
    uploadedBlobPaths.add(relativePath)
  }

  return {
    path: relativePath,
    sha256: digest,
    sizeBytes: bytes.byteLength
  }
}

/**
 * Partition knowledge rows into bounded JSON chunks so even massive story bibles
 * and digest histories upload cleanly as immutable blobs.
 */
function chunkKnowledgeTables(
  knowledge: Record<string, Record<string, unknown>[]>
): Array<Record<string, Record<string, unknown>[]>> {
  const chunks: Array<Record<string, Record<string, unknown>[]>> = []
  let current: Record<string, Record<string, unknown>[]> = {}
  let currentSize = 2

  const flush = () => {
    if (Object.keys(current).length > 0) {
      chunks.push(current)
      current = {}
      currentSize = 2
    }
  }

  for (const [tblName, rows] of Object.entries(knowledge)) {
    if (!rows || rows.length === 0) continue
    for (const row of rows) {
      const rowBytes = encodeJson(row).byteLength + 2
      if (currentSize + rowBytes > KNOWLEDGE_CHUNK_TARGET_BYTES && currentSize > 2) {
        flush()
      }
      if (!current[tblName]) current[tblName] = []
      current[tblName].push(row)
      currentSize += rowBytes
    }
  }
  flush()
  return chunks.length > 0 ? chunks : [{}]
}

/**
 * Capture a single consistent point-in-time bundle of a project (structure, prose,
 * branches, snapshots, and all knowledge tables) from ANY VersatileDB instance
 * inside one read-only Dexie transaction.
 */
export async function captureProjectBundleFromDb(
  sourceDb: VersatileDB,
  projectId: string | number
): Promise<ProjectBundle | null> {
  const allTables = [
    sourceDb.projects,
    sourceDb.manuscripts,
    sourceDb.volumes,
    sourceDb.volumeEntities,
    sourceDb.branches,
    sourceDb.sections,
    sourceDb.subsections,
    sourceDb.snapshots,
    ...PROJECT_KNOWLEDGE_TABLES.map((name) => sourceDb[name]).filter(Boolean)
  ]

  let captured: ProjectBundle | null = null
  let assignedBookUid: string | null = null

  await sourceDb.transaction('r', allTables, async () => {
    const project = (await sourceDb.projects.get(projectId)) as Record<string, unknown> | undefined
    if (!project) return

    const bookUid = normalizeBookUid(project.bookUid)
    if (project.bookUid !== bookUid) {
      assignedBookUid = bookUid
    }

    const [manuscripts, volumes, branches, sections, subsections, snapshots] = await Promise.all([
      sourceDb.manuscripts.where('projectId').equals(projectId).toArray(),
      sourceDb.volumes.where('projectId').equals(projectId).toArray(),
      sourceDb.branches.where('projectId').equals(projectId).toArray(),
      sourceDb.sections.where('projectId').equals(projectId).toArray(),
      sourceDb.subsections.where('projectId').equals(projectId).toArray(),
      sourceDb.snapshots.where('projectId').equals(projectId).toArray()
    ])

    const volumeIds = new Set(volumes.map((v) => v.id))
    const volumeEntities =
      volumeIds.size > 0
        ? (await sourceDb.volumeEntities.toArray()).filter((ve) => volumeIds.has(ve.volumeId))
        : []

    const knowledge: Record<string, Record<string, unknown>[]> = {}
    for (const tblName of PROJECT_KNOWLEDGE_TABLES) {
      const tbl = sourceDb[tblName]
      if (!tbl) continue
      try {
        const rows = await tbl.where('projectId').equals(projectId).toArray()
        if (rows.length > 0) knowledge[tblName] = rows
      } catch {
        const rows = (await tbl.toArray()).filter((r) => r?.projectId === projectId)
        if (rows.length > 0) knowledge[tblName] = rows
      }
    }

    captured = {
      bookUid,
      project: { ...project, bookUid },
      manuscripts,
      volumes,
      volumeEntities,
      branches,
      sections,
      subsections,
      snapshots,
      knowledge
    }
  })

  if (captured && assignedBookUid) {
    await sourceDb.projects.update(projectId, { bookUid: assignedBookUid }).catch(() => {})
  }

  return captured
}

export async function captureProjectBundle(
  projectId: string | number
): Promise<ProjectBundle | null> {
  return captureProjectBundleFromDb(db, projectId)
}

/**
 * Delete a project and all its associated rows in the active DB inside one atomic transaction.
 */
export async function deleteLocalProjectBundle(projectId: string | number): Promise<void> {
  const allTables = [
    db.projects,
    db.manuscripts,
    db.volumes,
    db.volumeEntities,
    db.branches,
    db.sections,
    db.subsections,
    db.snapshots,
    ...PROJECT_KNOWLEDGE_TABLES.map((name) => table(name)).filter(Boolean)
  ]
  await db.transaction('rw', allTables, async () => {
    const existingVolumes = await db.volumes.where('projectId').equals(projectId).toArray()
    const existingVolIds = new Set(existingVolumes.map((v) => v.id))
    if (existingVolIds.size > 0) {
      const staleVe = (await db.volumeEntities.toArray())
        .filter((ve) => existingVolIds.has(ve.volumeId))
        .map((ve) => ve.id)
      if (staleVe.length) await db.volumeEntities.bulkDelete(staleVe)
    }

    await db.projects.delete(projectId)
    await db.manuscripts.where('projectId').equals(projectId).delete()
    await db.volumes.where('projectId').equals(projectId).delete()
    await db.branches.where('projectId').equals(projectId).delete()
    await db.sections.where('projectId').equals(projectId).delete()
    await db.subsections.where('projectId').equals(projectId).delete()
    await db.snapshots.where('projectId').equals(projectId).delete()

    for (const tblName of PROJECT_KNOWLEDGE_TABLES) {
      const tbl = table(tblName)
      if (!tbl) continue
      try {
        await tbl.where('projectId').equals(projectId).delete()
      } catch {
        const staleIds = (await tbl.toArray())
          .filter((r) => r?.projectId === projectId)
          .map((r) => r.id)
        if (staleIds.length) await tbl.bulkDelete(staleIds)
      }
    }
  })
}

function stripAutoPk(row: Record<string, unknown>, tbl: VersatileTable): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(row)) as Record<string, unknown>
  const pk = tbl?.schema?.primKey
  if (pk?.auto && typeof pk.keyPath === 'string') {
    delete copy[pk.keyPath]
  }
  return copy
}

function remapId<T>(map: Map<unknown, unknown>, id: T): T {
  if (id === undefined || id === null) return id
  return (map.has(id) ? map.get(id) : id) as T
}

/**
 * Losslessly import a ProjectBundle into the active working DB as a distinct new project
 * with collision-free local IDs and full foreign-key remapping across branches, scenes,
 * snapshots, story bible entities, digests, and entity states.
 */
export async function importBundleAsNewProject(
  bundle: ProjectBundle,
  overrides: { name?: string; bookUid?: string } = {}
): Promise<string | number> {
  const newBookUid = overrides.bookUid || normalizeBookUid()
  const allTables = [
    db.projects,
    db.manuscripts,
    db.volumes,
    db.volumeEntities,
    db.branches,
    db.sections,
    db.subsections,
    db.snapshots,
    ...PROJECT_KNOWLEDGE_TABLES.map((name) => table(name)).filter(Boolean)
  ]

  let newProjectId!: string | number
  await db.transaction('rw', allTables, async () => {
    const projectCopy = stripAutoPk(bundle.project, db.projects)
    projectCopy.bookUid = newBookUid
    if (overrides.name !== undefined) {
      projectCopy.name = overrides.name
    }
    newProjectId = await db.projects.add(projectCopy)

    const volumeIdMap = new Map<unknown, unknown>()
    const branchIdMap = new Map<unknown, unknown>()
    const sectionIdMap = new Map<unknown, unknown>()
    const subsectionIdMap = new Map<unknown, unknown>()
    const snapshotIdMap = new Map<unknown, unknown>()
    const charIdMap = new Map<unknown, unknown>()
    const locIdMap = new Map<unknown, unknown>()
    const threadIdMap = new Map<unknown, unknown>()

    for (const ms of bundle.manuscripts || []) {
      const row = stripAutoPk(ms, db.manuscripts)
      row.projectId = newProjectId
      await db.manuscripts.add(row)
    }

    for (const vol of bundle.volumes || []) {
      const row = stripAutoPk(vol, db.volumes)
      row.projectId = newProjectId
      const newId = await db.volumes.add(row)
      if (vol.id !== undefined) volumeIdMap.set(vol.id, newId)
    }

    for (const ve of bundle.volumeEntities || []) {
      const row = stripAutoPk(ve, db.volumeEntities)
      if ('projectId' in row) row.projectId = newProjectId
      if ('volumeId' in row) row.volumeId = remapId(volumeIdMap, row.volumeId)
      await db.volumeEntities.add(row)
    }

    const addedBranches: Array<{ oldRow: Record<string, unknown>; newId: unknown }> = []
    for (const br of bundle.branches || []) {
      const row = stripAutoPk(br, db.branches)
      row.projectId = newProjectId
      const newId = await db.branches.add(row)
      if (br.id !== undefined) branchIdMap.set(br.id, newId)
      addedBranches.push({ oldRow: br, newId })
    }

    for (const sec of bundle.sections || []) {
      const row = stripAutoPk(sec, db.sections)
      row.projectId = newProjectId
      if ('volumeId' in row) row.volumeId = remapId(volumeIdMap, row.volumeId)
      if ('branchId' in row) row.branchId = remapId(branchIdMap, row.branchId)
      const newId = await db.sections.add(row)
      if (sec.id !== undefined) sectionIdMap.set(sec.id, newId)
    }

    for (const sub of bundle.subsections || []) {
      const row = stripAutoPk(sub, db.subsections)
      row.projectId = newProjectId
      if ('sectionId' in row) row.sectionId = remapId(sectionIdMap, row.sectionId)
      if ('branchId' in row) row.branchId = remapId(branchIdMap, row.branchId)
      const newId = await db.subsections.add(row)
      if (sub.id !== undefined) subsectionIdMap.set(sub.id, newId)
    }

    for (const snap of bundle.snapshots || []) {
      const row = stripAutoPk(snap, db.snapshots)
      row.projectId = newProjectId
      if ('sectionId' in row) row.sectionId = remapId(sectionIdMap, row.sectionId)
      if ('chapterId' in row) row.chapterId = remapId(subsectionIdMap, row.chapterId)
      if ('subsectionId' in row) row.subsectionId = remapId(subsectionIdMap, row.subsectionId)
      if ('branchId' in row) row.branchId = remapId(branchIdMap, row.branchId)
      const newId = await db.snapshots.add(row)
      if (snap.id !== undefined) snapshotIdMap.set(snap.id, newId)
    }

    // Patch branch internal foreign keys (`parentBranchId` and `whatIf` references)
    for (const { oldRow, newId } of addedBranches) {
      const patch: Record<string, unknown> = {}
      if ('parentBranchId' in oldRow && oldRow.parentBranchId != null) {
        patch.parentBranchId = remapId(branchIdMap, oldRow.parentBranchId)
      }
      if (oldRow.whatIf && typeof oldRow.whatIf === 'object') {
        const wi = JSON.parse(JSON.stringify(oldRow.whatIf)) as Record<string, unknown> & {
          sceneLedger?: Record<string, unknown>[]
          lastMerge?: Record<string, unknown>
        }
        if (wi.sourceBranchId != null) wi.sourceBranchId = remapId(branchIdMap, wi.sourceBranchId)
        if (wi.divergenceSectionId != null) {
          wi.divergenceSectionId = remapId(sectionIdMap, wi.divergenceSectionId)
        }
        if (wi.divergenceSubsectionId != null) {
          wi.divergenceSubsectionId = remapId(subsectionIdMap, wi.divergenceSubsectionId)
        }
        if (Array.isArray(wi.sceneLedger)) {
          wi.sceneLedger = wi.sceneLedger.map((entry: Record<string, unknown>) => ({
            ...entry,
            sourceSubsectionId: remapId(subsectionIdMap, entry.sourceSubsectionId),
            branchSubsectionId: remapId(subsectionIdMap, entry.branchSubsectionId)
          }))
        }
        if (wi.lastMerge && typeof wi.lastMerge === 'object') {
          wi.lastMerge.targetBranchId = remapId(branchIdMap, wi.lastMerge.targetBranchId)
          if (Array.isArray(wi.lastMerge.mergedSourceSubsectionIds)) {
            wi.lastMerge.mergedSourceSubsectionIds = wi.lastMerge.mergedSourceSubsectionIds.map(
              (sid: unknown) => remapId(subsectionIdMap, sid)
            )
          }
          if (Array.isArray(wi.lastMerge.mergedBranchSubsectionIds)) {
            wi.lastMerge.mergedBranchSubsectionIds = wi.lastMerge.mergedBranchSubsectionIds.map(
              (sid: unknown) => remapId(subsectionIdMap, sid)
            )
          }
          if (Array.isArray(wi.lastMerge.snapshotIds)) {
            wi.lastMerge.snapshotIds = wi.lastMerge.snapshotIds.map((sid: unknown) =>
              remapId(snapshotIdMap, sid)
            )
          }
        }
        patch.whatIf = wi
      }
      if (Object.keys(patch).length > 0) {
        await db.branches.update(newId, patch)
      }
    }

    // Insert core entities first to build entity ID maps
    const knowledge = bundle.knowledge || {}
    for (const ch of knowledge.characters || []) {
      const row = stripAutoPk(ch, db.characters)
      row.projectId = newProjectId
      const newId = await db.characters.add(row)
      if (ch.id !== undefined) charIdMap.set(ch.id, newId)
    }
    for (const loc of knowledge.locations || []) {
      const row = stripAutoPk(loc, db.locations)
      row.projectId = newProjectId
      const newId = await db.locations.add(row)
      if (loc.id !== undefined) locIdMap.set(loc.id, newId)
    }
    for (const pt of knowledge.plotThreads || []) {
      const row = stripAutoPk(pt, db.plotThreads)
      row.projectId = newProjectId
      const newId = await db.plotThreads.add(row)
      if (pt.id !== undefined) threadIdMap.set(pt.id, newId)
    }

    for (const [tblName, rows] of Object.entries(knowledge)) {
      if (tblName === 'characters' || tblName === 'locations' || tblName === 'plotThreads') continue
      const tbl = table(tblName)
      if (!tbl || !Array.isArray(rows) || rows.length === 0) continue
      const pk = tbl.schema?.primKey
      for (const rawRow of rows) {
        const row = stripAutoPk(rawRow, tbl)
        row.projectId = newProjectId
        if ('branchId' in row) row.branchId = remapId(branchIdMap, row.branchId)
        if ('sectionId' in row) row.sectionId = remapId(sectionIdMap, row.sectionId)
        if ('subsectionId' in row) row.subsectionId = remapId(subsectionIdMap, row.subsectionId)
        if ('volumeId' in row) row.volumeId = remapId(volumeIdMap, row.volumeId)
        if ('character1Id' in row) row.character1Id = remapId(charIdMap, row.character1Id)
        if ('character2Id' in row) row.character2Id = remapId(charIdMap, row.character2Id)
        if ('entityId' in row) {
          if (charIdMap.has(row.entityId)) row.entityId = charIdMap.get(row.entityId)
          else if (locIdMap.has(row.entityId)) row.entityId = locIdMap.get(row.entityId)
          else if (threadIdMap.has(row.entityId)) row.entityId = threadIdMap.get(row.entityId)
        }
        if (pk && !pk.auto && typeof pk.keyPath === 'string' && pk.keyPath !== 'projectId') {
          const oldKey = row[pk.keyPath]
          if (typeof oldKey === 'string' && oldKey.length > 0) {
            row[pk.keyPath] = `${oldKey}:${newProjectId}`
          }
        }
        await tbl.put(row)
      }
    }
  })

  return newProjectId
}

/**
 * Replace a project's rows in the local working replica DB from a hydrated bundle
 * inside a single atomic Dexie `rw` transaction. Prevents cross-book ID collisions
 * when two remote books happened to allocate the same numeric local ID on separate devices.
 */
export async function applyProjectBundleToLocalDb(
  bundle: ProjectBundle,
  options: { preserveIds?: boolean } = {}
): Promise<string | number> {
  const preserveIds = options.preserveIds !== false
  const existingByUid = (await db.projects.toArray()).find((p) => p?.bookUid === bundle.bookUid)
  const targetProjectId = (existingByUid?.id ?? bundle.project.id) as string | number

  if (!preserveIds) {
    return importBundleAsNewProject(bundle, { bookUid: bundle.bookUid })
  }

  // If another distinct book already occupies `bundle.project.id`, allocate fresh local IDs
  // so hydrating this remote book never overwrites another book's rows.
  if (!existingByUid && targetProjectId !== undefined && targetProjectId !== null) {
    const occupant = await db.projects.get(targetProjectId)
    if (occupant && occupant.bookUid && occupant.bookUid !== bundle.bookUid) {
      return importBundleAsNewProject(bundle, { bookUid: bundle.bookUid })
    }
  }

  // If `existingByUid` has a different local ID than the remote bundle's original ID,
  // delete the existing local copy and re-import cleanly under `bundle.bookUid`.
  if (existingByUid && existingByUid.id !== bundle.project.id) {
    await deleteLocalProjectBundle(existingByUid.id)
    return importBundleAsNewProject(bundle, { bookUid: bundle.bookUid })
  }

  const allTables = [
    db.projects,
    db.manuscripts,
    db.volumes,
    db.volumeEntities,
    db.branches,
    db.sections,
    db.subsections,
    db.snapshots,
    ...PROJECT_KNOWLEDGE_TABLES.map((name) => table(name)).filter(Boolean)
  ]

  await db.transaction('rw', allTables, async () => {
    if (preserveIds && targetProjectId !== undefined && targetProjectId !== null) {
      const existingVolumes = await db.volumes.where('projectId').equals(targetProjectId).toArray()
      const existingVolIds = new Set(existingVolumes.map((v) => v.id))
      if (existingVolIds.size > 0) {
        const staleVe = (await db.volumeEntities.toArray())
          .filter((ve) => existingVolIds.has(ve.volumeId))
          .map((ve) => ve.id)
        if (staleVe.length) await db.volumeEntities.bulkDelete(staleVe)
      }

      await db.manuscripts.where('projectId').equals(targetProjectId).delete()
      await db.volumes.where('projectId').equals(targetProjectId).delete()
      await db.branches.where('projectId').equals(targetProjectId).delete()
      await db.sections.where('projectId').equals(targetProjectId).delete()
      await db.subsections.where('projectId').equals(targetProjectId).delete()
      await db.snapshots.where('projectId').equals(targetProjectId).delete()

      for (const tblName of PROJECT_KNOWLEDGE_TABLES) {
        const tbl = table(tblName)
        if (!tbl) continue
        try {
          await tbl.where('projectId').equals(targetProjectId).delete()
        } catch {
          const staleIds = (await tbl.toArray())
            .filter((r) => r?.projectId === targetProjectId)
            .map((r) => r.id)
          if (staleIds.length) await tbl.bulkDelete(staleIds)
        }
      }
    }

    await db.projects.put({ ...bundle.project, bookUid: bundle.bookUid })
    if (bundle.manuscripts.length) await db.manuscripts.bulkPut(bundle.manuscripts)
    if (bundle.volumes.length) await db.volumes.bulkPut(bundle.volumes)
    if (bundle.volumeEntities.length) await db.volumeEntities.bulkPut(bundle.volumeEntities)
    if (bundle.branches.length) await db.branches.bulkPut(bundle.branches)
    if (bundle.sections.length) await db.sections.bulkPut(bundle.sections)
    if (bundle.subsections.length) await db.subsections.bulkPut(bundle.subsections)
    if (bundle.snapshots.length) await db.snapshots.bulkPut(bundle.snapshots)

    for (const [tblName, rows] of Object.entries(bundle.knowledge || {})) {
      const tbl = table(tblName)
      if (tbl && Array.isArray(rows) && rows.length > 0) {
        await tbl.bulkPut(rows)
      }
    }
  })

  return targetProjectId
}

export async function readLibraryCatalog(scope: NimiAppScope): Promise<LibraryCatalogV1> {
  try {
    const doc = await scope.client.storage.readJson(RUNTIME_LIBRARY_INDEX_PATH)
    const val = doc.value as Partial<LibraryCatalogV1> | null
    if (val && typeof val === 'object' && Array.isArray(val.books)) {
      return {
        schemaVersion: 1,
        updatedAt: typeof val.updatedAt === 'string' ? val.updatedAt : new Date().toISOString(),
        books: val.books
      }
    }
  } catch (err) {
    if (!isNotFoundError(err)) {
      throw err
    }
  }
  return {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    books: []
  }
}

/**
 * Recursively normalize a value for `scope.client.storage.writeJson`:
 * the real SDK `assertStorageJsonValue` rejects ANY own object property whose
 * value is `undefined` or a non-finite number (`SDK_LOCAL_APP_STORAGE_VALUE_INVALID`).
 */
export function sanitizeStorageJsonValue<T>(value: T): T {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value
  }
  if (typeof value === 'number') {
    return (Number.isFinite(value) ? value : 0) as unknown as T
  }
  if (Array.isArray(value)) {
    return value
      .filter(
        (item) => item !== undefined && typeof item !== 'function' && typeof item !== 'symbol'
      )
      .map((item) => sanitizeStorageJsonValue(item)) as unknown as T
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue
      out[k] = sanitizeStorageJsonValue(v)
    }
    return out as T
  }
  return null as unknown as T
}

export async function writeLibraryCatalog(
  scope: NimiAppScope,
  catalog: LibraryCatalogV1
): Promise<void> {
  const sanitized = sanitizeStorageJsonValue(catalog)
  const bytes = encodeJson(sanitized)
  if (bytes.byteLength > MAX_STORAGE_JSON_BYTES) {
    // Keep catalog entries minimal if library has many books
    const compact: LibraryCatalogV1 = sanitizeStorageJsonValue({
      schemaVersion: 1,
      updatedAt: sanitized.updatedAt,
      books: sanitized.books.map((b) => ({
        bookUid: b.bookUid,
        name: String(b.name || '').slice(0, 80),
        wordCount: Number.isFinite(Number(b.wordCount)) ? Number(b.wordCount) : 0,
        updatedAt: b.updatedAt,
        manifestPath: b.manifestPath,
        manifestSha256: b.manifestSha256,
        revision: b.revision
      }))
    })
    await scope.client.storage.writeJson(RUNTIME_LIBRARY_INDEX_PATH, compact)
    return
  }
  await scope.client.storage.writeJson(RUNTIME_LIBRARY_INDEX_PATH, sanitized)
}

export async function readBookFromRuntime(
  scope: NimiAppScope,
  bookUid: string
): Promise<{ manifest: BookManifestV1; manifestSha256: string; bundle: ProjectBundle }> {
  const assets = scope.client.storage.assets
  const manifestPath = bookManifestPath(bookUid)
  const { bytes: manifestBytes, sha256: manifestSha256 } = await readAssetBytes(
    assets,
    manifestPath
  )
  const manifest = decodeJson<BookManifestV1>(manifestBytes)

  const structure = await readVerifiedBlob<{
    project: Record<string, unknown>
    manuscripts: Record<string, unknown>[]
    volumes: Record<string, unknown>[]
    volumeEntities: Record<string, unknown>[]
    branches: Record<string, unknown>[]
    sections: Record<string, unknown>[]
  }>(assets, manifest.blobs.structure)

  const subsections = await Promise.all(
    manifest.blobs.scenes.map((ref) => readVerifiedBlob<Record<string, unknown>>(assets, ref))
  )

  const snapshots = await Promise.all(
    manifest.blobs.snapshots.map((ref) => readVerifiedBlob<Record<string, unknown>>(assets, ref))
  )

  const knowledgeChunks = await Promise.all(
    manifest.blobs.knowledge.map((ref) =>
      readVerifiedBlob<Record<string, Record<string, unknown>[]>>(assets, ref)
    )
  )

  const knowledge: Record<string, Record<string, unknown>[]> = {}
  for (const chunk of knowledgeChunks) {
    for (const [tblName, rows] of Object.entries(chunk)) {
      if (!knowledge[tblName]) knowledge[tblName] = []
      knowledge[tblName].push(...rows)
    }
  }

  return {
    manifest,
    manifestSha256,
    bundle: {
      bookUid: manifest.bookUid,
      project: structure.project,
      manuscripts: structure.manuscripts || [],
      volumes: structure.volumes || [],
      volumeEntities: structure.volumeEntities || [],
      branches: structure.branches || [],
      sections: structure.sections || [],
      subsections,
      snapshots,
      knowledge
    }
  }
}

/**
 * Commit one book durably to Nimi Runtime managed storage + assets.
 * Protocol:
 * 1. Capture consistent point-in-time bundle from Dexie.
 * 2. Upload ALL immutable content blobs (structure, scenes, snapshots, knowledge)
 *    to `scope.client.storage.assets`. If ANY upload fails, abort BEFORE touching manifest!
 * 3. Publish `books/<bookUid>/manifest.json` using `expectedSha256` conditional replace
 *    (or `overwrite: false` on initial creation).
 * 4. On `expectedSha256` conflict, read remote state and throw `ManifestConflictError`
 *    preserving BOTH local and remote modifications.
 * 5. Update compact `library/index.json` in `scope.client.storage`.
 */
export async function commitBookToRuntime(
  scope: NimiAppScope,
  projectId: string | number,
  options: {
    expectedSha256Override?: string | null
    bundleOverride?: ProjectBundle
    minRevision?: number
    isStale?: () => boolean
  } = {}
): Promise<{ bookUid: string; manifestSha256: string; revision: number }> {
  const isStale = () => scope.signal.aborted || Boolean(options.isStale?.())
  if (isStale()) {
    throw new DOMException('Session became stale before Runtime commit.', 'AbortError')
  }
  const bundle = options.bundleOverride ?? (await captureProjectBundle(projectId))
  if (!bundle) {
    throw new Error(`Project ${String(projectId)} not found for Runtime commit.`)
  }
  if (isStale()) {
    throw new DOMException('Session became stale before Runtime upload.', 'AbortError')
  }

  const assets = scope.client.storage.assets
  const { bookUid } = bundle

  // 1. Upload immutable blobs FIRST — manifest remains untouched if any upload fails.
  const structureRef = await uploadContentBlob(assets, bookUid, 'struct', {
    project: bundle.project,
    manuscripts: bundle.manuscripts,
    volumes: bundle.volumes,
    volumeEntities: bundle.volumeEntities,
    branches: bundle.branches,
    sections: bundle.sections
  })

  const sceneRefs: SceneBlobRef[] = []
  for (const sub of bundle.subsections) {
    const ref = await uploadContentBlob(assets, bookUid, 'scene', sub)
    sceneRefs.push({
      ...ref,
      id: sub.id as string | number,
      sectionId: sub.sectionId as string | number,
      branchId: (sub.branchId as string | number | null | undefined) ?? null
    })
  }

  const snapshotRefs: SnapshotBlobRef[] = []
  for (const snap of bundle.snapshots) {
    const ref = await uploadContentBlob(assets, bookUid, 'snap', snap)
    snapshotRefs.push({
      ...ref,
      id: snap.id as string | number,
      chapterId: snap.chapterId as string | number,
      timestamp: String(snap.timestamp || ''),
      label: String(snap.label || '')
    })
  }

  const knowledgeChunks = chunkKnowledgeTables(bundle.knowledge)
  const knowledgeRefs: BlobRef[] = []
  for (const chunk of knowledgeChunks) {
    if (isStale()) {
      throw new DOMException('Session became stale during blob upload.', 'AbortError')
    }
    knowledgeRefs.push(await uploadContentBlob(assets, bookUid, 'know', chunk))
  }

  if (isStale()) {
    throw new DOMException('Session became stale before manifest publication.', 'AbortError')
  }

  const expectedSha256 =
    options.expectedSha256Override !== undefined
      ? options.expectedSha256Override
      : (manifestShaByBook.get(bookUid) ?? null)

  const nextRevision = Math.max(
    (manifestRevisionByBook.get(bookUid) ?? 0) + 1,
    options.minRevision ?? 1
  )
  const now = new Date().toISOString()

  const manifest: BookManifestV1 = {
    schemaVersion: 1,
    bookUid,
    revision: nextRevision,
    updatedAt: now,
    project: {
      id: bundle.project.id,
      bookUid,
      name: bundle.project.name,
      genre: bundle.project.genre,
      wordCount: bundle.project.wordCount ?? 0,
      updatedAt: now
    },
    blobs: {
      structure: structureRef,
      scenes: sceneRefs,
      snapshots: snapshotRefs,
      knowledge: knowledgeRefs
    }
  }

  const manifestPath = bookManifestPath(bookUid)
  const manifestBytes = encodeJson(manifest)

  // 2. Conditional atomic manifest publication.
  // SDK forbids passing `overwrite: true` alongside `expectedSha256`.
  let writtenManifest
  try {
    writtenManifest = await assets.write(
      expectedSha256
        ? {
            relativePath: manifestPath,
            body: manifestBytes,
            mediaType: 'application/json',
            expectedSha256
          }
        : {
            relativePath: manifestPath,
            body: manifestBytes,
            mediaType: 'application/json',
            overwrite: false
          }
    )
  } catch (err) {
    if (isPreconditionOrConflictError(err)) {
      let remoteManifest: BookManifestV1 | null = null
      let remoteSha256: string | null = null
      let remoteBundle: ProjectBundle | null = null
      try {
        const remote = await readBookFromRuntime(scope, bookUid)
        remoteManifest = remote.manifest
        remoteSha256 = remote.manifestSha256
        remoteBundle = remote.bundle
      } catch {
        // Remote could not be read; conflict record still preserves local bundle cleanly.
      }
      throw new ManifestConflictError(
        `Concurrent update detected for "${String(bundle.project.name || bookUid)}". Local edits are preserved for conflict resolution.`,
        {
          bookUid,
          projectId,
          expectedSha256,
          remoteSha256,
          remoteUpdatedAt: remoteManifest?.updatedAt ?? null,
          localBundle: bundle,
          remoteManifest,
          remoteBundle
        }
      )
    }
    throw err
  }

  if (isStale()) {
    throw new DOMException('Session became stale after manifest write.', 'AbortError')
  }

  manifestShaByBook.set(bookUid, writtenManifest.sha256)
  manifestRevisionByBook.set(bookUid, nextRevision)

  // 3. Update compact catalog index in `scope.client.storage` (bounded JSON <= 256 KiB).
  const catalog = await readLibraryCatalog(scope)
  if (isStale()) {
    throw new DOMException('Session became stale before catalog update.', 'AbortError')
  }
  const entry: LibraryCatalogEntry = {
    bookUid,
    name: String(bundle.project.name || 'Untitled'),
    ...(typeof bundle.project.genre === 'string' && bundle.project.genre.length > 0
      ? { genre: bundle.project.genre }
      : {}),
    wordCount: Number.isFinite(Number(bundle.project.wordCount))
      ? Number(bundle.project.wordCount)
      : 0,
    updatedAt: now,
    manifestPath,
    manifestSha256: writtenManifest.sha256,
    revision: nextRevision
  }
  const existingIdx = catalog.books.findIndex((b) => b.bookUid === bookUid)
  const nextBooks = [...catalog.books]
  if (existingIdx >= 0) nextBooks[existingIdx] = entry
  else nextBooks.push(entry)

  await writeLibraryCatalog(scope, {
    schemaVersion: 1,
    updatedAt: now,
    books: nextBooks
  })

  return {
    bookUid,
    manifestSha256: writtenManifest.sha256,
    revision: nextRevision
  }
}

/**
 * Hydrate the active account-isolated working replica from Nimi Runtime managed storage + assets.
 * Reads remote catalog + books into memory FIRST and re-verifies staleness & target DB identity
 * before clearing or writing IndexedDB so a slow hydration from Account A can NEVER backfill
 * into Account B's working DB or `versatile-guest` after account switch/sign-out/revocation.
 */
export async function hydrateLibraryFromRuntime(
  scope: NimiAppScope,
  options: {
    expectedDbName?: string
    isStale?: () => boolean
  } = {}
): Promise<{ bookCount: number; bookUids: string[]; aborted?: boolean }> {
  const isStale = () =>
    scope.signal.aborted ||
    Boolean(options.isStale?.()) ||
    (options.expectedDbName !== undefined && getActiveDbName() !== options.expectedDbName)

  if (isStale()) {
    return { bookCount: 0, bookUids: [], aborted: true }
  }

  const catalog = await readLibraryCatalog(scope)
  if (isStale()) {
    return { bookCount: 0, bookUids: [], aborted: true }
  }

  const loadedBooks: Array<{
    bookUid: string
    manifest: BookManifestV1
    manifestSha256: string
    bundle: ProjectBundle
  }> = []
  for (const entry of catalog.books) {
    if (isStale()) {
      return { bookCount: 0, bookUids: [], aborted: true }
    }
    const book = await readBookFromRuntime(scope, entry.bookUid)
    if (isStale()) {
      return { bookCount: 0, bookUids: [], aborted: true }
    }
    loadedBooks.push({ bookUid: entry.bookUid, ...book })
  }

  if (isStale()) {
    return { bookCount: 0, bookUids: [], aborted: true }
  }

  resetManagedStorageTracking()

  // Clear local working replica tables before populating authoritative Runtime state
  await db.transaction('rw', db.tables, async () => {
    for (const tbl of db.tables) {
      if (tbl.name === 'users') continue
      await tbl.clear()
    }
  })

  const loadedUids: string[] = []
  for (const { bookUid, manifest, manifestSha256, bundle } of loadedBooks) {
    if (isStale()) {
      return { bookCount: loadedUids.length, bookUids: loadedUids, aborted: true }
    }
    await applyProjectBundleToLocalDb(bundle, { preserveIds: true })
    if (isStale()) {
      return { bookCount: loadedUids.length, bookUids: loadedUids, aborted: true }
    }
    manifestShaByBook.set(bookUid, manifestSha256)
    manifestRevisionByBook.set(bookUid, manifest.revision)
    // Mark blobs already present in Runtime as known to avoid redundant uploads
    uploadedBlobPaths.add(manifest.blobs.structure.path)
    for (const s of manifest.blobs.scenes) uploadedBlobPaths.add(s.path)
    for (const sn of manifest.blobs.snapshots) uploadedBlobPaths.add(sn.path)
    for (const k of manifest.blobs.knowledge) uploadedBlobPaths.add(k.path)
    loadedUids.push(bookUid)
  }

  if (isStale()) {
    return { bookCount: loadedUids.length, bookUids: loadedUids, aborted: true }
  }
  setUncommittedLocalChanges(false)
  return { bookCount: loadedUids.length, bookUids: loadedUids }
}

/**
 * Commit all projects in the active working DB to Runtime managed storage.
 */
export async function commitAllProjectsToRuntime(
  scope: NimiAppScope,
  options: { isStale?: () => boolean } = {}
): Promise<{ committed: number; conflicts: BookConflictRecord[]; aborted?: boolean }> {
  const isStale = () => scope.signal.aborted || Boolean(options.isStale?.())
  if (isStale()) {
    return { committed: 0, conflicts: [], aborted: true }
  }
  const projects = await db.projects.toArray()
  let committed = 0
  const conflicts: BookConflictRecord[] = []

  for (const project of projects) {
    if (isStale()) {
      return { committed, conflicts, aborted: true }
    }
    try {
      await commitBookToRuntime(scope, project.id, { isStale })
      committed++
    } catch (err) {
      if (isStale()) {
        return { committed, conflicts, aborted: true }
      }
      if (isManifestConflictError(err)) {
        conflicts.push(err.conflict)
      } else {
        throw err
      }
    }
  }

  if (conflicts.length === 0 && !isStale()) {
    setUncommittedLocalChanges(false)
  }

  return { committed, conflicts }
}

/**
 * Remove a book from Runtime managed storage catalog & manifest.
 */
export async function removeBookFromRuntime(scope: NimiAppScope, bookUid: string): Promise<void> {
  const catalog = await readLibraryCatalog(scope)
  const remaining = catalog.books.filter((b) => b.bookUid !== bookUid)
  await writeLibraryCatalog(scope, {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    books: remaining
  })
  try {
    await scope.client.storage.assets.remove(bookManifestPath(bookUid))
  } catch (err) {
    if (!isNotFoundError(err)) throw err
  }
  manifestShaByBook.delete(bookUid)
  manifestRevisionByBook.delete(bookUid)
}

/**
 * Conflict resolution #1: Reload the latest authoritative version from Runtime,
 * replacing the local working copy for this book.
 */
export async function resolveConflictReloadRemote(
  scope: NimiAppScope,
  bookUid: string,
  options: { isStale?: () => boolean } = {}
): Promise<string | number> {
  const isStale = () => scope.signal.aborted || Boolean(options.isStale?.())
  if (isStale()) {
    throw new DOMException('Session became stale before remote conflict reload.', 'AbortError')
  }
  const { manifest, manifestSha256, bundle } = await readBookFromRuntime(scope, bookUid)
  if (isStale()) {
    throw new DOMException('Session became stale before applying remote book.', 'AbortError')
  }
  const projectId = await applyProjectBundleToLocalDb(bundle, { preserveIds: true })
  if (!isStale()) {
    manifestShaByBook.set(bookUid, manifestSha256)
    manifestRevisionByBook.set(bookUid, manifest.revision)
  }
  return projectId
}

/**
 * Conflict resolution #2: Re-commit local edits on top of the observed remote SHA-256.
 */
export async function resolveConflictKeepLocal(
  scope: NimiAppScope,
  conflict: BookConflictRecord,
  options: { isStale?: () => boolean } = {}
): Promise<{ bookUid: string; manifestSha256: string; revision: number }> {
  return commitBookToRuntime(scope, conflict.projectId, {
    expectedSha256Override: conflict.remoteSha256,
    bundleOverride: conflict.localBundle,
    minRevision: (conflict.remoteManifest?.revision ?? 0) + 1,
    isStale: options.isStale
  })
}

/**
 * Conflict resolution #3: Reload remote into original book AND persist local edits
 * as a separate non-conflicting book copy with a fresh `bookUid`.
 */
export async function resolveConflictKeepBoth(
  scope: NimiAppScope,
  conflict: BookConflictRecord,
  options: { isStale?: () => boolean } = {}
): Promise<{
  remoteProjectId: string | number
  copyProjectId: string | number
  copyBookUid: string
}> {
  const isStale = () => scope.signal.aborted || Boolean(options.isStale?.())
  const remoteProjectId = await resolveConflictReloadRemote(scope, conflict.bookUid, { isStale })
  if (isStale()) {
    throw new DOMException('Session became stale during keep-both resolution.', 'AbortError')
  }

  const copyBookUid = normalizeBookUid()
  const copyName = `${String(conflict.localBundle.project.name || 'Untitled')} (本地冲突副本)`
  const copyProjectId = await importBundleAsNewProject(conflict.localBundle, {
    name: copyName,
    bookUid: copyBookUid
  })
  if (isStale()) {
    throw new DOMException('Session became stale before committing conflict copy.', 'AbortError')
  }
  await commitBookToRuntime(scope, copyProjectId, { isStale })

  return { remoteProjectId, copyProjectId, copyBookUid }
}
