import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { db, GUEST_DB_NAME, switchActiveDatabase } from '@/services/db-core'
import { copyManuscriptToBranch, forkBranchAtomic } from '@/services/db-branches'
import { useWhatIfBranch } from '@/composables/useWhatIfBranch'
import { useSnapshotStore } from '@/stores/snapshotStore'
import { attachToNimiShell, __resetNimiSessionForTest } from '@/services/nimi/nimiSession'
import { createFakeNimiEnvironment } from './nimiTestHarness'

// Deterministic stand-in planner/writer/critic matching `whatIfBranch.test.js`
const aiGenerateJson = vi.fn(async (prompt: string) => {
  if (prompt.includes('"divergenceFact"')) {
    return {
      divergenceFact: 'Kael betrayed Silver Harbor in Chapter 5.',
      divergenceBrief: 'Kael secretly opens the northern gate and defects to Obsidian Tower.'
    }
  }
  if (prompt.includes('"needs"')) {
    return {
      needs: 'Kael remains loyal at Silver Harbor',
      conflict: 'Kael has already defected to Obsidian Tower',
      action: 'revise'
    }
  }
  if (prompt.includes('"assumesAway"')) {
    return { present: 'yes', where: 'Obsidian Tower', shownMove: '', assumesAway: '' }
  }
  if (prompt.includes('Record, from this passage only')) {
    return {
      summary: 'Branch digest: Kael defected to Obsidian Tower.',
      keyFacts: ['Kael defected to Obsidian Tower'],
      characters: [{ name: 'Kael' }],
      places: [{ name: 'Obsidian Tower' }],
      relationships: []
    }
  }
  return { brief: 'Rewrite this scene after Kael defects to Obsidian Tower.' }
})

vi.mock('@/composables/useAiService', () => ({
  aiGenerateJson: (prompt: string) => aiGenerateJson(prompt)
}))

vi.mock('@/composables/useVolumeStoryGenerator', () => ({
  useVolumeStoryGenerator: () => ({
    progress: { statusText: '' },
    async writeWhatIf(args: { projectId: number }) {
      const { useBranchStore } = await import('@/stores/branchStore')
      const branchId = useBranchStore().activeBranchId
      const pending = await db.subsections
        .where({ projectId: args.projectId, branchId })
        .filter((s: any) => s.contentStatus === 'pending')
        .toArray()
      const uniqueProse = [
        '<p>ALT BRANCH REWRITE #1: Under moonless fog, Kael unbolted the northern lock and crossed the salt marshes toward Obsidian Tower.</p>',
        '<p>ALT BRANCH REWRITE #2: At dawn Lyra discovered the shattered seal inside the archive and dispatched swift riders south.</p>',
        '<p>ALT BRANCH REWRITE #3: Harbor watchmen lit crimson beacons along every pier while iron galleys formed a defensive crescent.</p>',
        '<p>ALT BRANCH REWRITE #4: Winter storms broke above the battlements as siege engines rolled through the mountain pass.</p>'
      ]
      let seq = 0
      for (const s of pending) {
        const content =
          uniqueProse[seq] ??
          `<p>ALT BRANCH REWRITE #${seq + 1}: Distinct narrative progression for ${s.title}.</p>`
        seq++
        await db.subsections.update(s.id, {
          content,
          contentStatus: 'generated'
        })
      }
      return { written: seq }
    }
  })
}))

vi.mock('@/composables/useStoryCritic', () => ({
  useStoryCritic: () => ({
    async checkContradictions() {
      return { characterIssues: [] }
    },
    repairSentence: async (s: string) => s
  })
}))

async function seedFiveChapterNovel() {
  const now = new Date().toISOString()
  const projectId = await db.projects.add({
    name: 'Chronicles of the Fifth Gate',
    genre: 'Fantasy',
    description: 'An epic novel testing Chapter 5 What-If branching and rollback.',
    createdAt: now,
    updatedAt: now
  })

  const mainBranchId = await db.branches.add({
    projectId,
    name: 'main',
    isMain: true,
    createdAt: now
  })

  const kaelId = await db.characters.add({
    projectId,
    name: 'Kael',
    role: 'protagonist',
    description: 'Captain of the Silver Harbor guard.'
  })
  const lyraId = await db.characters.add({
    projectId,
    name: 'Lyra',
    role: 'ally',
    description: 'Archivist of the northern spire.'
  })

  const sectionIds: number[] = []
  const chapter5SceneIds: number[] = []
  let chapter6SceneId = 0
  let globalSceneNumber = 0

  for (let ch = 1; ch <= 6; ch++) {
    const secId = await db.sections.add({
      projectId,
      branchId: mainBranchId,
      title: `Chapter ${ch}`,
      order: ch - 1,
      status: 'draft',
      createdAt: now,
      updatedAt: now
    })
    sectionIds.push(secId)

    const sceneCount = ch === 5 ? 3 : 1
    for (let s = 1; s <= sceneCount; s++) {
      globalSceneNumber++
      const subId = await db.subsections.add({
        projectId,
        sectionId: secId,
        branchId: mainBranchId,
        title: `Ch${ch} Scene ${s}`,
        order: s - 1,
        sceneNumber: globalSceneNumber,
        content: `<p>Original main prose for Chapter ${ch} Scene ${s}. Kael guards Silver Harbor.</p>`,
        wordCount: 12,
        summary: `Main summary Ch${ch} S${s}: Kael guards Silver Harbor.`,
        createdAt: now,
        updatedAt: now
      })

      await db.sceneDigests.add({
        projectId,
        branchId: mainBranchId,
        subsectionId: subId,
        chapterNumber: ch,
        sceneOrder: s,
        summary: `Main digest for Ch${ch} S${s}`,
        facts: [`Kael is loyal at Silver Harbor in Ch${ch} S${s}`],
        updatedAt: now
      })

      await db.entityStates.add({
        projectId,
        branchId: mainBranchId,
        entityId: kaelId,
        entityName: 'Kael',
        sceneId: String(subId),
        chapterNumber: ch,
        location: 'Silver Harbor',
        status: 'loyal',
        notes: `Main state Ch${ch} S${s}`
      })

      if (ch === 5) chapter5SceneIds.push(subId)
      if (ch === 6) chapter6SceneId = subId
    }

    await db.chapterDigests.add({
      projectId,
      branchId: mainBranchId,
      chapterNumber: ch,
      summary: `Main chapter ${ch} rollup: Kael stays loyal at Silver Harbor.`,
      updatedAt: now
    })
  }

  return {
    projectId,
    mainBranchId,
    kaelId,
    lyraId,
    sectionIds,
    chapter5SceneIds,
    chapter6SceneId
  }
}

describe('Versatile Audit Acceptance — Chapter 5 What-If branch, selective 2-scene merge & atomic rollback', () => {
  beforeEach(async () => {
    setActivePinia(createPinia())
    __resetNimiSessionForTest()
    vi.clearAllMocks()
    await switchActiveDatabase(GUEST_DB_NAME)
    await db.delete()
    await db.open()
  })

  afterEach(async () => {
    __resetNimiSessionForTest()
    await switchActiveDatabase(GUEST_DB_NAME)
  })

  it('branches from Chapter 5, selectively merges 2 scenes, and rolls back leaving original prose + character/knowledge state 100% intact', async () => {
    const { projectId, mainBranchId, kaelId, chapter5SceneIds, chapter6SceneId } =
      await seedFiveChapterNovel()

    // Capture exact pre-branch baseline of all main scenes, digests, and character states
    const baselineMainScenes = await db.subsections
      .where('projectId')
      .equals(projectId)
      .filter((s: any) => s.branchId === mainBranchId)
      .toArray()
    const baselineMainDigests = await db.sceneDigests
      .where('projectId')
      .equals(projectId)
      .filter((d: any) => d.branchId === mainBranchId)
      .toArray()
    const baselineMainEntityStates = await db.entityStates
      .where('projectId')
      .equals(projectId)
      .filter((e: any) => e.branchId === mainBranchId)
      .toArray()
    const baselineChapterDigests = await db.chapterDigests
      .where('projectId')
      .equals(projectId)
      .filter((c: any) => c.branchId === mainBranchId)
      .toArray()

    const whatIf = useWhatIfBranch()

    // 1. Fork a What-If branch starting at Chapter 5 Scene 1
    const branch = await whatIf.fork(
      projectId,
      mainBranchId,
      chapter5SceneIds[0],
      'What if Kael betrays Silver Harbor in Chapter 5?'
    )
    expect(branch?.id).toBeTruthy()

    // Verify atomic fork copied BOTH prose AND knowledge (sceneDigests, entityStates, chapterDigests)
    const branchScenes = await db.subsections
      .where('projectId')
      .equals(projectId)
      .filter((s: any) => s.branchId === branch.id)
      .toArray()
    const branchEntityStates = await db.entityStates
      .where('projectId')
      .equals(projectId)
      .filter((e: any) => e.branchId === branch.id)
      .toArray()
    const branchDigests = await db.sceneDigests
      .where('projectId')
      .equals(projectId)
      .filter((d: any) => d.branchId === branch.id)
      .toArray()
    const branchChapterDigests = await db.chapterDigests
      .where('projectId')
      .equals(projectId)
      .filter((c: any) => c.branchId === branch.id)
      .toArray()

    expect(branchScenes.length).toBe(baselineMainScenes.length)
    expect(branchEntityStates.length).toBe(baselineMainEntityStates.length)
    expect(branchDigests.length).toBe(baselineMainDigests.length)
    expect(branchChapterDigests.length).toBe(baselineChapterDigests.length)

    // Plan + rewrite Chapter 5+ scenes on the branch
    const plan = await whatIf.plan(projectId, branch.id)
    expect(plan.scenes.length).toBe(4) // 3 scenes in Chapter 5 + 1 scene in Chapter 6
    const writtenPlan = await whatIf.write(projectId, branch.id)
    expect(writtenPlan.scenes.filter((s) => s.outcome === 'written').length).toBe(4)

    // Update branch character states & digests on the rewritten Chapter 5 scenes
    const diffRows = await whatIf.compare(projectId, branch.id)
    const ch5Entry1 = diffRows.find((e) => e.sourceId === chapter5SceneIds[0])!
    const ch5Entry2 = diffRows.find((e) => e.sourceId === chapter5SceneIds[1])!
    const ch5Entry3 = diffRows.find((e) => e.sourceId === chapter5SceneIds[2])!
    expect(ch5Entry1 && ch5Entry2 && ch5Entry3).toBeTruthy()

    for (const entry of [ch5Entry1, ch5Entry2, ch5Entry3]) {
      const bState = await db.entityStates
        .where('projectId')
        .equals(projectId)
        .filter((e: any) => e.sceneId === String(entry.branchId))
        .first()
      if (bState) {
        await db.entityStates.update(bState.id, {
          branchId: branch.id,
          entityId: kaelId,
          entityName: 'Kael',
          location: 'Obsidian Tower',
          status: 'betrayed',
          notes: 'Branch state: Kael defected'
        })
      } else {
        await db.entityStates.add({
          projectId,
          branchId: branch.id,
          entityId: kaelId,
          entityName: 'Kael',
          sceneId: String(entry.branchId),
          chapterNumber: 5,
          location: 'Obsidian Tower',
          status: 'betrayed',
          notes: 'Branch state: Kael defected'
        })
      }
      const bDigest = await db.sceneDigests
        .where('projectId')
        .equals(projectId)
        .filter((d: any) => d.subsectionId === entry.branchId)
        .first()
      expect(bDigest).toBeTruthy()
      await db.sceneDigests.update(bDigest.id, {
        summary: 'Branch digest: Kael defected to Obsidian Tower',
        facts: ['Kael defected']
      })
    }

    // 2. Selectively merge ONLY 2 scenes (Ch5 Scene 1 & Ch5 Scene 2) into main!
    const mergedCount = await whatIf.merge(projectId, branch.id, [
      chapter5SceneIds[0],
      chapter5SceneIds[1]
    ])
    expect(mergedCount).toBe(2)

    // Verify ONLY those 2 scenes & their character states/digests updated on main; Scene 3 & Ch6 untouched!
    const mainS1After = await db.subsections.get(chapter5SceneIds[0])
    const mainS2After = await db.subsections.get(chapter5SceneIds[1])
    const mainS3After = await db.subsections.get(chapter5SceneIds[2])
    const mainCh6After = await db.subsections.get(chapter6SceneId)

    expect(mainS1After.content).toContain('ALT BRANCH REWRITE')
    expect(mainS2After.content).toContain('ALT BRANCH REWRITE')
    expect(mainS3After.content).toContain('Original main prose for Chapter 5 Scene 3')
    expect(mainCh6After.content).toContain('Original main prose for Chapter 6 Scene 1')

    const mainKaelS1After = await db.entityStates
      .where('projectId')
      .equals(projectId)
      .filter((e: any) => e.branchId === mainBranchId && e.sceneId === String(chapter5SceneIds[0]))
      .first()
    const mainKaelS2After = await db.entityStates
      .where('projectId')
      .equals(projectId)
      .filter((e: any) => e.branchId === mainBranchId && e.sceneId === String(chapter5SceneIds[1]))
      .first()
    const mainKaelS3After = await db.entityStates
      .where('projectId')
      .equals(projectId)
      .filter((e: any) => e.branchId === mainBranchId && e.sceneId === String(chapter5SceneIds[2]))
      .first()

    expect(mainKaelS1After.location).toBe('Obsidian Tower')
    expect(mainKaelS1After.status).toBe('betrayed')
    expect(mainKaelS2After.location).toBe('Obsidian Tower')
    expect(mainKaelS3After.location).toBe('Silver Harbor')
    expect(mainKaelS3After.status).toBe('loyal')

    // Verify snapshots were created with full knowledgeSnapshot
    const snapshots = await db.snapshots.where('projectId').equals(projectId).toArray()
    expect(snapshots).toHaveLength(2)
    expect(snapshots.every((sn: any) => String(sn.label).startsWith('Before What If:'))).toBe(true)
    expect(snapshots.every((sn: any) => sn.knowledgeSnapshot?.entityStates?.length === 1)).toBe(
      true
    )

    // 3. Undo / rollback the selective merge atomically
    const restoredCount = await whatIf.rollbackMerge(projectId, branch.id)
    expect(restoredCount).toBe(2)

    // 4. Verify original prose AND character/knowledge state are 100% intact!
    const restoredMainScenes = await db.subsections
      .where('projectId')
      .equals(projectId)
      .filter((s: any) => s.branchId === mainBranchId)
      .toArray()
    const restoredMainDigests = await db.sceneDigests
      .where('projectId')
      .equals(projectId)
      .filter((d: any) => d.branchId === mainBranchId)
      .toArray()
    const restoredMainEntityStates = await db.entityStates
      .where('projectId')
      .equals(projectId)
      .filter((e: any) => e.branchId === mainBranchId)
      .toArray()
    const restoredChapterDigests = await db.chapterDigests
      .where('projectId')
      .equals(projectId)
      .filter((c: any) => c.branchId === mainBranchId)
      .toArray()

    expect(restoredMainScenes.map((s: any) => [s.id, s.content]).sort()).toEqual(
      baselineMainScenes.map((s: any) => [s.id, s.content]).sort()
    )
    expect(restoredMainDigests.map((d: any) => [d.subsectionId, d.summary]).sort()).toEqual(
      baselineMainDigests.map((d: any) => [d.subsectionId, d.summary]).sort()
    )
    expect(
      restoredMainEntityStates.map((e: any) => [e.sceneId, e.entityId, e.location, e.status]).sort()
    ).toEqual(
      baselineMainEntityStates.map((e: any) => [e.sceneId, e.entityId, e.location, e.status]).sort()
    )
    expect(restoredChapterDigests.map((c: any) => [c.chapterNumber, c.summary]).sort()).toEqual(
      baselineChapterDigests.map((c: any) => [c.chapterNumber, c.summary]).sort()
    )

    const kael = await db.characters.get(kaelId)
    expect(kael?.name).toBe('Kael')

    // 5. Also verify individual snapshot restore (`snapshotStore.restoreSnapshot`) restores BOTH prose and knowledge!
    await db.subsections.update(chapter5SceneIds[0], { content: '<p>Tampered prose</p>' })
    const s1Entity = await db.entityStates
      .where('projectId')
      .equals(projectId)
      .filter((e: any) => e.branchId === mainBranchId && e.sceneId === String(chapter5SceneIds[0]))
      .first()
    await db.entityStates.update(s1Entity.id, { location: 'Wrong Place', status: 'corrupted' })

    const snapshotStore = useSnapshotStore()
    const snapForS1 = snapshots.find((sn: any) => sn.chapterId === chapter5SceneIds[0])!
    await snapshotStore.restoreSnapshot(snapForS1.id, projectId)

    const s1RestoredBySnap = await db.subsections.get(chapter5SceneIds[0])
    expect(s1RestoredBySnap.content).toContain('Original main prose for Chapter 5 Scene 1')
    const s1EntityRestored = await db.entityStates
      .where('projectId')
      .equals(projectId)
      .filter((e: any) => e.branchId === mainBranchId && e.sceneId === String(chapter5SceneIds[0]))
      .first()
    expect(s1EntityRestored.location).toBe('Silver Harbor')
    expect(s1EntityRestored.status).toBe('loyal')
  })

  it('aborts the entire single Dexie transaction if knowledge copy fails mid-fork (zero orphan branch or half-copied prose)', async () => {
    const { projectId, mainBranchId } = await seedFiveChapterNovel()
    const beforeBranches = await db.branches.where('projectId').equals(projectId).count()
    const beforeSections = await db.sections.where('projectId').equals(projectId).count()
    const beforeSubsections = await db.subsections.where('projectId').equals(projectId).count()
    const beforeDigests = await db.sceneDigests.where('projectId').equals(projectId).count()

    const spy = vi
      .spyOn(db.entityStates, 'bulkAdd')
      .mockRejectedValueOnce(new Error('Simulated knowledge copy failure'))

    await expect(
      forkBranchAtomic(projectId, 'Atomic Failure Branch', mainBranchId)
    ).rejects.toThrow('Simulated knowledge copy failure')
    spy.mockRestore()

    expect(await db.branches.where('projectId').equals(projectId).count()).toBe(beforeBranches)
    expect(await db.sections.where('projectId').equals(projectId).count()).toBe(beforeSections)
    expect(await db.subsections.where('projectId').equals(projectId).count()).toBe(
      beforeSubsections
    )
    expect(await db.sceneDigests.where('projectId').equals(projectId).count()).toBe(beforeDigests)
  })

  it('rolls back local Dexie branch fork when durable Runtime commit fails mid-upload (zero split-brain state)', async () => {
    const env = createFakeNimiEnvironment({ accountId: 'acct-atomic-branch' })
    attachToNimiShell(env.shell)
    await env.connectAccount()

    const { projectId, mainBranchId } = await seedFiveChapterNovel()
    const baselineCountBranches = await db.branches.where('projectId').equals(projectId).count()
    const baselineCountSubsections = await db.subsections
      .where('projectId')
      .equals(projectId)
      .count()

    env.runtime.failNextAssetWrite(new Error('Runtime disk I/O error during branch upload'))

    await expect(
      forkBranchAtomic(projectId, 'Runtime Failing Branch', mainBranchId)
    ).rejects.toThrow('Runtime disk I/O error')

    expect(await db.branches.where('projectId').equals(projectId).count()).toBe(
      baselineCountBranches
    )
    expect(await db.subsections.where('projectId').equals(projectId).count()).toBe(
      baselineCountSubsections
    )
    expect(env.runtime.manifestPaths()).toHaveLength(0)

    const newBranchId = await db.branches.add({
      projectId,
      name: 'Healthy Branch',
      isMain: false,
      createdAt: new Date().toISOString()
    })
    await copyManuscriptToBranch(projectId, mainBranchId, newBranchId)
    const copiedScenes = await db.subsections
      .where('projectId')
      .equals(projectId)
      .filter((s: any) => s.branchId === newBranchId)
      .count()
    const copiedStates = await db.entityStates
      .where('projectId')
      .equals(projectId)
      .filter((e: any) => e.branchId === newBranchId)
      .count()
    expect(copiedScenes).toBe(baselineCountSubsections)
    expect(copiedStates).toBe(baselineCountSubsections)
  })
})
