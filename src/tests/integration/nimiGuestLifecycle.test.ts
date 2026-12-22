import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { defineComponent, h, onUnmounted } from 'vue'
import fs from 'node:fs'
import path from 'node:path'
import {
  db,
  GUEST_DB_NAME,
  getActiveDbName,
  switchActiveDatabase,
  inspectGuestDatabase,
  clearGuestDatabase,
  createVersatileDexie
} from '@/services/db-core'
import {
  nimiSessionState,
  attachToNimiShell,
  acceptGuestDraftImport,
  discardGuestDraftImport,
  markProjectDirty,
  syncProjectToRuntime,
  syncAllDirtyProjectsToRuntime,
  purgePrivateSessionAndReturnToGuest,
  isNimiConnectionRequiredError,
  __resetNimiSessionForTest
} from '@/services/nimi/nimiSession'
import { nimiExecuteTextTurn } from '@/services/nimi/aiBridge'
import App from '@/App.vue'
import { commitBookToRuntime } from '@/services/nimi/managedStorage'
import { aiGenerate } from '@/services/aiService'
import { useNotifications } from '@/composables/useNotifications'
import { useErrorTracker } from '@/composables/useErrorTracker'
import { useProjectStore } from '@/stores/projectStore'
import { buildDocx, buildEpub } from '@/services/compileManuscript'
import { createFakeNimiEnvironment, createFakeRuntimeBackend } from './nimiTestHarness'

async function createSampleBook(name: string, prose: string) {
  const now = new Date().toISOString()
  const projectId = await db.projects.add({
    name,
    genre: 'Literary',
    description: `Draft ${name}`,
    createdAt: now,
    updatedAt: now
  })
  const branchId = await db.branches.add({
    projectId,
    name: 'main',
    isMain: true,
    createdAt: now
  })
  const sectionId = await db.sections.add({
    projectId,
    branchId,
    title: 'Chapter 1',
    order: 0,
    createdAt: now,
    updatedAt: now
  })
  const subsectionId = await db.subsections.add({
    projectId,
    sectionId,
    branchId,
    title: 'Opening Scene',
    order: 0,
    content: prose,
    wordCount: 15,
    createdAt: now,
    updatedAt: now
  })
  await db.characters.add({
    projectId,
    name: 'Guest Hero',
    role: 'protagonist'
  })
  return { projectId, branchId, sectionId, subsectionId }
}

describe('Nimi Guest-Preview UX, requireNimiRuntime gating & account lifecycle isolation', () => {
  beforeEach(async () => {
    setActivePinia(createPinia())
    __resetNimiSessionForTest()
    useNotifications().dismissAllToasts()
    await switchActiveDatabase(GUEST_DB_NAME)
    await db.delete()
    await db.open()
  })

  afterEach(async () => {
    __resetNimiSessionForTest()
    await switchActiveDatabase(GUEST_DB_NAME)
  })

  it('opens immediately in isolated guest DB without login popup and compiles DOCX/EPUB locally offline', async () => {
    const env = createFakeNimiEnvironment()
    attachToNimiShell(env.shell)

    // Passive attach MUST NEVER trigger requireRuntime or openCenter
    expect(env.requireRuntimeSpy).not.toHaveBeenCalled()
    expect(env.openCenterSpy).not.toHaveBeenCalled()
    expect(getActiveDbName()).toBe(GUEST_DB_NAME)
    expect(nimiSessionState.mode).toBe('guest')
    expect(nimiSessionState.syncState).toBe('guest-local')

    await createSampleBook('Guest Offline Draft', '<p>The harbour fog parted at dawn.</p>')

    // Frontend DOCX & EPUB compilation works 100% offline in guest-preview mode!
    const compileData = {
      title: 'Guest Offline Draft',
      author: 'Guest Writer',
      subtitle: '',
      sections: [
        {
          id: 'ch1',
          title: 'Chapter 1',
          number: 1,
          volumeTitle: null,
          scenes: [
            {
              id: 's1',
              title: 'Opening Scene',
              text: 'The harbour fog parted at dawn.\n\nA lone lantern flickered along the pier.'
            }
          ]
        }
      ]
    }
    const docxBuf = await buildDocx(compileData as any, 'Guest Offline Draft')
    const epubBlob = await buildEpub(compileData as any, {
      title: 'Guest Offline Draft',
      author: 'Guest Writer'
    })
    expect(docxBuf.byteLength).toBeGreaterThan(500)
    expect(epubBlob.size).toBeGreaterThan(500)
    // Valid ZIP header ("PK") for both DOCX and EPUB
    const docxHead = new Uint8Array(docxBuf.slice(0, 2))
    const epubHead = new Uint8Array(await epubBlob.slice(0, 2).arrayBuffer())
    expect(String.fromCharCode(docxHead[0], docxHead[1])).toBe('PK')
    expect(String.fromCharCode(epubHead[0], epubHead[1])).toBe('PK')
  })

  it('gates user-initiated AI and sync via requireNimiRuntime and suppresses redundant red error toasts when blocked', async () => {
    const env = createFakeNimiEnvironment()
    attachToNimiShell(env.shell)
    const notifications = useNotifications()
    const errorTracker = useErrorTracker()

    let aiErr: unknown = null
    try {
      await aiGenerate('Write scene 1', 'You are a novelist', { feature: 'content' })
    } catch (err) {
      aiErr = err
      notifications.addToast(err instanceof Error ? err.message : String(err), 'danger')
      errorTracker.captureError(err, { source: 'ai', notify: true })
    }

    expect(isNimiConnectionRequiredError(aiErr)).toBe(true)
    expect(env.requireRuntimeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'ai', slotId: 'writing' })
    )
    // ZERO red error toasts shown when Nimi shell already handled the connection prompt!
    expect(notifications.toasts.value).toHaveLength(0)

    // Explicit sync button also gates through requireNimiRuntime({ action: 'storage' })
    await expect(syncAllDirtyProjectsToRuntime({ interactive: true })).rejects.toSatisfy(
      (err: unknown) => isNimiConnectionRequiredError(err)
    )
    expect(env.requireRuntimeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'storage' })
    )
  })

  it('prompts explicitly once on non-empty guest draft import, rolls back without clearing guest DB on commit failure, and never merges silently', async () => {
    const env = createFakeNimiEnvironment({ accountId: 'acct-alpha', displayName: 'Alpha' })

    // Pre-populate Account Alpha's Runtime with an existing book (whose local id happens to be 1!)
    const preScope = env.runtime.createScope({ viewKey: 'vk-pre' })
    await createSampleBook('Alpha Existing Remote Novel', '<p>Authoritative remote prose.</p>')
    const preProjects = await db.projects.toArray()
    await commitBookToRuntime(preScope, preProjects[0].id)

    // Reset guest DB and create a distinct guest draft (also local id = 1!)
    await db.delete()
    await db.open()
    await createSampleBook('Unsynced Guest Novel', '<p>Written before connecting Nimi PC.</p>')
    expect((await inspectGuestDatabase()).count).toBe(1)

    // Attach shell and connect Account Alpha
    attachToNimiShell(env.shell)
    await env.connectAccount()

    // Account DB is active, hydrated with Alpha's remote book ONLY (guest NOT silently merged!)
    expect(getActiveDbName()).not.toBe(GUEST_DB_NAME)
    expect(nimiSessionState.mode).toBe('nimi')
    expect(nimiSessionState.guestImportPrompt.visible).toBe(true)
    expect(nimiSessionState.guestImportPrompt.projectNames).toEqual(['Unsynced Guest Novel'])
    const acctProjectsBeforeImport = await db.projects.toArray()
    expect(acctProjectsBeforeImport.map((p: any) => p.name)).toEqual([
      'Alpha Existing Remote Novel'
    ])

    // Simulate Runtime commit failure during explicit import -> guest DB MUST stay intact & account DB rolled back!
    env.runtime.failNextAssetWrite(new Error('Simulated Runtime upload failure'))
    await expect(acceptGuestDraftImport()).rejects.toThrow('Simulated Runtime upload failure')
    expect((await inspectGuestDatabase()).count).toBe(1)
    expect((await db.projects.toArray()).map((p: any) => p.name)).toEqual([
      'Alpha Existing Remote Novel'
    ])

    // Now accept import cleanly -> both books coexist with zero ID collision AND guest DB clears ONLY after durable commit!
    const imported = await acceptGuestDraftImport()
    expect(imported.importedCount).toBe(1)
    expect(nimiSessionState.guestImportPrompt.visible).toBe(false)
    expect((await inspectGuestDatabase()).count).toBe(0)
    const allAcctProjects = await db.projects.toArray()
    expect(allAcctProjects.map((p: any) => p.name).sort()).toEqual([
      'Alpha Existing Remote Novel',
      'Unsynced Guest Novel'
    ])
    expect(await db.characters.count()).toBe(2)

    // Also test explicit Discard path
    const guestDb = createVersatileDexie(GUEST_DB_NAME)
    await guestDb.open()
    await guestDb.projects.add({
      name: 'Disposable Guest Scratch',
      createdAt: new Date().toISOString()
    })
    guestDb.close()
    await discardGuestDraftImport()
    expect((await inspectGuestDatabase()).count).toBe(0)
  })

  it('preserves uncommitted drafts on transient retained Web disconnect and purges private DB + stores on sign-out, revocation, and account switch', async () => {
    const runtimeA = createFakeRuntimeBackend()
    const runtimeB = createFakeRuntimeBackend()
    const env = createFakeNimiEnvironment({
      accountId: 'acct-A',
      displayName: 'Author A',
      runtime: runtimeA
    })

    attachToNimiShell(env.shell)
    await env.connectAccount()
    const acctADbName = getActiveDbName()
    expect(acctADbName).not.toBe(GUEST_DB_NAME)

    // Create a local draft in Account A and mark it dirty
    const { projectId } = await createSampleBook(
      'Account A Secret Draft',
      '<p>Uncommitted secret prose.</p>'
    )
    markProjectDirty(projectId)
    const projectStore = useProjectStore()
    projectStore.currentProjectId = projectId
    projectStore.currentProjectName = 'Account A Secret Draft'

    // 1. Transient Web disconnect (`nimi:disconnected({ retained: true })` followed immediately by `nimi:scope-change({ scope: null, viewKey })` while view !== null)
    await env.triggerRetainedTransientDisconnect()
    expect(getActiveDbName()).toBe(acctADbName)
    expect(nimiSessionState.retainedDisconnected).toBe(true)
    expect(nimiSessionState.connected).toBe(false)
    expect(nimiSessionState.syncState).toBe('disconnected') // Never falsely claims saved!
    expect((await db.projects.toArray()).map((p: any) => p.name)).toEqual([
      'Account A Secret Draft'
    ])

    // 2. Account switch (Account A -> Account B) MUST purge Account A's private working DB & Pinia stores!
    await env.connectAccount({
      accountId: 'acct-B',
      displayName: 'Author B',
      handle: 'author-b',
      runtimeOverride: runtimeB
    })
    const acctBDbName = getActiveDbName()
    expect(acctBDbName).not.toBe(acctADbName)
    expect(acctBDbName).not.toBe(GUEST_DB_NAME)
    // Account B sees zero projects from Account A, and in-memory Pinia store was purged!
    expect(await db.projects.toArray()).toEqual([])
    expect(projectStore.currentProjectId).toBeNull()
    expect(projectStore.currentProjectName).toBe('')

    // Verify Account A's Dexie DB was actually purged on disk
    const checkA = createVersatileDexie(acctADbName)
    await checkA.open()
    expect(await checkA.projects.count()).toBe(0)
    checkA.close()

    // 3. Account B writes a book, then receives `nimi:revoked` -> purges Account B working DB & returns cleanly to guest mode!
    await createSampleBook('Account B Private Book', '<p>Confidential B prose.</p>')
    await env.revoke('SESSION_REVOKED')
    expect(getActiveDbName()).toBe(GUEST_DB_NAME)
    expect(nimiSessionState.mode).toBe('guest')
    expect(nimiSessionState.revokedReason).toBe('SESSION_REVOKED')
    const checkB = createVersatileDexie(acctBDbName)
    await checkB.open()
    expect(await checkB.projects.count()).toBe(0)
    checkB.close()

    // 4. Sign-out also purges cleanly
    await env.connectAccount({
      accountId: 'acct-C',
      displayName: 'Author C',
      runtimeOverride: runtimeB
    })
    const acctCDbName = getActiveDbName()
    await createSampleBook('Account C Book', '<p>Confidential C prose.</p>')
    await env.signOut()
    expect(getActiveDbName()).toBe(GUEST_DB_NAME)
    const checkC = createVersatileDexie(acctCDbName)
    await checkC.open()
    expect(await checkC.projects.count()).toBe(0)
    checkC.close()
    await clearGuestDatabase()
  })

  it('hydrates an already-connected late-mounted <nimi-shell> immediately and never silently merges guest DB on interactive sync', async () => {
    // 1. Late-mounted shell that ALREADY has a live scope when attached
    const runtime = createFakeRuntimeBackend()
    const preScope = runtime.createScope({ viewKey: 'vk-late' })
    await createSampleBook('Remote Late-Attach Novel', '<p>Already on Nimi PC.</p>')
    const preProjects = await db.projects.toArray()
    await commitBookToRuntime(preScope, preProjects[0].id)

    await db.delete()
    await db.open()
    await createSampleBook('Local Guest Draft Before Late Attach', '<p>Guest work.</p>')

    const env = createFakeNimiEnvironment({ accountId: 'acct-late', runtime })
    // Connect the fake shell BEFORE attaching listener (simulates late shell mount)
    await env.connectAccount()
    attachToNimiShell(env.shell)
    await env.flushMicrotasks()

    expect(nimiSessionState.mode).toBe('nimi')
    expect(getActiveDbName()).not.toBe(GUEST_DB_NAME)
    expect((await db.projects.toArray()).map((p: any) => p.name)).toEqual([
      'Remote Late-Attach Novel'
    ])
    // Non-empty guest draft surfaced explicit prompt rather than auto-merging!
    expect(nimiSessionState.guestImportPrompt.visible).toBe(true)
    expect((await inspectGuestDatabase()).count).toBe(1)

    // 2. Calling syncAllDirtyProjectsToRuntime({ interactive: true }) while still in guest mode
    //    when requireRuntime returns an authenticated scope switches to account DB & prompts import!
    __resetNimiSessionForTest()
    await switchActiveDatabase(GUEST_DB_NAME)
    const env2 = createFakeNimiEnvironment({ accountId: 'acct-late-sync', runtime })
    attachToNimiShell(env2.shell)
    env2.requireRuntimeSpy.mockImplementationOnce(async () => ({
      ok: true as const,
      scope: await env2.connectAccount({ viewKey: 'vk-late-sync', emitScopeChange: false })
    }))

    const syncRes = await syncAllDirtyProjectsToRuntime({ interactive: true })
    expect(syncRes.committed).toBe(0)
    expect(nimiSessionState.mode).toBe('nimi')
    expect(nimiSessionState.guestImportPrompt.visible).toBe(true)
    expect((await inspectGuestDatabase()).count).toBe(1)
  })

  it('mounts <nimi-shell> as an empty sibling in index.html (not wrapping App.vue), tears down active /editor view on revocation/sign-out/account-switch, and aborts in-flight AI turns immediately', async () => {
    // 1. Verify index.html sibling structure and App.vue has NO wrapping <nimi-shell>
    const rootDir = path.resolve(__dirname, '../../..')
    const indexHtml = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8')
    const appVue = fs.readFileSync(path.join(rootDir, 'src/App.vue'), 'utf8')
    expect(indexHtml).toMatch(
      /<nimi-shell[^>]*access-mode="guest-preview"[^>]*><\/nimi-shell>\s*<div id="app"><\/div>/
    )
    expect(appVue).not.toContain('<nimi-shell')

    // 2. Mount App.vue on `/editor/1` with an editor stub that tracks mount/unmount lifecycle
    let editorUnmounts = 0
    let activeEditorInstances = 0
    const FakeEditorView = defineComponent({
      name: 'FakeEditorView',
      setup() {
        activeEditorInstances++
        onUnmounted(() => {
          activeEditorInstances--
          editorUnmounts++
        })
        return () => h('div', { 'data-test': 'fake-editor' }, 'Editor Mounted')
      }
    })
    const FakeWorkspaceView = defineComponent({
      name: 'FakeWorkspaceView',
      setup() {
        return () => h('div', { 'data-test': 'fake-workspace' }, 'Workspace Mounted')
      }
    })
    const testRouter = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/workspace', component: FakeWorkspaceView },
        { path: '/editor/:projectId', component: FakeEditorView }
      ]
    })
    await testRouter.push('/editor/1')
    await testRouter.isReady()

    const wrapper = mount(App, {
      global: {
        plugins: [testRouter],
        stubs: {
          NotificationHost: true,
          ActivityToast: true,
          ActivityDrawer: true,
          NimiGuestImportDialog: true
        }
      }
    })
    expect(activeEditorInstances).toBe(1)
    expect(testRouter.currentRoute.value.path).toBe('/editor/1')

    // Connect Account A, then revoke -> MUST bump sessionEpoch, unmount EditorView completely, and navigate to /workspace!
    const env = createFakeNimiEnvironment({ accountId: 'acct-teardown-A' })
    attachToNimiShell(env.shell)
    await env.connectAccount()
    const epochBeforeRevoke = nimiSessionState.sessionEpoch

    await env.revoke('DEVICE_REVOKED')
    await env.flushMicrotasks()
    expect(nimiSessionState.sessionEpoch).toBe(epochBeforeRevoke + 1)
    expect(editorUnmounts).toBeGreaterThanOrEqual(1)
    expect(activeEditorInstances).toBe(0)
    expect(testRouter.currentRoute.value.path).toBe('/workspace')

    // Re-enter `/editor/2` under Account A, then switch to Account B -> MUST bump sessionEpoch, unmount EditorView, and navigate to /workspace!
    await env.connectAccount({ accountId: 'acct-teardown-A' })
    await testRouter.push('/editor/2')
    await env.flushMicrotasks()
    expect(activeEditorInstances).toBe(1)
    const unmountsBeforeSwitch = editorUnmounts
    const epochBeforeSwitch = nimiSessionState.sessionEpoch

    await env.connectAccount({ accountId: 'acct-teardown-B', handle: 'author-b' })
    await env.flushMicrotasks()
    expect(nimiSessionState.sessionEpoch).toBe(epochBeforeSwitch + 1)
    expect(editorUnmounts).toBeGreaterThan(unmountsBeforeSwitch)
    expect(activeEditorInstances).toBe(0)
    expect(testRouter.currentRoute.value.path).toBe('/workspace')

    // 3. Active in-flight AI stream MUST abort and call stream.cancel() when `purgePrivateSessionAndReturnToGuest()` runs
    //    EVEN IF `scope.signal.aborted` is still false!
    const cancelSpy = vi.fn(async () => {})
    let releaseStreamStep!: () => void
    env.runtime.streamTurnMock.mockImplementationOnce(async () => ({
      cancel: cancelSpy,
      async *[Symbol.asyncIterator]() {
        yield { type: 'delta', text: 'Partial secret output', traceId: 'tr-purge' }
        await new Promise<void>((resolve) => {
          releaseStreamStep = resolve
        })
        yield { type: 'delta', text: ' after purge', traceId: 'tr-purge' }
      }
    }))

    const turnPromise = nimiExecuteTextTurn('Write private chapter', '', { feature: 'content' })
    // Let the first delta yield and attach the session abort listener
    await new Promise((r) => setTimeout(r, 25))
    expect(env.shell.scope?.signal.aborted).toBe(false)

    // Manual purge while scope.signal is NOT aborted yet
    const purgePromise = purgePrivateSessionAndReturnToGuest('manual-logout')
    releaseStreamStep()
    await expect(turnPromise).rejects.toThrow()
    await purgePromise
    expect(cancelSpy).toHaveBeenCalledTimes(1)

    wrapper.unmount()
  })

  it('handles @nimiplatform/app-shell@0.28 scope-change reasons: manual-disconnect, cross-account viewKey cleanup, and explicit signed-out clearing revocation', async () => {
    const env = createFakeNimiEnvironment({ accountId: 'acct-v27-A', displayName: 'Author 27A' })
    attachToNimiShell(env.shell)
    await env.connectAccount({ viewKey: 'vk-27-A' })
    const dbA = getActiveDbName()
    expect(dbA).not.toBe(GUEST_DB_NAME)

    await createSampleBook('Private 27A Draft', '<p>Secret 27A prose.</p>')

    // 1. Cross-account viewKey change (`reason: 'session-changed'`, `retained: false`) MUST purge Account A immediately!
    await env.triggerCrossAccountViewKeyChange('vk-27-B')
    expect(getActiveDbName()).toBe(GUEST_DB_NAME)
    expect(nimiSessionState.mode).toBe('guest')
    expect(nimiSessionState.revokedReason).toBeNull()
    const checkA = createVersatileDexie(dbA)
    await checkA.open()
    expect(await checkA.projects.count()).toBe(0)
    checkA.close()

    // 2. Manual disconnect (`reason: 'manual-disconnect'`, `retained: false`) purges private DB cleanly without marking revokedReason
    await env.connectAccount({ accountId: 'acct-v27-B', viewKey: 'vk-27-B2' })
    const dbB = getActiveDbName()
    await createSampleBook('Private 27B Draft', '<p>Secret 27B prose.</p>')
    await env.manualDisconnect()
    expect(getActiveDbName()).toBe(GUEST_DB_NAME)
    expect(nimiSessionState.mode).toBe('guest')
    expect(nimiSessionState.revokedReason).toBeNull()
    const checkB = createVersatileDexie(dbB)
    await checkB.open()
    expect(await checkB.projects.count()).toBe(0)
    checkB.close()

    // 3. Explicit signed-out (`runtime.reason === 'signed-out'`) AFTER revocation MUST clear `revokedReason`!
    await env.connectAccount({ accountId: 'acct-v27-C', viewKey: 'vk-27-C' })
    await env.revoke('DEVICE_REVOKED')
    expect(nimiSessionState.mode).toBe('guest')
    expect(nimiSessionState.revokedReason).toBe('DEVICE_REVOKED')

    await env.explicitSignOutStateOnly()
    expect(nimiSessionState.mode).toBe('guest')
    expect(nimiSessionState.revokedReason).toBeNull()
  })

  it('distinguishes an absent view from snapshot-only revocation, including late attach', async () => {
    const env = createFakeNimiEnvironment()
    await env.updateAdmission(true)
    attachToNimiShell(env.shell)
    expect(nimiSessionState.revokedReason).toBe('revoked')

    await env.connectAccount()
    const accountDb = getActiveDbName()
    expect(accountDb).not.toBe(GUEST_DB_NAME)
    await env.updateAdmission(false)
    expect(nimiSessionState.connected).toBe(false)
    expect(getActiveDbName()).toBe(accountDb)
    expect(nimiSessionState.revokedReason).toBeNull()
    await env.updateAdmission(true)
    expect(nimiSessionState.revokedReason).toBe('revoked')
    expect(getActiveDbName()).toBe(GUEST_DB_NAME)
  })

  it('preserves uncommitted drafts across Hosted Web distinct viewKeys (scope=connection-1->2, identity=identity-1, view=web-1-1) on late-attach, nimi:ready, transient disconnect, and reconnect, and prevents in-flight revocation purge from clobbering explicit sign-out', async () => {
    const runtime = createFakeRuntimeBackend()
    const env = createFakeNimiEnvironment({
      accountId: 'acct-hosted-web',
      displayName: 'Hosted Writer',
      runtime
    })

    // 1. Late-attach with distinct 0.28 Hosted Web keys (scope.viewKey !== identity.viewKey !== view.viewKey)
    await env.connectAccount({
      scopeViewKey: 'connection-1',
      identityViewKey: 'identity-1',
      stableViewKey: 'web-1-1',
      emitScopeChange: false
    })
    attachToNimiShell(env.shell)
    await env.emitReady()

    const acctDbName = getActiveDbName()
    expect(acctDbName).not.toBe(GUEST_DB_NAME)
    expect(nimiSessionState.mode).toBe('nimi')
    expect(nimiSessionState.connected).toBe(true)

    // Write an uncommitted local draft and mark it dirty
    const { projectId } = await createSampleBook(
      'Hosted Web Retained Draft',
      '<p>Draft edited before transient disconnect.</p>'
    )
    markProjectDirty(projectId)

    // 2. Transient disconnect emits view.viewKey ('web-1-1') while identity.viewKey stays 'identity-1'
    await env.triggerRetainedTransientDisconnect()
    expect(getActiveDbName()).toBe(acctDbName)
    expect(nimiSessionState.mode).toBe('nimi')
    expect(nimiSessionState.retainedDisconnected).toBe(true)
    expect(nimiSessionState.connected).toBe(false)
    expect((await db.projects.toArray()).map((p: any) => p.name)).toEqual([
      'Hosted Web Retained Draft'
    ])

    // 3. Reconnect with a brand-new per-connection scope.viewKey ('connection-2') while view.viewKey stays 'web-1-1'
    await env.connectAccount({
      scopeViewKey: 'connection-2',
      identityViewKey: 'identity-1',
      stableViewKey: 'web-1-1'
    })
    expect(getActiveDbName()).toBe(acctDbName)
    expect(nimiSessionState.connected).toBe(true)
    expect(nimiSessionState.retainedDisconnected).toBe(false)
    expect(nimiSessionState.syncState).toBe('synced')
    expect((await db.projects.toArray()).map((p: any) => p.name)).toEqual([
      'Hosted Web Retained Draft'
    ])
    // Dirty draft was flushed durably to Runtime on reconnect!
    expect(runtime.manifestPaths().length).toBe(1)

    // 4. Race test: explicit signed-out arriving WHILE an older revocation purge is still in-flight MUST stay cleared (`null`)!
    const revokePurgePromise = purgePrivateSessionAndReturnToGuest('DEVICE_REVOKED')
    await env.explicitSignOutStateOnly()
    await revokePurgePromise
    expect(nimiSessionState.mode).toBe('guest')
    expect(nimiSessionState.revokedReason).toBeNull()
  })

  it('prevents stale-session hydration backfill on account switch/revocation and preserves dirty flag when newer local edits arrive mid-sync', async () => {
    const runtimeA = createFakeRuntimeBackend()
    const runtimeB = createFakeRuntimeBackend()

    // Seed Account A remote storage with a confidential book
    const seedScopeA = runtimeA.createScope({ viewKey: 'vk-seed-a' })
    await createSampleBook('Account A Confidential Book', '<p>Top secret A prose.</p>')
    const seeded = await db.projects.toArray()
    await commitBookToRuntime(seedScopeA, seeded[0].id)
    await clearGuestDatabase()

    // Delay Account A's scope storage.assets.read so we can switch to Account B mid-hydration!
    let releaseSlowAssetRead!: () => void
    let slowReadEntered!: () => void
    const slowReadStarted = new Promise<void>((resolve) => {
      slowReadEntered = resolve
    })
    const origCreateScopeA = runtimeA.createScope
    runtimeA.createScope = (opts) => {
      const scope = origCreateScopeA(opts)
      const origRead = scope.client.storage.assets.read
      vi.spyOn(scope.client.storage.assets, 'read').mockImplementation(async (input) => {
        slowReadEntered()
        await new Promise<void>((resolve) => {
          releaseSlowAssetRead = resolve
        })
        return origRead(input)
      })
      return scope
    }

    const env = createFakeNimiEnvironment({
      accountId: 'acct-slow-A',
      displayName: 'Slow Author A',
      runtime: runtimeA
    })
    attachToNimiShell(env.shell)

    // 1. Start connecting Account A (do NOT await flushMicrotasks yet because read is paused!)
    const connectAPromise = env.connectAccount({
      accountId: 'acct-slow-A',
      displayName: 'Slow Author A',
      stableViewKey: 'web-A-1',
      scopeViewKey: 'connection-1',
      runtimeOverride: runtimeA
    })
    await slowReadStarted

    // 2. While Account A is mid-hydration, switch to Account B!
    const connectBPromise = env.connectAccount({
      accountId: 'acct-fast-B',
      displayName: 'Fast Author B',
      handle: 'fast-b',
      stableViewKey: 'web-B-1',
      scopeViewKey: 'connection-2',
      runtimeOverride: runtimeB
    })
    // Release Account A's delayed read AFTER Account B has initiated switch!
    releaseSlowAssetRead()
    await Promise.all([connectAPromise, connectBPromise])

    // Account B MUST be active with ZERO leaked books from Account A!
    expect(nimiSessionState.accountKey).toBe('acct-fast-B')
    expect(nimiSessionState.mode).toBe('nimi')
    expect(await db.projects.toArray()).toEqual([])

    // 3. Delayed sync receipt vs newer local edit in Account B
    const { projectId: projB } = await createSampleBook(
      'Account B Active Novel',
      '<p>Initial B draft.</p>'
    )
    markProjectDirty(projB)
    const activeScopeB = env.shell.snapshot.view!.scope!
    const origWriteB = activeScopeB.client.storage.assets.write
    let releaseManifestWriteB!: () => void
    let manifestWriteEnteredB!: () => void
    const manifestWriteStartedB = new Promise<void>((resolve) => {
      manifestWriteEnteredB = resolve
    })
    const writeSpyB = vi
      .spyOn(activeScopeB.client.storage.assets, 'write')
      .mockImplementation(async (input) => {
        if (input.relativePath.endsWith('/manifest.json')) {
          manifestWriteEnteredB()
          await new Promise<void>((resolve) => {
            releaseManifestWriteB = resolve
          })
        }
        return origWriteB(input)
      })

    const firstSync = syncProjectToRuntime(projB)
    await manifestWriteStartedB
    // Author makes a newer local edit while first sync is still awaiting remote manifest confirmation!
    markProjectDirty(projB)
    releaseManifestWriteB()
    const firstResult = await firstSync
    expect(firstResult.synced).toBe(false)
    expect(nimiSessionState.pendingDirtyProjectIds).toContain(String(projB))
    expect(nimiSessionState.syncState).toBe('dirty')

    // Restore write and flush cleanly
    writeSpyB.mockRestore()
    const secondResult = await syncProjectToRuntime(projB)
    expect(secondResult.synced).toBe(true)
    expect(nimiSessionState.pendingDirtyProjectIds).toEqual([])
    expect(nimiSessionState.syncState).toBe('synced')
  })
})
