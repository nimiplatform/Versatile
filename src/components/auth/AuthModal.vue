<script setup>
import BaseButton from '../ui/BaseButton.vue'
import { openNimiCenter } from '../../services/nimi/nimiSession'

defineProps({
  show: Boolean
})

const emit = defineEmits(['close'])

function handleOpenNimiCenter() {
  openNimiCenter({ section: 'account' })
  emit('close')
}
</script>

<template>
  <div
    v-if="show"
    class="fixed inset-0 bg-black/60 flex items-center justify-center z-50 animate-fade-in"
    @click.self="emit('close')"
  >
    <div
      class="bg-bg-secondary border border-border-strong rounded-sm p-6 max-w-sm w-full animate-scale-in space-y-4"
    >
      <div class="flex items-start justify-between gap-3">
        <div>
          <h2 class="type-display text-sm text-text-primary">Nimi account &amp; host scope</h2>
          <p class="mt-1 text-xs text-text-secondary leading-relaxed">
            Versatile on Nimi runs in single-user mode. Standalone multi-user server accounts and
            organizations are not included in this host.
          </p>
        </div>
        <BaseButton variant="ghost" icon="x" aria-label="Close" @click="emit('close')" />
      </div>

      <p class="text-xs text-text-hint leading-relaxed">
        Manual writing, What-If branching, diff comparison, selective merge, rollback, and local
        DOCX/EPUB export work directly in guest mode. Connect your Nimi PC in Nimi Center to sync
        your managed library or run AI model slots.
      </p>

      <div class="flex justify-end gap-2 pt-1">
        <BaseButton variant="ghost" size="sm" @click="emit('close')">Close</BaseButton>
        <BaseButton variant="primary" size="sm" @click="handleOpenNimiCenter">
          Open Nimi Center
        </BaseButton>
      </div>
    </div>
  </div>
</template>
