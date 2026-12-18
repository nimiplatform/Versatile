import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { reactive } from 'vue'
import { useNotifications } from '@/composables/useNotifications'

const mockSyncAllDirtyProjectsToRuntime = vi.fn()
const mockOpenNimiCenter = vi.fn()
const mockNimiSessionState = reactive({
  mode: 'guest',
  connected: false,
  syncState: 'guest-local',
  lastSyncedAt: null,
  syncError: null,
  pendingDirtyProjectIds: [],
  activeConflicts: [],
  guestImportPrompt: { visible: false }
})

vi.mock('@/services/ollamaService', () => ({
  getAvailableModels: async () => [],
  getStoredOpenAIKey: async () => '',
  setStoredOpenAIKey: async () => {}
}))

vi.mock('@/services/nimi/nimiSession', () => ({
  nimiSessionState: mockNimiSessionState,
  syncAllDirtyProjectsToRuntime: (...args) => mockSyncAllDirtyProjectsToRuntime(...args),
  openNimiCenter: (...args) => mockOpenNimiCenter(...args),
  isNimiConnectionRequiredError: (err) =>
    Boolean(err && typeof err === 'object' && err.reasonCode === 'NIMI_CONNECTION_REQUIRED')
}))

const { default: SettingsModal } = await import('@/components/layout/SettingsModal.vue')

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  useNotifications().dismissAllToasts()
  mockNimiSessionState.mode = 'guest'
  mockNimiSessionState.connected = false
  mockNimiSessionState.syncState = 'guest-local'
  mockNimiSessionState.lastSyncedAt = null
  mockNimiSessionState.syncError = null
  mockNimiSessionState.pendingDirtyProjectIds = []
  mockNimiSessionState.activeConflicts = []
  mockNimiSessionState.guestImportPrompt = { visible: false }
})

function mountModal(props = {}) {
  return mount(SettingsModal, {
    props: { show: true, ...props },
    global: {
      stubs: {
        Teleport: true,
        AISettingsTab: true,
        ActiveLearningPanel: true,
        VoiceProfileDisplay: true,
        VoiceUploadModal: true
      }
    }
  })
}

describe('SettingsModal', () => {
  it('closes on Escape like every other modal', async () => {
    const wrapper = mountModal()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('ignores Escape once closed', async () => {
    const wrapper = mountModal()
    await wrapper.setProps({ show: false })
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(wrapper.emitted('close') || []).toHaveLength(0)
  })

  it('shows Nimi storage status and manual "同步到 Nimi PC" action inside the Nimi Storage tab', async () => {
    mockSyncAllDirtyProjectsToRuntime.mockResolvedValueOnce({ committed: 1, conflicts: [] })
    const wrapper = mountModal({ initialTab: 'sync' })

    const statusEl = wrapper.find('[data-test="nimi-storage-status"]')
    expect(statusEl.exists()).toBe(true)
    expect(statusEl.text()).toContain('本地访客草稿（未同步到 Nimi PC）')

    const syncBtn = wrapper.find('[data-test="nimi-manual-sync"]')
    expect(syncBtn.exists()).toBe(true)
    expect(syncBtn.text()).toContain('同步到 Nimi PC')

    // Switch to connected + dirty state and trigger manual sync
    mockNimiSessionState.mode = 'nimi'
    mockNimiSessionState.connected = true
    mockNimiSessionState.syncState = 'dirty'
    mockNimiSessionState.pendingDirtyProjectIds = ['1']
    await wrapper.vm.$nextTick()
    expect(statusEl.text()).toContain('已连接到 Nimi PC（有未同步本地修改）')

    await syncBtn.trigger('click')
    expect(mockSyncAllDirtyProjectsToRuntime).toHaveBeenCalledWith({
      interactive: true,
      feature: '同步书库到 Nimi PC'
    })
  })

  it('suppresses redundant error toast when manual sync requires Nimi connection', async () => {
    const blockedErr = Object.assign(new Error('Connection required'), {
      reasonCode: 'NIMI_CONNECTION_REQUIRED'
    })
    mockSyncAllDirtyProjectsToRuntime.mockRejectedValueOnce(blockedErr)
    const notifications = useNotifications()
    const wrapper = mountModal({ initialTab: 'sync' })

    await wrapper.find('[data-test="nimi-manual-sync"]').trigger('click')
    await Promise.resolve()
    expect(notifications.toasts.value).toHaveLength(0)
  })
})
