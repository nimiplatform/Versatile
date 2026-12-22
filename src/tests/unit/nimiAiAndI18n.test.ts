import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount } from '@vue/test-utils'
import {
  isNimiSlotReady,
  resolveNimiSlotForTask,
  nimiExecuteTextTurn,
  buildNimiStructuredFormat,
  nimiExecuteEmbeddings,
  nimiExecuteChoiceProbabilities
} from '@/services/nimi/aiBridge'
import { isNimiEmbeddingConfigured } from '@/services/embeddingService'
import { checkEmbeddingModelAvailable } from '@/services/ollamaService'
import { attachToNimiShell, __resetNimiSessionForTest } from '@/services/nimi/nimiSession'
import {
  t,
  setChapterLocale,
  getChapterLocale,
  refreshChapterLocale
} from '@/composables/useChapterI18n'
import ChapterGateReport from '@/components/story/ChapterGateReport.vue'
import { createFakeNimiEnvironment } from '../integration/nimiTestHarness'

describe('Nimi AI Bridge — slot postures, streamTurn lifecycle, cancellation, optional embeddings & conditional text-decide', () => {
  beforeEach(() => {
    __resetNimiSessionForTest()
  })

  afterEach(() => {
    __resetNimiSessionForTest()
  })

  it('classifies exact @nimiplatform/app-shell@0.27 NimiShellSlotState readiness accurately', () => {
    expect(isNimiSlotReady(null)).toBe(false)
    expect(
      isNimiSlotReady({
        slotId: 'writing',
        source: 'unset',
        posture: 'not-configured',
        ready: false
      } as any)
    ).toBe(false)
    expect(
      isNimiSlotReady({
        slotId: 'writing',
        source: 'local',
        posture: 'local-unavailable',
        ready: false
      } as any)
    ).toBe(false)
    expect(
      isNimiSlotReady({
        slotId: 'writing',
        source: 'cloud',
        posture: 'cloud-unavailable',
        ready: false
      } as any)
    ).toBe(false)
    expect(
      isNimiSlotReady({
        slotId: 'writing',
        source: 'local-service',
        posture: 'external-unavailable',
        ready: false
      } as any)
    ).toBe(false)
    // Retained transient disconnect keeps configured posture but sets ready: false -> MUST NOT be ready!
    expect(
      isNimiSlotReady({
        slotId: 'writing',
        source: 'local',
        posture: 'local-configured',
        ready: false
      } as any)
    ).toBe(false)

    // Ready postures with ready: true
    expect(
      isNimiSlotReady({
        slotId: 'writing',
        source: 'local',
        posture: 'local-configured',
        ready: true
      } as any)
    ).toBe(true)
    expect(
      isNimiSlotReady({
        slotId: 'writing',
        source: 'cloud',
        posture: 'cloud-configured',
        ready: true
      } as any)
    ).toBe(true)
    expect(
      isNimiSlotReady({
        slotId: 'writing',
        source: 'local-service',
        posture: 'external-configured',
        ready: true
      } as any)
    ).toBe(true)
  })

  it('isNimiEmbeddingConfigured and checkEmbeddingModelAvailable reject not-configured and *-unavailable postures', async () => {
    const env = createFakeNimiEnvironment()
    attachToNimiShell(env.shell)
    // Disconnected -> false
    expect(isNimiEmbeddingConfigured()).toBe(false)
    expect(await checkEmbeddingModelAvailable()).toBe(false)

    await env.connectAccount()
    // Default `embedding` slot is `not-configured` -> false
    expect(isNimiEmbeddingConfigured()).toBe(false)
    expect(await checkEmbeddingModelAvailable()).toBe(false)

    // `local-unavailable` / `cloud-unavailable` -> MUST return false!
    for (const badPosture of [
      'local-unavailable',
      'cloud-unavailable',
      'external-unavailable',
      'unavailable'
    ]) {
      env.shell.setSlotState('embedding', {
        slotId: 'embedding',
        source: 'local',
        posture: badPosture,
        ready: false
      } as any)
      expect(isNimiEmbeddingConfigured()).toBe(false)
      expect(await checkEmbeddingModelAvailable()).toBe(false)
    }

    // Ready postures -> true
    for (const okPosture of ['local-configured', 'cloud-configured', 'external-configured']) {
      env.shell.setSlotState('embedding', {
        slotId: 'embedding',
        source: 'local',
        posture: okPosture,
        ready: true,
        modelName: 'bge-m3'
      } as any)
      expect(isNimiEmbeddingConfigured()).toBe(true)
      expect(await checkEmbeddingModelAvailable()).toBe(true)
    }
  })

  it('maps tasks deterministically to writing/planning/review slots and streams with explicit completion + structured format', async () => {
    expect(resolveNimiSlotForTask('story_generation')).toBe('writing')
    expect(resolveNimiSlotForTask('worldbuilding')).toBe('planning')
    expect(resolveNimiSlotForTask('polish')).toBe('review')
    expect(resolveNimiSlotForTask('story_generation', 'critic')).toBe('review')
    expect(resolveNimiSlotForTask('story_generation', 'director')).toBe('planning')

    const env = createFakeNimiEnvironment()
    attachToNimiShell(env.shell)
    await env.connectAccount()

    env.runtime.streamTurnMock.mockImplementationOnce(async () => ({
      cancel: vi.fn(async () => {}),
      async *[Symbol.asyncIterator]() {
        yield { type: 'delta', text: '{"ok":', traceId: 'tr-1' }
        yield { type: 'delta', text: 'true}', traceId: 'tr-1' }
        yield {
          type: 'completed',
          finishReason: 'stop',
          usage: { promptTokens: 12, completionTokens: 4, totalTokens: 16 },
          traceId: 'tr-1'
        }
      }
    }))

    const chunks: string[] = []
    const res = await nimiExecuteTextTurn('Plan chapter 5', 'Return JSON', {
      feature: 'worldbuilding',
      responseFormat: buildNimiStructuredFormat({ type: 'object' }, 'chapter_plan'),
      onChunk: (d) => chunks.push(d)
    })

    expect(res.slotId).toBe('planning')
    expect(res.text).toBe('{"ok":true}')
    expect(chunks).toEqual(['{"ok":', 'true}'])
    expect(res.usage).toEqual({ promptTokens: 12, completionTokens: 4, totalTokens: 16 })
    expect(env.runtime.streamTurnMock).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: { slotId: 'planning' },
        responseFormat: {
          type: 'json-schema',
          name: 'chapter_plan',
          schema: { type: 'object' }
        }
      })
    )
  })

  it('cancels stream on AbortSignal and fails explicitly on truncated/failed/content-filter streams with zero retry', async () => {
    const env = createFakeNimiEnvironment()
    attachToNimiShell(env.shell)
    await env.connectAccount()

    // 1. Cancellation calls stream.cancel()
    const cancelSpy = vi.fn(async () => {})
    const controller = new AbortController()
    env.runtime.streamTurnMock.mockImplementationOnce(async () => ({
      cancel: cancelSpy,
      async *[Symbol.asyncIterator]() {
        yield { type: 'delta', text: 'Half sentence', traceId: 'tr-abort' }
        controller.abort()
        yield { type: 'delta', text: ' should not commit', traceId: 'tr-abort' }
      }
    }))

    await expect(
      nimiExecuteTextTurn('Write scene', '', { signal: controller.signal })
    ).rejects.toThrow()
    expect(cancelSpy).toHaveBeenCalledTimes(1)

    // 2. Truncated stream without `completed` terminal event MUST fail (never pseudo-succeed!)
    env.runtime.streamTurnMock.mockReset()
    env.runtime.streamTurnMock.mockImplementationOnce(async () => ({
      cancel: vi.fn(async () => {}),
      async *[Symbol.asyncIterator]() {
        yield { type: 'delta', text: 'Truncated output', traceId: 'tr-drop' }
      }
    }))
    await expect(nimiExecuteTextTurn('Write scene', '')).rejects.toThrow(
      /without a terminal completion event/i
    )
    expect(env.runtime.streamTurnMock).toHaveBeenCalledTimes(1)

    // 3. Explicit `failed` terminal event propagates with zero retry
    env.runtime.streamTurnMock.mockReset()
    env.runtime.streamTurnMock.mockImplementationOnce(async () => ({
      cancel: vi.fn(async () => {}),
      async *[Symbol.asyncIterator]() {
        yield { type: 'failed', reasonCode: 'MODEL_OVERLOADED', actionHint: 'Try later' }
      }
    }))
    await expect(nimiExecuteTextTurn('Write scene', '')).rejects.toThrow(/MODEL_OVERLOADED/)
    expect(env.runtime.streamTurnMock).toHaveBeenCalledTimes(1)

    // 4. `content-filter` refusal fails explicitly
    env.runtime.streamTurnMock.mockReset()
    env.runtime.streamTurnMock.mockImplementationOnce(async () => ({
      cancel: vi.fn(async () => {}),
      async *[Symbol.asyncIterator]() {
        yield { type: 'completed', finishReason: 'content-filter', traceId: 'tr-cf' }
      }
    }))
    await expect(nimiExecuteTextTurn('Write scene', '')).rejects.toThrow(
      /content safety filtering/i
    )
    expect(env.runtime.streamTurnMock).toHaveBeenCalledTimes(1)
  })

  it('routes optional embeddings to text-embed and degrades conditional text-decide cleanly to null when unset/unavailable/unsupported', async () => {
    const env = createFakeNimiEnvironment()
    attachToNimiShell(env.shell)
    await env.connectAccount()

    // 1. Optional `embedding` slot when unset or unavailable MUST degrade silently by default
    //    (even when caller omits `{ silent: true }`) without popping open Nimi Center mid-writing!
    env.requireRuntimeSpy.mockClear()
    const defaultUnsetEmbed = await nimiExecuteEmbeddings(['scene context retrieval'])
    expect(defaultUnsetEmbed.vectors).toEqual([null])
    expect(defaultUnsetEmbed.spaceId).toBeNull()
    expect(env.requireRuntimeSpy).not.toHaveBeenCalled()
    expect(env.openCenterSpy).not.toHaveBeenCalled()

    env.shell.setSlotState('embedding', {
      slotId: 'embedding',
      source: 'local',
      posture: 'local-unavailable',
      ready: false
    } as any)
    const unavailableEmbed = await nimiExecuteEmbeddings(['post-gen indexing'])
    expect(unavailableEmbed.vectors).toEqual([null])
    expect(env.requireRuntimeSpy).not.toHaveBeenCalled()

    // Explicit interactive opt-in (`silent: false`) still triggers requireRuntime if requested
    await expect(nimiExecuteEmbeddings(['explicit user embed'], { silent: false })).rejects.toThrow(
      /Nimi Runtime connection required/i
    )
    expect(env.requireRuntimeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ slotId: 'embedding', silent: false })
    )

    // 2. Configured `embedding` slot routes cleanly to `scenario.execute({ type: 'text-embed' })`
    env.shell.setSlotState('embedding', {
      slotId: 'embedding',
      source: 'local',
      posture: 'local-configured',
      ready: true,
      modelName: 'bge-m3'
    } as any)
    env.runtime.scenarioExecuteMock.mockResolvedValueOnce({
      output: { type: 'text-embed', vectors: [[0.5, 0.25]], spaceId: 'bge-m3-space', usage: null }
    })
    const embedRes = await nimiExecuteEmbeddings(['chapter 5 summary'], {
      purpose: 'retrieval-document'
    })
    expect(embedRes.spaceId).toBe('bge-m3-space')
    expect(embedRes.vectors[0]).toBeInstanceOf(Float32Array)
    expect(env.runtime.scenarioExecuteMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'text-embed', inputs: ['chapter 5 summary'] }),
      expect.objectContaining({ selection: { slotId: 'embedding' } })
    )

    // 3. Optional `decision` slot (`text-decide`): unset -> null without popping Nimi Center
    expect(
      await nimiExecuteChoiceProbabilities('Who spoke?', 'Pick one', ['Kael', 'Lyra'])
    ).toBeNull()
    expect(env.openCenterSpy).not.toHaveBeenCalled()

    // 4. `decision` slot in `local-unavailable` posture -> MUST NOT call scenario.execute, returns null!
    env.shell.setSlotState('decision', {
      slotId: 'decision',
      source: 'local',
      posture: 'local-unavailable',
      ready: false,
      modelName: 'judge-7b'
    } as any)
    env.runtime.scenarioExecuteMock.mockReset()
    expect(
      await nimiExecuteChoiceProbabilities('Who spoke?', 'Pick one', ['Kael', 'Lyra'])
    ).toBeNull()
    expect(env.runtime.scenarioExecuteMock).not.toHaveBeenCalled()

    // 5. `decision` slot ready (`local-configured`) -> returns real probabilities; runtime unsupported -> degrades cleanly to null
    env.shell.setSlotState('decision', {
      slotId: 'decision',
      source: 'local',
      posture: 'local-configured',
      ready: true,
      modelName: 'judge-7b'
    } as any)
    env.runtime.scenarioExecuteMock.mockResolvedValueOnce({
      output: {
        type: 'text-decide',
        answers: [
          {
            questionId: 'choice',
            kind: 'choice',
            probabilities: [
              { candidateId: 'Kael', probability: 0.82 },
              { candidateId: 'Lyra', probability: 0.18 }
            ]
          }
        ]
      }
    })
    const probs = await nimiExecuteChoiceProbabilities('Who spoke?', 'Pick one', ['Kael', 'Lyra'])
    expect(probs).toEqual({ Kael: 0.82, Lyra: 0.18 })

    env.runtime.scenarioExecuteMock.mockRejectedValueOnce(new Error('SCENARIO_UNSUPPORTED'))
    expect(
      await nimiExecuteChoiceProbabilities('Who spoke?', 'Pick one', ['Kael', 'Lyra'])
    ).toBeNull()
  })
})

describe('Chinese chapter localization (useChapterI18n & ChapterGateReport)', () => {
  afterEach(() => {
    setChapterLocale('en')
    document.documentElement.lang = 'en'
  })

  it('renders coherent Simplified Chinese chapter strings when locale is zh, and preserves English under en', () => {
    setChapterLocale('zh')
    expect(getChapterLocale()).toBe('zh')
    expect(t('chapter.generate')).toBe('生成章节')
    expect(t('chapter.gatePassed')).toBe('章节质量验收已通过')
    expect(t('chapter.gateBlocked')).toBe('章节质量验收发现阻塞项')
    expect(t('chapter.unfinished', { written: 2, total: 5 })).toBe(
      '未完成章节 —— 已写入 2 / 5 场。'
    )
    expect(t('chapter.perScene', { scenes: 4, words: '600' })).toBe('共 4 场 · 每场约 600 字')
    expect(t('chapter.consistencyHint')).toContain('人物与场景设定一致性')

    const wrapper = mount(ChapterGateReport, {
      props: {
        report: {
          passed: true,
          metrics: { sceneCount: 3, uniqueWords: 1240, wordRatio: 0.96 },
          findings: []
        }
      }
    })
    const rendered = wrapper.text()
    expect(rendered).toContain('章节质量验收已通过')
    expect(rendered).toContain('共 3 场')
    expect(rendered).toContain('达目标字数 96%')
    // Zero untranslated English metric leaks in ZH mode!
    expect(rendered).not.toContain('unique words')
    expect(rendered).not.toContain('of target')
    expect(rendered).not.toContain('scenes')

    // Host `<html lang="zh-CN">` auto-detection works via refreshChapterLocale()
    setChapterLocale('en')
    expect(t('chapter.generate')).toBe('Generate chapter')
    document.documentElement.lang = 'zh-CN'
    expect(refreshChapterLocale()).toBe('zh')
    expect(t('chapter.generate')).toBe('生成章节')
  })
})
