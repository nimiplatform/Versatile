import { describe, it, expect, vi, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

let aiService, settingsStore, routing

beforeEach(async () => {
  setActivePinia(createPinia())
  vi.resetModules()
  localStorage.clear()
  aiService = await import('@/services/aiService')
  routing = await import('@/config/modelRouting')
  const { useSettingsStore } = await import('@/stores/settingsStore')
  settingsStore = useSettingsStore()
})

describe('deterministic Nimi ai_slots routing', () => {
  it('routes prose and story generation to the declared writing slot', () => {
    const cfg = aiService.resolveOptimalConfig('story_generation', {})
    expect(cfg.provider).toBe('nimi')
    expect(cfg.model).toBe('writing')
  })

  it('routes utility and director roles to the declared planning slot', () => {
    const utilCfg = aiService.resolveOptimalConfig('story_generation', { role: 'utility' })
    expect(utilCfg.provider).toBe('nimi')
    expect(utilCfg.model).toBe('planning')

    const dirCfg = aiService.resolveOptimalConfig('story_generation', { role: 'director' })
    expect(dirCfg.provider).toBe('nimi')
    expect(dirCfg.model).toBe('planning')
  })

  it('routes critic, editor, and polish tasks to the declared review slot', () => {
    const criticCfg = aiService.resolveOptimalConfig('story_generation', { role: 'critic' })
    expect(criticCfg.provider).toBe('nimi')
    expect(criticCfg.model).toBe('review')

    const polishCfg = aiService.resolveFeatureConfig('polish')
    expect(polishCfg.provider).toBe('nimi')
    expect(polishCfg.model).toBe('review')
  })

  it('ignores legacy direct provider keys in localStorage and stays on Nimi Runtime', () => {
    localStorage.setItem('versatile_api_key_anthropic', 'encrypted-blob')
    localStorage.setItem('versatile_api_key_openai', 'encrypted-blob')
    const cfg = aiService.resolveOptimalConfig('story_generation', { complexity: 'critical' })
    expect(cfg.provider).toBe('nimi')
    expect(cfg.model).toBe('writing')
  })
})

describe('feature model override precedence (pure routing table)', () => {
  it('honours an explicit per-feature choice over the routing matrix', () => {
    settingsStore.featureModels = {
      story_generation: { provider: 'ollama', model: 'dolphin-mistral:7b' }
    }
    const resolved = routing.resolveOptimalModel('story_generation', { complexity: 'critical' })
    expect(resolved.provider).toBe('ollama')
    expect(resolved.model).toBe('dolphin-mistral:7b')
  })

  it('still falls back to the matrix when no override is set', () => {
    settingsStore.featureModels = {}
    const resolved = routing.resolveOptimalModel('story_generation', { complexity: 'critical' })
    expect(resolved.matrixMatch).toBe(true)
  })

  it("treats the 'default' sentinel as no override", () => {
    settingsStore.featureModels = { story_generation: { provider: 'default' } }
    const resolved = routing.resolveOptimalModel('story_generation', { complexity: 'critical' })
    expect(resolved.matrixMatch).toBe(true)
  })
})

describe('local model context windows', () => {
  it('knows the real window for local models instead of assuming a flat default', async () => {
    const { getContextWindow } = await import('@/services/ai/modelBudget')
    expect(getContextWindow('qwen3:8b')).toBe(40960)
    expect(getContextWindow('phi4-mini:3.8b')).toBe(131072)
  })

  it('can learn an unknown local model at runtime', async () => {
    const { getContextWindow } = await import('@/services/ai/modelBudget')
    expect(getContextWindow('some-custom:latest')).toBeNull()
    routing.registerLocalModelMeta('some-custom:latest', { contextWindow: 65536 })
    expect(getContextWindow('some-custom:latest')).toBe(65536)
  })
})
