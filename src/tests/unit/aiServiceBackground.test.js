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

import { isForegroundBusy, resetForegroundWork, resetSemaphores } from '@/services/providerGate'

let aiService

beforeEach(async () => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  resetForegroundWork()
  resetSemaphores()
  mockExecuteTextTurn.mockResolvedValue({
    text: 'ok',
    slotId: 'writing',
    finishReason: 'stop',
    usage: null,
    traceId: 'trace-bg'
  })
  aiService = await import('@/services/aiService')
})

describe('background calls', () => {
  it('a foreground call leaves the foreground marker behind it on the Nimi gate', async () => {
    await aiService.aiGenerate('p', 's', { feature: 'content' })
    expect(isForegroundBusy('nimi')).toBe(true)
  })

  it('a background call takes the slot but leaves no foreground marker', async () => {
    await aiService.aiGenerate('p', 's', { feature: 'content', background: true })
    expect(mockExecuteTextTurn).toHaveBeenCalledTimes(1)
    expect(isForegroundBusy('nimi')).toBe(false)
  })
})
