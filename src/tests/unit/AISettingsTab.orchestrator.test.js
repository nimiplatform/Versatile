import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('@/services/nimi/nimiSession', () => ({
  openNimiCenter: vi.fn(() => true),
  nimiSessionState: {
    mode: 'guest',
    connected: false,
    slotStates: {}
  }
}))

const { default: AISettingsTab } = await import('@/components/layout/AISettingsTab.vue')
const { useSettingsStore } = await import('@/stores/settingsStore')

const flush = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => {
  localStorage.clear()
  setActivePinia(createPinia())
})

describe('AISettingsTab — Nimi slots and orchestrator', () => {
  it('switches the orchestrator and the editor mode through the store', async () => {
    const wrapper = mount(AISettingsTab)
    await flush()
    const store = useSettingsStore()
    expect(store.orchestrator).toBe('legacy')

    const orchestrator = wrapper.find('#orchestrator')
    await orchestrator.setValue('langgraph')
    expect(store.orchestrator).toBe('langgraph')

    const mode = wrapper.find('#orchestrator-mode')
    expect(mode.attributes('disabled')).toBeUndefined()
    await mode.setValue('agentic')
    expect(store.orchestratorMode).toBe('agentic')
    expect(JSON.parse(localStorage.getItem('versatile_settings'))).toMatchObject({
      orchestrator: 'langgraph',
      orchestratorMode: 'agentic'
    })
  })

  it('renders declared Nimi model-pill slots without direct API key inputs', async () => {
    const wrapper = mount(AISettingsTab)
    await flush()

    const pills = wrapper.findAll('nimi-model-pill')
    expect(pills.map((p) => p.attributes('slot-id'))).toEqual([
      'writing',
      'planning',
      'review',
      'embedding',
      'decision'
    ])
    // Never exposes BYOK API key or Ollama endpoint inputs in Nimi delivery
    expect(wrapper.find('input[type="password"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Ollama Endpoint')
  })

  it('opens Nimi Center models section when requested', async () => {
    const { openNimiCenter } = await import('@/services/nimi/nimiSession')
    const wrapper = mount(AISettingsTab)
    await flush()
    const btn = wrapper.findAll('button').find((b) => b.text().includes('Open Nimi Center'))
    expect(btn).toBeTruthy()
    await btn.trigger('click')
    expect(openNimiCenter).toHaveBeenCalledWith({ section: 'models' })
  })
})
