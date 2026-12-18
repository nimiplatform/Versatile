import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  db,
  GUEST_DB_NAME,
  accountDbName,
  switchActiveDatabase,
  recoverCorruptedDatabase,
  setReplicaRuntimeBacking,
  setUncommittedLocalChanges,
  dbRecoveryState,
  onWorkingReplicaRebuilt
} from '@/services/db-core'
import {
  RUNTIME_LIBRARY_INDEX_PATH,
  ManifestConflictError,
  commitBookToRuntime,
  hydrateLibraryFromRuntime,
  resetManagedStorageTracking,
  resolveConflictKeepBoth,
  resolveConflictKeepLocal,
  resolveConflictReloadRemote,
  bookManifestPath
} from '@/services/nimi/managedStorage'
import { createFakeRuntimeBackend } from './nimiTestHarness'

async function seedBook(name: string, chapterTexts: string[], snapshotCount = 2) {
  const now = new Date().toISOString()
  const projectId = await db.projects.add({
    name,
    genre: 'Sci-Fi',
    description: `Book ${name}`,
    createdAt: now,
    updatedAt: now
  })
  const branchId = await db.branches.add({
    projectId,
    name: 'main',
    isMain: true,
    createdAt: now
  })
  const secId = await db.sections.add({
    projectId,
    branchId,
    title: 'Chapter 1',
    order: 0,
    createdAt: now,
    updatedAt: now
  })
  const sceneIds: number[] = []
  for (let i = 0; i < chapterTexts.length; i++) {
    const subId = await db.subsections.add({
      projectId,
      sectionId: secId,
      branchId,
      title: `Scene ${i + 1}`,
      order: i,
      content: chapterTexts[i],
      wordCount: 100,
      createdAt: now,
      updatedAt: now
    })
    sceneIds.push(subId)
  }
  for (let s = 0; s < snapshotCount; s++) {
    await db.snapshots.add({
      projectId,
      chapterId: sceneIds[0],
      branchId,
      content: chapterTexts[0].slice(0, Math.min(chapterTexts[0].length, 50_000)),
      label: `Snapshot #${s + 1}`,
      timestamp: now
    })
  }
  await db.characters.add({
    projectId,
    name: 'Commander Aria',
    role: 'protagonist',
    description: 'Pilot of the starship.'
  })
  return { projectId, branchId, secId, sceneIds }
}

describe('Nimi Managed Storage — APP_STORAGE_ENTRY_NOT_FOUND, >16 MiB assets, expectedSha256 conflicts & safe DB recovery', () => {
  beforeEach(async () => {
    resetManagedStorageTracking()
    await switchActiveDatabase(GUEST_DB_NAME)
    await db.delete()
    await db.open()
  })

  afterEach(async () => {
    resetManagedStorageTracking()
    await switchActiveDatabase(GUEST_DB_NAME)
  })

  it('hydrates cleanly on fresh accounts where readJson/stat throw APP_STORAGE_ENTRY_NOT_FOUND, and fails closed on genuine errors', async () => {
    const runtime = createFakeRuntimeBackend()
    const scope = runtime.createScope()

    // Fresh account: readJson throws APP_STORAGE_ENTRY_NOT_FOUND -> returns 0 books cleanly
    const result = await hydrateLibraryFromRuntime(scope)
    expect(result.bookCount).toBe(0)
    expect(result.bookUids).toEqual([])

    // Genuine non-NOT_FOUND error must fail closed (rethrow)
    runtime.failNextStorageRead(new Error('NETWORK_TIMEOUT'))
    await expect(hydrateLibraryFromRuntime(scope)).rejects.toThrow('NETWORK_TIMEOUT')
  })

  it('handles hyphenated Electron BridgeError codes (not-found, already-exists, precondition-failed) cleanly', async () => {
    const runtime = createFakeRuntimeBackend()
    const scope = runtime.createScope()

    const makeBridgeErr = (code: string) => {
      const err = new Error(code) as Error & { code: string; reasonCode: string }
      err.name = 'BridgeError'
      err.code = code
      err.reasonCode = code
      return err
    }

    // 1. Fresh account cold-boot where Runtime returns hyphenated BridgeError "not-found"
    runtime.failNextStorageRead(makeBridgeErr('not-found'))
    const hydrated = await hydrateLibraryFromRuntime(scope)
    expect(hydrated.bookCount).toBe(0)
    expect(hydrated.bookUids).toEqual([])

    // 2. First book commit where reading catalog returns hyphenated "not-found" succeeds cleanly
    const { projectId } = await seedBook(
      'BridgeError Cold Boot Book',
      ['<p>Chapter 1 prose</p>'],
      0
    )
    runtime.failNextStorageRead(makeBridgeErr('not-found'))
    const committed = await commitBookToRuntime(scope, projectId)
    expect(committed.revision).toBe(1)
    expect(runtime.jsonStore.has(RUNTIME_LIBRARY_INDEX_PATH)).toBe(true)

    // 3. Hyphenated "precondition-failed" & "already-exists" map to ManifestConflictError
    runtime.failNextAssetWrite(makeBridgeErr('precondition-failed'), /\/manifest\.json$/)
    await expect(commitBookToRuntime(scope, projectId)).rejects.toBeInstanceOf(
      ManifestConflictError
    )

    runtime.failNextAssetWrite(makeBridgeErr('already-exists'), /\/manifest\.json$/)
    await expect(commitBookToRuntime(scope, projectId)).rejects.toBeInstanceOf(
      ManifestConflictError
    )
  })

  it('commits books with undefined genre or NaN wordCount without passing invalid JSON values to storage.writeJson', async () => {
    const runtime = createFakeRuntimeBackend()
    const scope = runtime.createScope()
    const now = new Date().toISOString()
    const projectId = await db.projects.add({
      name: 'Untitled No-Genre Novel',
      genre: undefined,
      wordCount: Number.NaN,
      createdAt: now,
      updatedAt: now
    })
    const branchId = await db.branches.add({
      projectId,
      name: 'main',
      isMain: true,
      createdAt: now
    })
    const secId = await db.sections.add({
      projectId,
      branchId,
      title: 'Ch 1',
      order: 0,
      createdAt: now,
      updatedAt: now
    })
    await db.subsections.add({
      projectId,
      sectionId: secId,
      branchId,
      title: 'Scene 1',
      order: 0,
      content: '<p>Prose without genre</p>',
      wordCount: 3,
      createdAt: now,
      updatedAt: now
    })

    // Must NOT throw SDK_LOCAL_APP_STORAGE_VALUE_INVALID under strict writeJson validation!
    const committed = await commitBookToRuntime(scope, projectId)
    expect(committed.revision).toBe(1)

    const catalogRaw = runtime.jsonStore.get(RUNTIME_LIBRARY_INDEX_PATH)!
    const catalog = JSON.parse(catalogRaw)
    expect(catalog.books).toHaveLength(1)
    expect('genre' in catalog.books[0]).toBe(false)
    expect(catalog.books[0].wordCount).toBe(0)
  })

  it('commits a >256 KiB chapter and >16 MiB total book to assets while keeping library/index.json < 4 KiB, and retries safely after manifest failure', async () => {
    const runtime = createFakeRuntimeBackend()
    const scope = runtime.createScope()

    // 18 distinct scenes of ~1 MiB each (>18 MiB total, every single chapter >256 KiB!)
    const scenes: string[] = []
    for (let i = 0; i < 18; i++) {
      const unit = `Scene-${i.toString().padStart(2, '0')}-prose-block-${'abcdefghij'.repeat(8)}`
      scenes.push(unit.repeat(10_500)) // ~1.05 MiB each, unique per scene so never deduped away
    }
    const { projectId } = await seedBook('Massive Galactic Chronicle', scenes, 4)

    // Inject transient failure specifically on manifest write AFTER blobs succeed
    runtime.failNextAssetWrite(new Error('Transient manifest write error'), /\/manifest\.json$/)
    await expect(commitBookToRuntime(scope, projectId)).rejects.toThrow(
      'Transient manifest write error'
    )

    // Same-second retry MUST succeed cleanly (content-addressed blobs use overwrite:true; manifest has no overwrite:true with expectedSha256!)
    const committed = await commitBookToRuntime(scope, projectId)
    expect(committed.revision).toBe(1)
    expect(committed.manifestSha256).toMatch(/^sha256:[0-9a-f]{64}$/)

    // Verify storage JSON pointer stays tiny (< 4 KiB) while committed assets exceed 16 MiB
    const indexBytes = runtime.getStorageJsonBytes(RUNTIME_LIBRARY_INDEX_PATH)
    expect(indexBytes).toBeGreaterThan(0)
    expect(indexBytes).toBeLessThan(4 * 1024)
    expect(runtime.totalAssetBytes()).toBeGreaterThan(16 * 1024 * 1024)

    // Verify no manifest write combined overwrite:true with expectedSha256
    const manifestWrites = runtime.writeHistory.filter((w) =>
      w.relativePath.endsWith('/manifest.json')
    )
    for (const w of manifestWrites) {
      expect(w.overwrite === true && w.expectedSha256 !== undefined).toBe(false)
    }

    // Re-hydrate into a completely clean second DB and verify lossless restoration
    await switchActiveDatabase(accountDbName('rehydrate-check'))
    await db.delete()
    await db.open()
    resetManagedStorageTracking()

    const hydrated = await hydrateLibraryFromRuntime(scope)
    expect(hydrated.bookCount).toBe(1)
    expect(hydrated.bookUids).toEqual([committed.bookUid])
    const restoredSubs = await db.subsections.toArray()
    expect(restoredSubs).toHaveLength(18)
    expect(restoredSubs[0].content.length).toBe(scenes[0].length)
    expect(restoredSubs[17].content).toBe(scenes[17])
    expect(await db.snapshots.count()).toBe(4)
    expect((await db.characters.toArray())[0].name).toBe('Commander Aria')
  })

  it('detects concurrent manifest modification via expectedSha256, preserves both versions, and supports all 3 conflict resolutions', async () => {
    const runtime = createFakeRuntimeBackend()
    const scope = runtime.createScope()

    const { projectId, sceneIds } = await seedBook(
      'Concurrent Novel',
      ['<p>Version 1 prose</p>'],
      1
    )
    const rev1 = await commitBookToRuntime(scope, projectId)
    expect(rev1.revision).toBe(1)

    // Simulate Device B updating the remote manifest to rev 2 while Device A holds rev1 SHA
    const mPath = bookManifestPath(rev1.bookUid)
    const remoteEntry = runtime.assetStore.get(mPath)!
    const remoteManifestObj = JSON.parse(new TextDecoder().decode(remoteEntry.bytes))
    // Update the remote scene blob and manifest to rev 2
    const remoteScenePayload = {
      ...(await db.subsections.get(sceneIds[0])),
      content: '<p>Remote Device B Version 2 prose</p>'
    }
    const remoteSceneBytes = new TextEncoder().encode(JSON.stringify(remoteScenePayload))
    const remoteSceneWrite = await scope.client.storage.assets.write({
      relativePath: `books/${rev1.bookUid}/blobs/scene-remote-v2.json`,
      body: remoteSceneBytes,
      mediaType: 'application/json',
      overwrite: true
    })
    remoteManifestObj.revision = 2
    remoteManifestObj.updatedAt = new Date(Date.now() + 5000).toISOString()
    remoteManifestObj.blobs.scenes[0] = {
      ...remoteManifestObj.blobs.scenes[0],
      path: remoteSceneWrite.relativePath,
      sha256: remoteSceneWrite.sha256,
      sizeBytes: remoteSceneBytes.byteLength
    }
    await scope.client.storage.assets.write({
      relativePath: mPath,
      body: new TextEncoder().encode(JSON.stringify(remoteManifestObj)),
      mediaType: 'application/json',
      expectedSha256: rev1.manifestSha256
    })

    // Device A edits locally and attempts to commit against stale rev1 expectedSha256
    await db.subsections.update(sceneIds[0], { content: '<p>Local Device A offline edit</p>' })
    let caughtConflict: ManifestConflictError | null = null
    try {
      await commitBookToRuntime(scope, projectId)
    } catch (err) {
      if (err instanceof ManifestConflictError) caughtConflict = err
      else throw err
    }

    expect(caughtConflict).toBeInstanceOf(ManifestConflictError)
    expect(caughtConflict!.conflict.remoteManifest?.revision).toBe(2)
    expect(caughtConflict!.conflict.localBundle.subsections[0].content).toBe(
      '<p>Local Device A offline edit</p>'
    )

    // Resolution 1: keep-both -> reloads remote into original book AND creates distinct copy for local edits
    const keepBoth = await resolveConflictKeepBoth(scope, caughtConflict!.conflict)
    expect(keepBoth.copyBookUid).not.toBe(rev1.bookUid)
    const projects = await db.projects.toArray()
    expect(projects).toHaveLength(2)
    const originalSub = (
      await db.subsections.where('projectId').equals(keepBoth.remoteProjectId).toArray()
    )[0]
    const copySub = (
      await db.subsections.where('projectId').equals(keepBoth.copyProjectId).toArray()
    )[0]
    expect(originalSub.content).toBe('<p>Remote Device B Version 2 prose</p>')
    expect(copySub.content).toBe('<p>Local Device A offline edit</p>')

    // Resolution 2: reload-remote restores remote copy cleanly
    await db.subsections.update(originalSub.id, { content: '<p>Local scratch to discard</p>' })
    await resolveConflictReloadRemote(scope, rev1.bookUid)
    const reloaded = (
      await db.subsections.where('projectId').equals(keepBoth.remoteProjectId).toArray()
    )[0]
    expect(reloaded.content).toBe('<p>Remote Device B Version 2 prose</p>')

    // Resolution 3: keep-local commits local edits cleanly against observed remoteSha256
    const freshStat = await scope.client.storage.assets.stat(mPath)
    const keepLocalBundle = {
      ...caughtConflict!.conflict.localBundle,
      subsections: caughtConflict!.conflict.localBundle.subsections.map((s) => ({
        ...s,
        content: '<p>Authoritative Keep-Local Revision 3</p>'
      }))
    }
    const rev3 = await resolveConflictKeepLocal(scope, {
      ...caughtConflict!.conflict,
      projectId: keepBoth.remoteProjectId,
      remoteSha256: freshStat.sha256,
      localBundle: keepLocalBundle
    })
    expect(rev3.revision).toBe(3)
  })

  it('NEVER deletes unbacked guest DB or dirty account replica when backup fails; ONLY rebuilds clean Runtime-backed replica', async () => {
    // Case 1: Unbacked guest DB with failing backup -> MUST NOT delete!
    await switchActiveDatabase(GUEST_DB_NAME)
    setReplicaRuntimeBacking(false)
    setUncommittedLocalChanges(true)

    const deleteGuestSpy = vi.fn(async () => {})
    const guestErr = new Error('Corruption detected')
    guestErr.name = 'DataError'
    const guestOutcome = await recoverCorruptedDatabase(guestErr, {
      deleteFn: deleteGuestSpy,
      exportFn: async () => {
        throw new Error('Export failed on corrupt IndexedDB')
      }
    })
    expect(deleteGuestSpy).not.toHaveBeenCalled()
    expect(guestOutcome.deletedLocalReplica).toBe(false)
    expect(guestOutcome.requiresManualRecovery).toBe(true)
    expect(dbRecoveryState.corrupted).toBe(true)

    // Case 2: Runtime-backed account DB WITH uncommitted local edits -> MUST NOT delete!
    const acctDb = accountDbName('corrupt-dirty-acct')
    await switchActiveDatabase(acctDb)
    setReplicaRuntimeBacking(true)
    setUncommittedLocalChanges(true)

    const deleteDirtySpy = vi.fn(async () => {})
    const dirtyErr = new Error('Quota/corruption')
    dirtyErr.name = 'InvalidStateError'
    const dirtyOutcome = await recoverCorruptedDatabase(dirtyErr, {
      deleteFn: deleteDirtySpy,
      exportFn: async () => {
        throw new Error('Backup failed')
      }
    })
    expect(deleteDirtySpy).not.toHaveBeenCalled()
    expect(dirtyOutcome.deletedLocalReplica).toBe(false)
    expect(dirtyOutcome.requiresManualRecovery).toBe(true)

    // Case 3: Clean Runtime-backed working replica (zero uncommitted edits) -> safely rebuilds replica & triggers re-hydration!
    const cleanAcctDb = accountDbName('corrupt-clean-acct')
    await switchActiveDatabase(cleanAcctDb)
    setReplicaRuntimeBacking(true)
    setUncommittedLocalChanges(false)

    const rehydrateSpy = vi.fn(async () => {})
    const unsub = onWorkingReplicaRebuilt(rehydrateSpy)
    const deleteCleanSpy = vi.fn(async () => {})
    const cleanErr = new Error('Corrupt local cache')
    cleanErr.name = 'DataError'
    const cleanOutcome = await recoverCorruptedDatabase(cleanErr, {
      deleteFn: deleteCleanSpy,
      exportFn: async () => {
        throw new Error('Local replica unreadable')
      }
    })
    unsub()

    expect(deleteCleanSpy).toHaveBeenCalledTimes(1)
    expect(cleanOutcome.deletedLocalReplica).toBe(true)
    expect(cleanOutcome.recovered).toBe(true)
    expect(cleanOutcome.requiresManualRecovery).toBe(false)
    expect(rehydrateSpy).toHaveBeenCalledTimes(1)
  })
})
