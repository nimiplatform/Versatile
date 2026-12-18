import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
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

let aiService

beforeEach(async () => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  aiService = await import('@/services/aiService')
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('aiService — Nimi fail-closed single-attempt fault handling', () => {
  it('propagates transient network/rate-limit/5xx errors immediately without hidden paid retries', async () => {
    const errors = [
      'ECONNRESET',
      'rate limit exceeded',
      '429 Too Many Requests',
      '500 Internal Server Error',
      'timeout',
      '503 Service Unavailable',
      '502 Bad Gateway',
      '400 Bad Request',
      '401 Unauthorized'
    ]
    for (const msg of errors) {
      mockExecuteTextTurn.mockReset()
      mockExecuteTextTurn.mockRejectedValueOnce(new Error(msg))
      await expect(aiService.aiGenerate('prompt', 'system')).rejects.toThrow(msg)
      expect(mockExecuteTextTurn).toHaveBeenCalledTimes(1)
    }
  })

  it('handles empty response from Nimi Runtime gracefully', async () => {
    mockExecuteTextTurn.mockResolvedValueOnce({
      text: '',
      slotId: 'writing',
      finishReason: 'stop',
      usage: null,
      traceId: 't-empty'
    })

    const result = await aiService.aiGenerate('prompt', 'system')
    expect(result).toBe('')
  })

  it('handles null usage from Nimi Runtime gracefully', async () => {
    mockExecuteTextTurn.mockResolvedValueOnce({
      text: 'response',
      slotId: 'writing',
      finishReason: 'stop',
      usage: null,
      traceId: 't-null-usage'
    })

    const result = await aiService.aiGenerate('prompt', 'system')
    expect(result).toBe('response')
  })

  it('propagates stream failure explicitly without retrying or switching providers', async () => {
    mockExecuteTextTurn.mockRejectedValueOnce(new Error('Stream dropped'))

    const onChunk = vi.fn()
    await expect(aiService.aiStream('prompt', 'system', onChunk)).rejects.toThrow('Stream dropped')
    expect(mockExecuteTextTurn).toHaveBeenCalledTimes(1)
  })
})

describe('isRetryable — fault injection', () => {
  it('classifies timeout errors as retryable', () => {
    expect(aiService.isRetryable(new Error('timeout'))).toBe(true)
    expect(aiService.isRetryable(new Error('ETIMEDOUT'))).toBe(true)
    expect(aiService.isRetryable(new Error('Request timed out'))).toBe(true)
  })

  it('classifies rate limit errors as retryable', () => {
    expect(aiService.isRetryable(new Error('rate limit exceeded'))).toBe(true)
    expect(aiService.isRetryable(new Error('429 Too Many Requests'))).toBe(true)
    expect(aiService.isRetryable(new Error('Too many requests'))).toBe(true)
  })

  it('classifies 5xx errors as retryable', () => {
    expect(aiService.isRetryable(new Error('500 Internal Server Error'))).toBe(true)
    expect(aiService.isRetryable(new Error('502 Bad Gateway'))).toBe(true)
    expect(aiService.isRetryable(new Error('503 Service Unavailable'))).toBe(true)
  })

  it('classifies network errors as retryable', () => {
    expect(aiService.isRetryable(new Error('ECONNREFUSED'))).toBe(true)
    expect(aiService.isRetryable(new Error('ECONNRESET'))).toBe(true)
    expect(aiService.isRetryable(new Error('socket hang up'))).toBe(true)
    expect(aiService.isRetryable(new Error('network error'))).toBe(true)
  })

  it('classifies 4xx client errors as non-retryable', () => {
    expect(aiService.isRetryable(new Error('400 Bad Request'))).toBe(false)
    expect(aiService.isRetryable(new Error('401 Unauthorized'))).toBe(false)
    expect(aiService.isRetryable(new Error('403 Forbidden'))).toBe(false)
    expect(aiService.isRetryable(new Error('404 Not Found'))).toBe(false)
  })

  it('classifies non-error cases as non-retryable', () => {
    expect(aiService.isRetryable(new Error('something else'))).toBe(false)
    expect(aiService.isRetryable(null)).toBe(false)
  })
})
