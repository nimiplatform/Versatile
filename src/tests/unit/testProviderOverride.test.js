import { describe, it, expect, vi, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

vi.mock('@/services/aiService', () => ({
  aiTestConnection: vi.fn(async () => true)
}))

const { aiTestConnection } = await import('@/services/aiService')
const { useSettingsStore } = await import('@/stores/settingsStore')

beforeEach(() => {
  localStorage.clear()
  setActivePinia(createPinia())
  vi.clearAllMocks()
})

describe('testProviderConnection — Nimi Runtime managed credentials', () => {
  it('verifies connection through Nimi Runtime without requiring client-side API keys', async () => {
    const store = useSettingsStore()
    const result = await store.testProviderConnection()

    expect(aiTestConnection).toHaveBeenCalledTimes(1)
    expect(result.success).toBe(true)
  })

  it('reports cleanly when Nimi Runtime is not connected', async () => {
    aiTestConnection.mockResolvedValueOnce(false)
    const store = useSettingsStore()
    const result = await store.testProviderConnection()

    expect(result.success).toBe(false)
  })

  it('never reads or passes direct provider API keys from localStorage', async () => {
    localStorage.setItem('versatile_api_key_openai', 'enc:sk-ignored')
    const store = useSettingsStore()
    await store.testProviderConnection('openai', 'sk-ignored')

    expect(aiTestConnection).toHaveBeenCalledWith()
  })
})
