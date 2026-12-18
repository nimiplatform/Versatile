import { describe, it, expect, vi, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

const mockExecuteTextTurn = vi.hoisted(() => vi.fn())
const mockAppendGenerationCall = vi.hoisted(() => vi.fn(() => Promise.resolve(1)))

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

vi.mock('@/services/db-generation-ledger', () => ({
  appendGenerationCall: mockAppendGenerationCall
}))

let aiService

beforeEach(async () => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  aiService = await import('@/services/aiService')
})

describe('aiService — no silent auto-provider-switching fallback chains (Nimi contract)', () => {
  it('aiGenerate fails explicitly on slot failure without calling a second provider or retrying', async () => {
    mockExecuteTextTurn.mockRejectedValueOnce(new Error('Slot model unavailable'))

    await expect(aiService.aiGenerate('prompt', 'system')).rejects.toThrow('Slot model unavailable')
    expect(mockExecuteTextTurn).toHaveBeenCalledTimes(1)
  })

  it('aiStream fails explicitly without silently switching providers after or before chunks', async () => {
    mockExecuteTextTurn.mockImplementationOnce(async (_p, _s, opts) => {
      opts.onChunk?.('partial', 'partial text')
      throw new Error('Stream failed after emission')
    })

    const onChunk = vi.fn()
    await expect(aiService.aiStream('prompt', 'system', onChunk)).rejects.toThrow(
      'Stream failed after emission'
    )
    expect(onChunk).toHaveBeenCalledWith('partial', 'partial text')
    expect(mockExecuteTextTurn).toHaveBeenCalledTimes(1)
  })

  it('records the bound Nimi provider and slot in the generation ledger on success', async () => {
    mockExecuteTextTurn.mockImplementationOnce(async (_p, _s, opts) => {
      opts.onChunk?.('delta', 'complete text')
      return {
        text: 'complete text',
        slotId: 'writing',
        finishReason: 'stop',
        usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 },
        traceId: 'trace-ledger'
      }
    })

    const onChunk = vi.fn()
    await aiService.aiStream('prompt', 'system', onChunk, {
      ledger: { projectId: 'p1', runId: 'r1', step: 'draft' }
    })

    const calls = mockAppendGenerationCall.mock.calls.map((c) => c[0])
    const success = calls.find((c) => c.status === 'succeeded')
    expect(success).toBeTruthy()
    expect(success.provider).toBe('nimi:writing')
    expect(success.model).toBe('writing')
    expect(success.runId).toBe('r1')
  })
})
