<script setup>
import { ref } from 'vue'
import BaseButton from '../ui/BaseButton.vue'
import BaseIcon from '../shared/BaseIcon.vue'
import {
  nimiSessionState,
  acceptGuestDraftImport,
  discardGuestDraftImport,
  resolveBookConflict
} from '../../services/nimi/nimiSession'
import { dbRecoveryState } from '../../services/db-core'
import { useNotifications } from '../../composables/useNotifications'

const { addToast } = useNotifications()
const resolvingBookUid = ref(null)

async function handleImportGuest() {
  try {
    const res = await acceptGuestDraftImport()
    addToast(`已成功导入 ${res.importedCount} 部本地草稿到当前 Nimi 书库。`, 'success')
  } catch (err) {
    addToast(err instanceof Error ? err.message : '导入本地草稿失败，访客草稿已完整保留。', 'error')
  }
}

async function handleDiscardGuest() {
  try {
    await discardGuestDraftImport()
    addToast('已清空登录前的本地访客草稿。', 'info')
  } catch (err) {
    addToast(err instanceof Error ? err.message : '清空访客草稿失败。', 'error')
  }
}

async function handleResolveConflict(bookUid, strategy) {
  resolvingBookUid.value = bookUid
  try {
    await resolveBookConflict(bookUid, strategy)
    addToast('同步冲突已解决。', 'success')
  } catch (err) {
    addToast(err instanceof Error ? err.message : '解决冲突失败。', 'error')
  } finally {
    resolvingBookUid.value = null
  }
}
</script>

<template>
  <!-- 1. Explicit one-time guest-to-account import prompt (NEVER silently merges) -->
  <div
    v-if="nimiSessionState.guestImportPrompt.visible"
    data-test="guest-import-dialog"
    role="dialog"
    aria-modal="true"
    aria-label="导入本地访客草稿"
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
  >
    <div
      class="w-full max-w-md rounded-sm border border-border-strong bg-bg-secondary p-6 space-y-4"
    >
      <div class="flex items-start gap-3">
        <BaseIcon name="book-open" :size="18" class="mt-0.5 text-accent shrink-0" />
        <div class="space-y-1.5">
          <h2 class="type-display text-sm text-text-primary">检测到未登录前的本地草稿</h2>
          <p class="text-xs text-text-secondary leading-relaxed">
            检测到未登录前的本地草稿（共
            {{ nimiSessionState.guestImportPrompt.projectCount }} 部），是否导入到当前 Nimi 书库？
          </p>
        </div>
      </div>

      <ul
        v-if="nimiSessionState.guestImportPrompt.projectNames.length"
        class="max-h-32 overflow-y-auto rounded-sm border border-border-subtle bg-bg-tertiary px-3 py-2 text-xs text-text-primary space-y-1"
      >
        <li v-for="(name, i) in nimiSessionState.guestImportPrompt.projectNames" :key="i">
          · {{ name }}
        </li>
      </ul>

      <p
        v-if="nimiSessionState.guestImportPrompt.error"
        class="text-xs text-danger leading-relaxed"
      >
        {{ nimiSessionState.guestImportPrompt.error }}
      </p>

      <div class="flex justify-end gap-2 pt-2">
        <BaseButton
          variant="ghost"
          size="sm"
          :disabled="nimiSessionState.guestImportPrompt.busy"
          data-test="guest-import-discard"
          @click="handleDiscardGuest"
        >
          不导入并丢弃
        </BaseButton>
        <BaseButton
          variant="primary"
          size="sm"
          :loading="nimiSessionState.guestImportPrompt.busy"
          :disabled="nimiSessionState.guestImportPrompt.busy"
          data-test="guest-import-accept"
          @click="handleImportGuest"
        >
          导入到当前 Nimi 书库
        </BaseButton>
      </div>
    </div>
  </div>

  <!-- 2. Manifest expectedSha256 conflict resolution dialog (preserves both sides) -->
  <div
    v-if="nimiSessionState.activeConflicts.length > 0"
    data-test="manifest-conflict-dialog"
    role="dialog"
    aria-modal="true"
    aria-label="书库并发冲突"
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
  >
    <div
      class="w-full max-w-lg rounded-sm border border-border-strong bg-bg-secondary p-6 space-y-4"
    >
      <div class="flex items-start gap-3">
        <BaseIcon name="alert-triangle" :size="18" class="mt-0.5 text-warning shrink-0" />
        <div class="space-y-1">
          <h2 class="type-display text-sm text-text-primary">检测到 Nimi 书库版本冲突</h2>
          <p class="text-xs text-text-secondary leading-relaxed">
            另一处已更新以下作品。为避免覆盖，双方内容均已完整保留，请选择处理方式：
          </p>
        </div>
      </div>

      <div
        v-for="conflict in nimiSessionState.activeConflicts"
        :key="conflict.bookUid"
        class="rounded-sm border border-border-subtle bg-bg-tertiary p-3 space-y-2.5"
      >
        <div class="flex items-baseline justify-between gap-2">
          <span class="text-sm font-medium text-text-primary">
            {{ conflict.localBundle.project.name || conflict.bookUid }}
          </span>
          <span v-if="conflict.remoteUpdatedAt" class="text-2xs text-text-hint">
            远端更新时间：{{ new Date(conflict.remoteUpdatedAt).toLocaleString() }}
          </span>
        </div>
        <div class="flex flex-wrap gap-2">
          <BaseButton
            variant="primary"
            size="sm"
            :loading="resolvingBookUid === conflict.bookUid"
            :disabled="resolvingBookUid !== null"
            @click="handleResolveConflict(conflict.bookUid, 'keep-both')"
          >
            保留双方（另存本地副本）
          </BaseButton>
          <BaseButton
            variant="secondary"
            size="sm"
            :disabled="resolvingBookUid !== null"
            @click="handleResolveConflict(conflict.bookUid, 'reload-remote')"
          >
            加载 Nimi 远端版本
          </BaseButton>
          <BaseButton
            variant="ghost"
            size="sm"
            :disabled="resolvingBookUid !== null"
            @click="handleResolveConflict(conflict.bookUid, 'keep-local')"
          >
            用当前本地覆盖远端
          </BaseButton>
        </div>
      </div>
    </div>
  </div>

  <!-- 3. Safe DB corruption notice (never silently wipes unbacked guest data) -->
  <div
    v-if="dbRecoveryState.corrupted"
    data-test="db-corruption-banner"
    role="alert"
    class="fixed bottom-4 left-4 right-4 z-50 mx-auto max-w-xl rounded-sm border border-danger bg-bg-secondary px-4 py-3 text-xs text-text-primary"
  >
    <div class="flex items-start gap-2.5">
      <BaseIcon name="alert-circle" :size="16" class="text-danger shrink-0 mt-0.5" />
      <p class="leading-relaxed">{{ dbRecoveryState.message }}</p>
    </div>
  </div>
</template>
