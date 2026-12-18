<script setup>
import { useSettingsStore } from '../../stores/settingsStore'
import BaseButton from '../ui/BaseButton.vue'
import {
  EMBEDDING_THRESHOLD_MIN,
  EMBEDDING_THRESHOLD_MAX,
  EMBEDDING_THRESHOLD_STEP
} from '../../config/ai'
import { openNimiCenter } from '../../services/nimi/nimiSession'

const emit = defineEmits(['close', 'model-changed'])
const settingsStore = useSettingsStore()

const NIMI_SLOTS = [
  {
    slotId: 'writing',
    title: 'Prose Writing · 正文写作',
    description: 'Drafts scenes, chapters, and What-If branch rewrites.'
  },
  {
    slotId: 'planning',
    title: 'Planning & Structure · 规划与结构',
    description:
      'Plans outlines, What-If divergence impacts, summaries, and story bible extractions.'
  },
  {
    slotId: 'review',
    title: 'Consistency & Review · 审校与一致性',
    description: 'Checks continuity, character whereabouts, contradictions, and editorial polish.'
  },
  {
    slotId: 'embedding',
    title: 'Semantic Retrieval · 语义检索（可选）',
    description:
      'Optional vector embeddings for research and story lookup; falls back to lexical search when unconfigured.'
  },
  {
    slotId: 'decision',
    title: 'Option Probability Judge · 选项概率评估（可选）',
    description:
      'Optional choice-probability scoring for ambiguous aliases and contradiction confirmation.'
  }
]

function openModelsInCenter(slotId) {
  openNimiCenter(slotId ? { section: 'models', slotId } : { section: 'models' })
}

function saveAllSettings() {
  settingsStore.setEmbeddingThreshold(settingsStore.embeddingThreshold)
  emit('model-changed')
  emit('close')
}

// Preserve public expose surface for parent components
defineExpose({
  loadModels: async () => {},
  loadOpenAIKey: async () => {},
  loadEndpoint: () => {},
  loadAllProviderKeys: async () => {},
  loadCloudflareAccountId: () => {},
  loadFeatureSelections: () => {}
})
</script>

<template>
  <div class="space-y-5">
    <div class="bg-bg-tertiary rounded-lg p-4 space-y-3" data-test="nimi-ai-slots-panel">
      <div class="flex items-start justify-between gap-3">
        <div>
          <h3 class="text-sm font-medium text-text-primary">Nimi Model Slots · 模型槽位</h3>
          <p class="text-2xs text-text-hint leading-relaxed mt-1">
            Model routing, credentials, and local-only policies are managed by your Nimi PC Runtime
            in Nimi Center. Versatile never stores provider API keys or switches providers behind
            your back.
          </p>
        </div>
        <BaseButton
          variant="secondary"
          size="sm"
          class="shrink-0 whitespace-nowrap"
          @click="openModelsInCenter()"
        >
          Open Nimi Center
        </BaseButton>
      </div>

      <div class="divide-y divide-border-subtle">
        <div
          class="py-3 flex flex-wrap items-center justify-between gap-2"
          data-test="nimi-slot-writing"
        >
          <div class="min-w-0 flex-1">
            <div class="text-xs font-medium text-text-primary">{{ NIMI_SLOTS[0].title }}</div>
            <div class="text-2xs text-text-hint leading-snug mt-0.5">
              {{ NIMI_SLOTS[0].description }}
            </div>
          </div>
          <nimi-model-pill slot-id="writing" />
        </div>

        <div
          class="py-3 flex flex-wrap items-center justify-between gap-2"
          data-test="nimi-slot-planning"
        >
          <div class="min-w-0 flex-1">
            <div class="text-xs font-medium text-text-primary">{{ NIMI_SLOTS[1].title }}</div>
            <div class="text-2xs text-text-hint leading-snug mt-0.5">
              {{ NIMI_SLOTS[1].description }}
            </div>
          </div>
          <nimi-model-pill slot-id="planning" />
        </div>

        <div
          class="py-3 flex flex-wrap items-center justify-between gap-2"
          data-test="nimi-slot-review"
        >
          <div class="min-w-0 flex-1">
            <div class="text-xs font-medium text-text-primary">{{ NIMI_SLOTS[2].title }}</div>
            <div class="text-2xs text-text-hint leading-snug mt-0.5">
              {{ NIMI_SLOTS[2].description }}
            </div>
          </div>
          <nimi-model-pill slot-id="review" />
        </div>

        <div
          class="py-3 flex flex-wrap items-center justify-between gap-2"
          data-test="nimi-slot-embedding"
        >
          <div class="min-w-0 flex-1">
            <div class="text-xs font-medium text-text-primary">{{ NIMI_SLOTS[3].title }}</div>
            <div class="text-2xs text-text-hint leading-snug mt-0.5">
              {{ NIMI_SLOTS[3].description }}
            </div>
          </div>
          <nimi-model-pill slot-id="embedding" />
        </div>

        <div
          class="py-3 flex flex-wrap items-center justify-between gap-2"
          data-test="nimi-slot-decision"
        >
          <div class="min-w-0 flex-1">
            <div class="text-xs font-medium text-text-primary">{{ NIMI_SLOTS[4].title }}</div>
            <div class="text-2xs text-text-hint leading-snug mt-0.5">
              {{ NIMI_SLOTS[4].description }}
            </div>
          </div>
          <nimi-model-pill slot-id="decision" />
        </div>
      </div>
    </div>

    <div class="bg-bg-tertiary rounded-lg p-4 space-y-3" data-test="orchestrator-settings">
      <h3 class="text-sm font-medium text-text-primary">Generation orchestrator</h3>
      <p class="text-11px text-text-hint leading-snug">
        Choose how multi-scene runs execute. <strong>Legacy</strong> runs the anchor-first strategy.
        <strong>LangGraph</strong> checkpoints every superstep and lets an Editor decide each next
        move.
      </p>
      <div class="grid grid-cols-2 gap-3">
        <div>
          <label for="orchestrator" class="block text-xs text-text-secondary mb-1"
            >Orchestrator</label
          >
          <select
            id="orchestrator"
            :value="settingsStore.orchestrator"
            class="w-full px-3 py-1.5 border border-border-subtle bg-bg-secondary text-text-primary rounded-lg text-sm focus:outline-hidden focus:ring-2 focus:ring-accent"
            @change="settingsStore.setOrchestrator($event.target.value)"
          >
            <option value="legacy">Legacy (parallel strategy)</option>
            <option value="langgraph">LangGraph (multi-agent graph)</option>
          </select>
        </div>
        <div>
          <label for="orchestrator-mode" class="block text-xs text-text-secondary mb-1"
            >Editor</label
          >
          <select
            id="orchestrator-mode"
            :value="settingsStore.orchestratorMode"
            :disabled="settingsStore.orchestrator !== 'langgraph'"
            class="w-full px-3 py-1.5 border border-border-subtle bg-bg-secondary text-text-primary rounded-lg text-sm focus:outline-hidden focus:ring-2 focus:ring-accent disabled:opacity-50"
            @change="settingsStore.setOrchestratorMode($event.target.value)"
          >
            <option value="workflow">Workflow (fixed order, no model)</option>
            <option value="agentic">Agentic (model chooses among legal moves)</option>
          </select>
        </div>
      </div>
    </div>

    <div class="bg-bg-tertiary rounded-lg p-4 space-y-3">
      <h3 class="text-sm font-medium text-text-primary">Semantic Chunking Threshold</h3>
      <div>
        <label for="embedding-threshold" class="block text-xs text-text-secondary mb-1">
          Topic-shift threshold: {{ settingsStore.embeddingThreshold?.toFixed(2) }}
        </label>
        <input
          id="embedding-threshold"
          :value="settingsStore.embeddingThreshold"
          type="range"
          :min="EMBEDDING_THRESHOLD_MIN"
          :max="EMBEDDING_THRESHOLD_MAX"
          :step="EMBEDDING_THRESHOLD_STEP"
          class="w-full accent-accent"
          @input="settingsStore.setEmbeddingThreshold(parseFloat($event.target.value))"
        />
        <div class="flex justify-between text-2xs text-text-hint mt-0.5">
          <span>More splits ({{ EMBEDDING_THRESHOLD_MIN }})</span>
          <span>Fewer splits ({{ EMBEDDING_THRESHOLD_MAX }})</span>
        </div>
      </div>
    </div>

    <div class="flex gap-3 mt-6">
      <button
        class="flex-1 px-3 py-1.5 bg-bg-tertiary text-text-secondary rounded-lg hover:bg-surface-hover text-sm font-medium"
        @click="emit('close')"
      >
        Cancel
      </button>
      <button
        class="flex-1 px-3 py-1.5 bg-accent text-bg-primary rounded-lg hover:bg-accent-hover text-sm font-medium"
        @click="saveAllSettings"
      >
        Save
      </button>
    </div>
  </div>
</template>
