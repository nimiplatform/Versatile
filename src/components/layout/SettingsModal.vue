<script setup>
import { ref, computed, watch, onUnmounted } from 'vue'
import { useProjectStore } from '../../stores/projectStore'
import { useNotifications } from '../../composables/useNotifications'
import BaseIcon from '../shared/BaseIcon.vue'
import BaseTab from '../ui/BaseTab.vue'
import BaseButton from '../ui/BaseButton.vue'
import VoiceProfileDisplay from '../shared/VoiceProfileDisplay.vue'
import VoiceUploadModal from './VoiceUploadModal.vue'
import AISettingsTab from './AISettingsTab.vue'
import ActiveLearningPanel from '../eval/ActiveLearningPanel.vue'
import { useActiveLearning } from '../../composables/useActiveLearning'
import {
  nimiSessionState,
  syncAllDirtyProjectsToRuntime,
  openNimiCenter,
  isNimiConnectionRequiredError
} from '../../services/nimi/nimiSession'

const props = defineProps({
  show: Boolean,
  initialTab: {
    type: String,
    default: 'ai'
  }
})

const emit = defineEmits(['close', 'model-changed', 'open-auth'])

// Escape closes like every other modal (shared Modal.vue does this; this
// bespoke shell never did — Escape left the backdrop swallowing all clicks).
function onKeydown(e) {
  if (e.key === 'Escape' && props.show) emit('close')
}

watch(
  () => props.show,
  (visible) => {
    if (visible) document.addEventListener('keydown', onKeydown)
    else document.removeEventListener('keydown', onKeydown)
  },
  { immediate: true }
)
onUnmounted(() => document.removeEventListener('keydown', onKeydown))

const projectStore = useProjectStore()
const { addToast } = useNotifications()
const activeTab = ref(props.initialTab || 'ai')
const activeLearning = useActiveLearning()
const showVoiceUpload = ref(false)
const syncBusy = ref(false)

const isNimiConnected = computed(
  () => nimiSessionState.mode === 'nimi' && nimiSessionState.connected
)

const storageStatus = computed(() => {
  const s = nimiSessionState.syncState
  if (nimiSessionState.mode !== 'nimi') {
    return {
      icon: 'hard-drive',
      label: '本地访客草稿（未同步到 Nimi PC）',
      tone: 'text-text-secondary',
      spin: false
    }
  }
  if (s === 'conflict' || nimiSessionState.activeConflicts.length > 0) {
    return {
      icon: 'alert-triangle',
      label: 'Nimi 书库存在同步冲突（已保留双方修改）',
      tone: 'text-danger',
      spin: false
    }
  }
  if (s === 'disconnected' || !nimiSessionState.connected) {
    return {
      icon: 'cloud-off',
      label: '与 Nimi PC 已断开（未同步修改保留在本地）',
      tone: 'text-warning',
      spin: false
    }
  }
  if (s === 'hydrating' || s === 'saving' || syncBusy.value) {
    return {
      icon: 'refresh-cw',
      label: s === 'hydrating' ? '正在从 Nimi PC 载入书库…' : '正在同步到 Nimi PC…',
      tone: 'text-text-secondary',
      spin: true
    }
  }
  if (s === 'dirty' || nimiSessionState.pendingDirtyProjectIds.length > 0) {
    return {
      icon: 'cloud-upload',
      label: '已连接到 Nimi PC（有未同步本地修改）',
      tone: 'text-warning',
      spin: false
    }
  }
  if (s === 'error') {
    return {
      icon: 'alert-circle',
      label: '同步到 Nimi PC 失败，请重试',
      tone: 'text-danger',
      spin: false
    }
  }
  return {
    icon: 'check-circle',
    label: '已连接到 Nimi PC 托管书库',
    tone: 'text-success',
    spin: false
  }
})

function formatSyncTime(value) {
  if (!value) return 'Never'
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return String(value)
  return d.toLocaleString()
}

async function syncNow() {
  if (syncBusy.value) return
  syncBusy.value = true
  try {
    const res = await syncAllDirtyProjectsToRuntime({
      interactive: true,
      feature: '同步书库到 Nimi PC'
    })
    if (res.conflicts.length > 0) {
      addToast(`检测到 ${res.conflicts.length} 处同步冲突，请按提示选择保留版本。`, 'warning')
    } else if (!nimiSessionState.guestImportPrompt.visible) {
      addToast('已同步到 Nimi PC 托管书库。', 'success')
    }
  } catch (err) {
    if (isNimiConnectionRequiredError(err)) return
    addToast(err?.message || '同步失败。', 'error')
  } finally {
    syncBusy.value = false
  }
}

const tabOptions = [
  { key: 'ai', label: 'AI Slots' },
  { key: 'eval', label: 'Evaluation' },
  { key: 'voice', label: 'Voice' },
  { key: 'sync', label: 'Nimi Storage' },
  { key: 'privacy', label: 'Privacy' }
]

async function runActiveLearning() {
  const pid = projectStore.currentProjectId
  if (!pid) return
  await activeLearning.analyze(pid)
}

watch(
  () => props.show,
  (newVal) => {
    if (newVal) activeTab.value = props.initialTab || 'ai'
  }
)
</script>

<template>
  <Teleport to="body">
    <Transition name="modal">
      <div
        v-if="show"
        class="fixed inset-0 bg-black/60 flex items-center justify-center z-50"
        @click.self="emit('close')"
      >
        <div
          class="glass-modal rounded-xl shadow-warm-lg p-6 max-w-lg w-full max-h-[90vh] overflow-y-auto scrollbar-thin"
        >
          <div class="flex items-center justify-between mb-6">
            <h2 class="type-display text-sm text-text-primary">Settings</h2>
            <button
              class="text-text-hint hover:text-text-primary transition-all duration-150 btn-ghost rounded-lg p-1"
              @click="emit('close')"
            >
              <BaseIcon name="x" :size="20" />
            </button>
          </div>

          <div class="flex gap-1 mb-6 border-b border-border-subtle pb-2">
            <BaseTab
              v-for="t in tabOptions"
              :key="t.key"
              variant="segment"
              size="sm"
              :active="activeTab === t.key"
              @click="activeTab = t.key"
            >
              {{ t.label }}
            </BaseTab>
          </div>

          <!--
            `@close` was never wired: this tab's own Save button ends in
            `emit('close')`, so it saved and then sat there looking like nothing
            had happened.
          -->
          <AISettingsTab
            v-if="activeTab === 'ai'"
            @model-changed="emit('model-changed')"
            @close="emit('close')"
          />

          <div v-if="activeTab === 'eval'" class="space-y-4">
            <ActiveLearningPanel
              :analysis-report="activeLearning.analysisReport.value"
              :analysis-error="activeLearning.analysisError.value"
              :is-analyzing="activeLearning.isAnalyzing.value"
              :recommendations="activeLearning.recommendations.value"
              :below-threshold-recs="activeLearning.belowThresholdRecs.value"
              :no-data-recs="activeLearning.noDataRecs.value"
              :has-actionable-items="activeLearning.hasActionableItems.value"
              :calibration="activeLearning.calibration.value"
              :get-custom-threshold="activeLearning.getCustomThreshold"
              :set-custom-threshold="activeLearning.setCustomThreshold"
              :get-calibration-example="activeLearning.getCalibrationExample"
              :set-calibration-example="activeLearning.setCalibrationExample"
              :reset-thresholds="activeLearning.resetThresholds"
              :reset-all-for-workspace="activeLearning.resetAllForWorkspace"
              @run-analysis="runActiveLearning"
            />
          </div>

          <div v-if="activeTab === 'voice'" class="space-y-5">
            <VoiceProfileDisplay />
            <div class="flex gap-2">
              <button
                class="flex-1 py-2 bg-surface-hover text-text-secondary rounded-lg font-medium hover:bg-bg-tertiary text-sm"
                @click="showVoiceUpload = true"
              >
                Upload sample text
              </button>
            </div>
            <VoiceUploadModal :is-open="showVoiceUpload" @close="showVoiceUpload = false" />
          </div>

          <div v-if="activeTab === 'sync'" class="space-y-4">
            <div class="bg-bg-tertiary rounded-lg p-4 space-y-3">
              <h3 class="text-sm font-medium text-text-primary">Nimi PC Managed Storage</h3>
              <p class="text-xs text-text-secondary leading-relaxed">
                Formal books are persisted atomically to your authorized Nimi PC Runtime (<code
                  >scope.client.storage</code
                >
                + <code>scope.client.assets</code> with <code>expectedSha256</code> conditional
                manifest updates). Before connecting, drafts remain strictly isolated in your
                browser's guest database (<code>versatile-guest</code>).
              </p>
              <div v-if="!isNimiConnected" class="space-y-2 pt-1">
                <p class="text-xs text-warning">
                  本地访客草稿（未同步到 Nimi PC）— 连接你的 Nimi PC 以启用托管书库与 AI 模型。
                </p>
                <BaseButton
                  variant="primary"
                  size="sm"
                  @click="openNimiCenter({ section: 'account' })"
                >
                  Connect Nimi PC
                </BaseButton>
              </div>
            </div>

            <div class="bg-bg-tertiary rounded-lg p-4 space-y-2.5">
              <div class="flex items-center justify-between gap-3">
                <span class="text-xs text-text-secondary">Status</span>
                <span
                  data-test="nimi-storage-status"
                  class="inline-flex items-center gap-1.5 text-xs font-medium text-right"
                  :class="storageStatus.tone"
                >
                  <BaseIcon
                    :name="storageStatus.icon"
                    :size="13"
                    :class="{ 'animate-spin': storageStatus.spin }"
                  />
                  <span>{{ storageStatus.label }}</span>
                </span>
              </div>
              <div class="flex items-center justify-between gap-3">
                <span class="text-xs text-text-secondary">Last synced</span>
                <span class="text-xs text-text-primary">{{
                  formatSyncTime(nimiSessionState.lastSyncedAt)
                }}</span>
              </div>
              <div class="flex items-center justify-between gap-3">
                <span class="text-xs text-text-secondary">Pending dirty projects</span>
                <span class="text-xs text-text-primary tabular-nums">{{
                  nimiSessionState.pendingDirtyProjectIds.length
                }}</span>
              </div>
              <p v-if="nimiSessionState.syncError" class="text-xs text-danger pt-1">
                {{ nimiSessionState.syncError }}
              </p>
            </div>

            <div class="bg-bg-tertiary rounded-lg p-4 space-y-3">
              <h3 class="text-sm font-medium text-text-primary">Actions</h3>
              <div class="flex flex-wrap gap-2">
                <BaseButton
                  variant="primary"
                  size="sm"
                  data-test="nimi-manual-sync"
                  :disabled="syncBusy || nimiSessionState.syncState === 'saving'"
                  @click="syncNow"
                >
                  {{
                    syncBusy || nimiSessionState.syncState === 'saving'
                      ? '正在同步到 Nimi PC…'
                      : '同步到 Nimi PC'
                  }}
                </BaseButton>
              </div>
            </div>
          </div>

          <div v-if="activeTab === 'privacy'" class="space-y-5">
            <div class="bg-bg-tertiary rounded-lg p-4 space-y-3">
              <h3 class="text-sm font-medium text-text-primary">Your Data, Your Control</h3>
              <p class="text-xs text-text-secondary leading-relaxed">
                Versatile runs as a local-first Nimi App. You can draft, branch, and export
                manuscripts completely offline in guest preview, or connect your Nimi PC Runtime for
                managed library persistence and model execution.
              </p>
            </div>

            <div class="bg-bg-tertiary rounded-lg p-4 space-y-3">
              <h3 class="text-sm font-medium text-text-primary">
                Isolated Working Storage (IndexedDB)
              </h3>
              <p class="text-xs text-text-secondary leading-relaxed">
                Before connecting Nimi, drafts live in an isolated browser guest database
                (<code>versatile-guest</code>) and are never silently merged into an authenticated
                account. After connecting, Versatile switches to an account-isolated working replica
                and asks explicitly before importing any existing guest drafts.
              </p>
            </div>

            <div class="bg-bg-tertiary rounded-lg p-4 space-y-3">
              <h3 class="text-sm font-medium text-text-primary">Nimi Center &amp; Model Slots</h3>
              <p class="text-xs text-text-secondary leading-relaxed">
                When you trigger an AI action (prose writing, planning, review, or optional
                embeddings), relevant scene context is routed through your Nimi PC Runtime according
                to the model slots bound in Nimi Center. Versatile never stores provider API keys in
                the browser or switches providers behind your back.
              </p>
            </div>

            <div class="bg-bg-tertiary rounded-lg p-4 space-y-3">
              <h3 class="text-sm font-medium text-text-primary">
                Nimi PC Managed Storage &amp; Account Isolation
              </h3>
              <p class="text-xs text-text-secondary leading-relaxed">
                Connected books, What-If branches, snapshots, and story knowledge are committed
                atomically to your Nimi PC Runtime managed storage and assets per Nimi account. On
                sign-out, session revocation, or account switch, the local private working database
                and in-memory editor state are immediately purged.
              </p>
            </div>

            <div class="bg-bg-tertiary rounded-lg p-4 space-y-3">
              <h3 class="text-sm font-medium text-text-primary">Offline Export &amp; Backup</h3>
              <p class="text-xs text-text-secondary leading-relaxed">
                You can compile manuscripts directly in the browser to Markdown, Word (.docx), EPUB,
                RTF, or PDF, or export a full project JSON backup at any time — even without
                connecting Nimi.
              </p>
            </div>
          </div>

          <!--
            "Close", not "Cancel". Nothing here is discardable: the AI tab has
            its own Save, and every other panel writes as you change it. Offering
            "Cancel" promised a rollback that never existed.
          -->
          <div class="flex justify-end mt-6">
            <BaseButton variant="secondary" size="md" @click="emit('close')"> Close </BaseButton>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.modal-enter-active,
.modal-leave-active {
  transition: all 0.2s ease;
}

.modal-enter-from,
.modal-leave-to {
  opacity: 0;
}

.modal-enter-from > div,
.modal-leave-to > div {
  transform: scale(0.95);
}
</style>
