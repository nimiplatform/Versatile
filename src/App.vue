<script setup>
import { onMounted, watch } from 'vue'
import { RouterView, useRouter } from 'vue-router'
import NotificationHost from './components/shared/NotificationHost.vue'
import ActivityToast from './components/shared/ActivityToast.vue'
import ActivityDrawer from './components/shared/ActivityDrawer.vue'
import NimiGuestImportDialog from './components/nimi/NimiGuestImportDialog.vue'
import { initNimiSession, nimiSessionState } from './services/nimi/nimiSession'

const router = useRouter()

onMounted(() => {
  // Passive startup check only — never opens Nimi Center or triggers a login popup.
  void initNimiSession()
})

// On sign-out, revocation, or account switch, `sessionEpoch` increments:
// navigate away from any active `/editor/:projectId` so private ProseMirror/TipTap
// state and open drawers are torn down immediately.
watch(
  () => nimiSessionState.sessionEpoch,
  () => {
    const currentPath = router.currentRoute.value?.path || ''
    if (currentPath.startsWith('/editor')) {
      void router.replace('/workspace')
    }
  }
)
</script>

<template>
  <div class="h-dvh bg-manuscript">
    <!--
      Keyed by `${sessionEpoch}:${route.path}` so `/editor/1` -> `/editor/2` AND
      account switch / sign-out / revocation completely unmount and remount active views.
      No route-level <Transition> (prevents stuck out-in navigation).
    -->
    <RouterView v-slot="{ Component, route }">
      <component :is="Component" :key="`${nimiSessionState.sessionEpoch}:${route.path}`" />
    </RouterView>
    <NotificationHost />
    <ActivityToast />
    <ActivityDrawer />
    <NimiGuestImportDialog />
  </div>
</template>
