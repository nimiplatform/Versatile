import { describe, it, expect, vi, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

const mockExecuteTextTurn = vi.hoisted(() => vi.fn())
const mockIsNimiConnected = vi.hoisted(() => vi.fn(() => true))

vi.mock('@/services/nimi/aiBridge', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    nimiExecuteTextTurn: mockExecuteTextTurn
  }
})

vi.mock('@/services/nimi/nimiSession', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    isNimiConnected: mockIsNimiConnected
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
  mockIsNimiConnected.mockReturnValue(true)
  aiService = await import('@/services/aiService')
})

describe('getConfiguredModel', () => {
  it('returns the deterministic Nimi slot id for writing tasks', () => {
    expect(aiService.getConfiguredModel('content')).toBe('writing')
    expect(aiService.getConfiguredModel('story_generation')).toBe('writing')
  })

  it('returns planning/review slots for planning and polish features', () => {
    expect(aiService.getConfiguredModel('worldbuilding')).toBe('planning')
    expect(aiService.getConfiguredModel('polish')).toBe('review')
  })
})

describe('getConfiguredProvider', () => {
  it('always routes through Nimi Runtime regardless of legacy provider strings', () => {
    expect(aiService.getConfiguredProvider('content')).toBe('nimi')
    expect(aiService.getConfiguredProvider('story_generation')).toBe('nimi')
  })
})

describe('aiGenerate', () => {
  it('executes text turns through Nimi Runtime aiBridge', async () => {
    mockExecuteTextTurn.mockResolvedValueOnce({
      text: 'Hello from Nimi',
      slotId: 'writing',
      finishReason: 'stop',
      usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
      traceId: 'trace-1'
    })

    const out = await aiService.aiGenerate('prompt', 'system', { feature: 'content' })
    expect(out).toBe('Hello from Nimi')
    expect(mockExecuteTextTurn).toHaveBeenCalledTimes(1)
  })
})

describe('aiTestConnection', () => {
  it('reflects active Nimi Runtime connection state', async () => {
    mockIsNimiConnected.mockReturnValue(true)
    await expect(aiService.aiTestConnection()).resolves.toBe(true)

    mockIsNimiConnected.mockReturnValue(false)
    await expect(aiService.aiTestConnection()).resolves.toBe(false)
  })
})
