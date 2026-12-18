import { describe, it, expect, vi, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

const mockExecuteTextTurn = vi.hoisted(() => vi.fn())

vi.mock('@/services/nimi/aiBridge', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    nimiExecuteTextTurn: mockExecuteTextTurn
  }
})

vi.mock('@/services/aiProviderBudget', () => ({
  providerBudget: { check: vi.fn(() => ({ allowed: true })), record: vi.fn() },
  BudgetExceededError: class BudgetExceededError extends Error {
    constructor(provider, reason) {
      super(reason)
      this.provider = provider
    }
  }
}))

vi.mock('@/services/ai/contextBudget', () => ({
  estimateTokens: vi.fn(() => 99999),
  preloadTokenizer: vi.fn(() => Promise.resolve()),
  trimToTokens: vi.fn((t) => t),
  fitToBudget: vi.fn((b) => ({
    blocks: b,
    text: '',
    usedTokens: 0,
    budgetTokens: 0,
    dropped: [],
    degraded: [],
    fits: true
  })),
  fitSceneContext: vi.fn(() => ({
    storyContract: '',
    existingEntitiesJson: '',
    storyContextBlock: '',
    spineContext: '',
    logSummary: '',
    sceneContext: '',
    note: '',
    fits: true
  })),
  describeBudget: vi.fn(() => '')
}))

import { TokenLimitError, InputBudgetExceededError } from '@/services/ai/tokenLimitError'

let aiService

beforeEach(async () => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  const contextBudget = await import('@/services/ai/contextBudget')
  contextBudget.estimateTokens.mockReturnValue(99999)
  aiService = await import('@/services/aiService')
})

describe('isRetryable with TokenLimitError', () => {
  it('classifies TokenLimitError cleanly', () => {
    const err = new TokenLimitError('token budget exceeded', 'nimi', 'writing')
    expect(aiService.isRetryable(err)).toBe(true)
  })
})

describe('checkPromptSanityCap', () => {
  it('throws InputBudgetExceededError when prompt exceeds 2x context window', async () => {
    await expect(aiService.aiGenerate('huge-prompt', 'system')).rejects.toThrow(
      InputBudgetExceededError
    )
    expect(mockExecuteTextTurn).not.toHaveBeenCalled()
  })

  it('lets prompts within the sanity cap through to Nimi Runtime', async () => {
    const contextBudget = await import('@/services/ai/contextBudget')
    contextBudget.estimateTokens.mockReturnValue(100)

    mockExecuteTextTurn.mockResolvedValueOnce({
      text: 'ok',
      slotId: 'writing',
      finishReason: 'stop',
      usage: null,
      traceId: 't-cap'
    })

    const result = await aiService.aiGenerate('small-prompt', 'system')
    expect(result).toBe('ok')
    expect(mockExecuteTextTurn).toHaveBeenCalledTimes(1)
  })
})

describe('no silent paid auto-retry on TokenLimitError (Nimi contract)', () => {
  it('aiGenerate surfaces TokenLimitError explicitly without issuing a second paid call', async () => {
    const contextBudget = await import('@/services/ai/contextBudget')
    contextBudget.estimateTokens.mockReturnValue(100)
    mockExecuteTextTurn.mockRejectedValueOnce(
      new TokenLimitError('overflow', 'nimi', 'writing', 4096)
    )

    await expect(aiService.aiGenerate('prompt', 'system')).rejects.toThrow(TokenLimitError)
    expect(mockExecuteTextTurn).toHaveBeenCalledTimes(1)
  })

  it('aiStream surfaces TokenLimitError explicitly without issuing a second paid call', async () => {
    const contextBudget = await import('@/services/ai/contextBudget')
    contextBudget.estimateTokens.mockReturnValue(100)
    mockExecuteTextTurn.mockImplementationOnce(async (_p, _s, opts) => {
      opts.onChunk?.('partial', 'partial text')
      throw new TokenLimitError('overflow', 'nimi', 'writing', 4096)
    })

    const onChunk = vi.fn()
    await expect(aiService.aiStream('prompt', 'system', onChunk)).rejects.toThrow(TokenLimitError)
    expect(mockExecuteTextTurn).toHaveBeenCalledTimes(1)
    expect(onChunk).toHaveBeenCalledWith('partial', 'partial text')
  })

  it('aiGenerateStructured surfaces TokenLimitError explicitly without issuing a second paid call', async () => {
    const contextBudget = await import('@/services/ai/contextBudget')
    contextBudget.estimateTokens.mockReturnValue(100)
    mockExecuteTextTurn.mockRejectedValueOnce(
      new TokenLimitError('overflow', 'nimi', 'planning', 4096)
    )

    await expect(
      aiService.aiGenerateStructured('generate JSON', 'system', { schema: { type: 'object' } })
    ).rejects.toThrow(TokenLimitError)
    expect(mockExecuteTextTurn).toHaveBeenCalledTimes(1)
  })
})
