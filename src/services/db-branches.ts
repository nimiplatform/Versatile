import { db as _db } from './db-core'
import {
  applyProjectBundleToLocalDb,
  captureProjectBundle,
  commitBookToRuntime,
  isManifestConflictError
} from './nimi/managedStorage'
import { getActiveNimiScope, markProjectDirty } from './nimi/nimiSession'

const db = _db as any

type Id = string | number
type Row = Record<string, unknown> & { id: Id }

export async function getBranches(projectId: any) {
  return db.branches.where({ projectId }).toArray()
}

export async function getBranch(id: any) {
  return db.branches.get(id)
}

export async function createBranch(
  projectId: any,
  name: any,
  sourceBranchId: any = null,
  opts: any = {}
) {
  const now = new Date().toISOString()
  const id = await db.branches.add({
    projectId,
    name,
    sourceBranchId,
    description: opts.description ?? '',
    status: opts.status ?? 'active',
    createdAt: now,
    updatedAt: now
  })
  const result = await db.branches.get(id)
  return result
}

export async function updateBranch(id: any, data: any) {
  const updates = { ...data, updatedAt: new Date().toISOString() }
  await db.branches.update(id, updates)
  return db.branches.get(id)
}

/**
 * Execute a local atomic Dexie branch mutation and, when connected to Nimi Runtime,
 * commit the resulting complete book durably (all prose + knowledge + snapshot blobs
 * uploaded BEFORE the `expectedSha256` manifest swap).
 *
 * If the durable Runtime commit fails (e.g., blob upload failure or storage error),
 * rolls back the local Dexie working replica to its exact pre-operation bundle so
 * branch creation, selective merge, and rollback never leave half-applied state.
 */
export async function executeAtomicBranchMutation<T>(
  projectId: Id,
  localMutate: () => Promise<T>,
  options: { skipRuntimeCommit?: boolean } = {}
): Promise<T> {
  const scope = options.skipRuntimeCommit ? null : getActiveNimiScope()
  if (!scope) {
    const result = await localMutate()
    markProjectDirty(projectId)
    return result
  }

  const preBundle = await captureProjectBundle(projectId)
  const result = await localMutate()

  try {
    await commitBookToRuntime(scope, projectId)
    return result
  } catch (err) {
    if (!isManifestConflictError(err) && preBundle) {
      await applyProjectBundleToLocalDb(preBundle, { preserveIds: true }).catch((rbErr) => {
        console.error(
          '[db-branches] Local rollback after durable commit failure also failed:',
          rbErr
        )
      })
    }
    throw err
  }
}

/**
 * Delete a branch and the chapters and scenes it owns (plus their scene
 * digests, entity states, and branch chapter/volume rollups) in one atomic transaction.
 * `main` is never deleted.
 */
export async function deleteBranch(id: Id) {
  const branch = await db.branches.get(id)
  if (!branch) return
  if (branch.name === 'main') throw new Error('The main branch cannot be deleted')
  await executeAtomicBranchMutation(branch.projectId, async () => {
    await db.transaction(
      'rw',
      [
        db.branches,
        db.sections,
        db.subsections,
        db.sceneDigests,
        db.entityStates,
        db.chapterDigests,
        db.volumeDigests
      ],
      async () => {
        const subs = await db.subsections
          .where({ projectId: branch.projectId, branchId: id })
          .toArray()
        for (const sub of subs as Row[]) {
          await db.sceneDigests
            .where({ projectId: branch.projectId, subsectionId: sub.id })
            .delete()
          await db.entityStates
            .where({ projectId: branch.projectId, sceneId: String(sub.id) })
            .delete()
        }
        for (const rollupTable of [db.chapterDigests, db.volumeDigests]) {
          const rows: Row[] = await rollupTable
            .where('projectId')
            .equals(branch.projectId)
            .toArray()
          const ids = rows.filter((r) => String(r.branchId) === String(id)).map((r) => r.id)
          if (ids.length) await rollupTable.bulkDelete(ids)
        }
        await db.subsections.where({ projectId: branch.projectId, branchId: id }).delete()
        await db.sections.where({ projectId: branch.projectId, branchId: id }).delete()
        await db.branches.delete(id)
      }
    )
  })
}

/**
 * Give every chapter and scene of a project that no branch of it owns to
 * `mainBranchId`.
 */
export async function adoptUnbranchedRows(projectId: Id, mainBranchId: Id): Promise<number> {
  const own = new Set(
    ((await db.branches.where({ projectId }).toArray()) as Row[]).map((b) => String(b.id))
  )
  let moved = 0
  await db.transaction('rw', db.sections, db.subsections, async () => {
    for (const tbl of [db.sections, db.subsections]) {
      const rows: Row[] = await tbl.where('projectId').equals(projectId).toArray()
      for (const row of rows) {
        if (row.branchId == null || !own.has(String(row.branchId))) {
          await tbl.update(row.id, { branchId: mainBranchId })
          moved++
        }
      }
    }
  })
  return moved
}

// Fields a copy must not inherit: its own identity, and the source row's link
// to a server record (a copy that kept `apiId` would sync over the original).
const NOT_COPIED = [
  'id',
  'branchId',
  'apiId',
  'syncStatus',
  'lastSyncedAt',
  'createdAt',
  'updatedAt'
]

function copyOf(row: Row) {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(row)) if (!NOT_COPIED.includes(k)) out[k] = v
  return out
}

/**
 * Internal helper — MUST be called inside an active Dexie `rw` transaction that
 * spans `[branches, sections, subsections, sceneDigests, entityStates, chapterDigests, volumeDigests]`.
 * Copies BOTH prose AND story knowledge atomically in that single transaction.
 */
async function copyManuscriptAndKnowledgeInTx(
  projectId: Id,
  sourceBranchId: Id,
  targetBranchId: Id,
  now: string
): Promise<{ sections: Map<Id, Id>; subsections: Map<Id, Id> }> {
  const sections = new Map<Id, Id>()
  const subsections = new Map<Id, Id>()

  const source = (await db.branches.get(sourceBranchId)) as Row | undefined
  const sourceIsMain = source?.name === 'main'
  const fromSource = (row: Row) =>
    row.branchId == null ? sourceIsMain : String(row.branchId) === String(sourceBranchId)

  const srcSections: Row[] = await db.sections
    .where({ projectId, branchId: sourceBranchId })
    .toArray()
  const srcSubs: Row[] = await db.subsections
    .where({ projectId, branchId: sourceBranchId })
    .toArray()

  for (const s of srcSections) {
    const id = await db.sections.add({
      ...copyOf(s),
      branchId: targetBranchId,
      sourceSectionId: s.id,
      createdAt: now,
      updatedAt: now
    })
    sections.set(s.id, id)
  }

  for (const sub of srcSubs) {
    const sectionId = sections.get(sub.sectionId as Id)
    if (sectionId == null) continue
    const id = await db.subsections.add({
      ...copyOf(sub),
      sectionId,
      branchId: targetBranchId,
      sourceSubsectionId: sub.id,
      createdAt: now,
      updatedAt: now
    })
    subsections.set(sub.id, id)
  }

  // Copy knowledge inside the SAME transaction so prose & knowledge never split!
  const bySource = new Map([...subsections].map(([from, to]) => [String(from), to]))

  const digests: Row[] = await db.sceneDigests.where('projectId').equals(projectId).toArray()
  for (const d of digests) {
    const to = bySource.get(String(d.subsectionId))
    if (to != null) {
      await db.sceneDigests.add({
        ...copyOf(d),
        branchId: targetBranchId,
        subsectionId: to,
        updatedAt: now
      })
    }
  }

  const states: Row[] = await db.entityStates.where('projectId').equals(projectId).toArray()
  const copies = states
    .filter((st) => bySource.has(String(st.sceneId)))
    .map((st) => ({
      ...copyOf(st),
      branchId: targetBranchId,
      sceneId: String(bySource.get(String(st.sceneId)))
    }))
  if (copies.length) await db.entityStates.bulkAdd(copies)

  for (const rollupTable of [db.chapterDigests, db.volumeDigests]) {
    const rows: Row[] = await rollupTable.where('projectId').equals(projectId).toArray()
    for (const row of rows.filter(fromSource)) {
      await rollupTable.add({ ...copyOf(row), branchId: targetBranchId, updatedAt: now })
    }
  }

  return { sections, subsections }
}

/**
 * Copy every chapter, scene, digest, entity state, and rollup of `sourceBranchId`
 * into `targetBranchId` in ONE SINGLE atomic Dexie transaction (fixing the audit
 * defect where prose and knowledge previously copied in two separate transactions).
 */
export async function copyManuscriptToBranch(
  projectId: Id,
  sourceBranchId: Id,
  targetBranchId: Id
): Promise<{ sections: Map<Id, Id>; subsections: Map<Id, Id> }> {
  const now = new Date().toISOString()
  return db.transaction(
    'rw',
    [
      db.branches,
      db.sections,
      db.subsections,
      db.sceneDigests,
      db.entityStates,
      db.chapterDigests,
      db.volumeDigests
    ],
    async () => copyManuscriptAndKnowledgeInTx(projectId, sourceBranchId, targetBranchId, now)
  )
}

/**
 * Create a branch row, copy all source prose & knowledge into it, and optionally
 * attach derived metadata (e.g. `whatIf` divergence pointer) in ONE SINGLE atomic
 * Dexie transaction + durable Runtime manifest commit (with rollback on failure).
 */
export async function forkBranchAtomic<
  TMeta extends Record<string, unknown> = Record<string, unknown>
>(
  projectId: Id,
  name: string,
  sourceBranchId: Id | null,
  opts: {
    description?: string
    status?: string
    buildPatch?: (maps: { sections: Map<Id, Id>; subsections: Map<Id, Id> }) => TMeta
  } = {}
): Promise<{ branch: Row & TMeta; maps: { sections: Map<Id, Id>; subsections: Map<Id, Id> } }> {
  return executeAtomicBranchMutation(projectId, async () => {
    const now = new Date().toISOString()
    return db.transaction(
      'rw',
      [
        db.branches,
        db.sections,
        db.subsections,
        db.sceneDigests,
        db.entityStates,
        db.chapterDigests,
        db.volumeDigests
      ],
      async () => {
        const branchId = (await db.branches.add({
          projectId,
          name,
          sourceBranchId,
          description: opts.description ?? '',
          status: opts.status ?? 'active',
          createdAt: now,
          updatedAt: now
        })) as Id

        const maps =
          sourceBranchId != null
            ? await copyManuscriptAndKnowledgeInTx(projectId, sourceBranchId, branchId, now)
            : { sections: new Map<Id, Id>(), subsections: new Map<Id, Id>() }

        const patch = opts.buildPatch ? opts.buildPatch(maps) : ({} as TMeta)
        if (patch && Object.keys(patch).length > 0) {
          await db.branches.update(branchId, { ...patch, updatedAt: now })
        }

        const branch = (await db.branches.get(branchId)) as Row & TMeta
        return { branch, maps }
      }
    )
  })
}

export async function ensureMainBranch(projectId: any) {
  const existing = await db.branches.where({ projectId, name: 'main' }).first()
  if (existing) return existing
  return createBranch(projectId, 'main')
}
