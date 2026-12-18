import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { db } from '../services/db-core'
import { sha256 } from '../utils/hash'
import { clearSessionCryptoKey } from '../services/ollamaService'
import {
  nimiSessionState,
  openNimiCenter,
  purgePrivateSessionAndReturnToGuest
} from '../services/nimi/nimiSession'

const LOCAL_USER_KEY = 'versatile_local_user'

/**
 * Single-user local + Nimi session store.
 *
 * In Nimi delivery (`access_mode: guest-preview`), Versatile opens directly into
 * the writing studio without a second local login wall and excludes the upstream
 * standalone .NET multi-user collaboration backend.
 */
export const useAuthStore = defineStore('auth', () => {
  const user = ref<any | null>(null)
  const token = ref<any | null>(null)
  const loading = ref(false)
  const error = ref<any | null>(null)
  const localUser = ref<any | null>(null)
  const organizations = ref<any[]>([])
  const activeOrganization = ref<any | null>(null)

  // Always accessible in single-user guest-preview or connected Nimi mode.
  const isAuthenticated = computed(() => true)
  const isNimiConnected = computed(
    () => nimiSessionState.connected && nimiSessionState.mode === 'nimi'
  )
  const activeDisplayName = computed(() => {
    if (nimiSessionState.mode === 'nimi') return nimiSessionState.displayName
    return localUser.value?.displayName || '本地访客'
  })

  async function hydrate() {
    // Passive hydration only: never triggers Nimi login popup or external backend calls.
    try {
      const stored = localStorage.getItem(LOCAL_USER_KEY)
      if (stored) {
        const parsed = JSON.parse(stored)
        if (parsed && typeof parsed === 'object') {
          localUser.value = parsed
        }
      }
    } catch {
      try {
        localStorage.removeItem(LOCAL_USER_KEY)
      } catch {
        // ignore storage errors
      }
    }
  }

  hydrate()

  async function register(_data: any) {
    throw new Error(
      'Standalone server accounts are disabled in Nimi mode. Sign in through Nimi Center.'
    )
  }

  async function login(_data: any) {
    throw new Error(
      'Standalone server accounts are disabled in Nimi mode. Sign in through Nimi Center.'
    )
  }

  async function switchOrg(_orgId: any) {
    throw new Error('Multi-user organizations are excluded in Nimi single-user mode.')
  }

  /** Retained for legacy unit test compatibility (demoAccountLogin.test.js). */
  async function localLogin(username: any, password: any) {
    loading.value = true
    error.value = null
    try {
      const passwordHash = await sha256(password)
      const found = await (db as any).users.where('username').equals(username).first()
      if (!found || found.passwordHash !== passwordHash) {
        throw new Error('Invalid username or password')
      }
      const session = {
        id: found.id,
        username: found.username,
        displayName: found.displayName
      }
      localStorage.setItem(LOCAL_USER_KEY, JSON.stringify(session))
      localUser.value = session
      return session
    } catch (err: any) {
      error.value = err.message
      throw err
    } finally {
      loading.value = false
    }
  }

  async function localRegister(username: any, password: any, displayName: any) {
    loading.value = true
    error.value = null
    try {
      const existing = await (db as any).users.where('username').equals(username).first()
      if (existing) {
        throw new Error('Username already taken')
      }
      const passwordHash = await sha256(password)
      const id = await (db as any).users.add({
        username,
        passwordHash,
        displayName: displayName || username,
        createdAt: new Date().toISOString()
      })
      const session = { id, username, displayName: displayName || username }
      localStorage.setItem(LOCAL_USER_KEY, JSON.stringify(session))
      localUser.value = session
      return session
    } catch (err: any) {
      error.value = err.message
      throw err
    } finally {
      loading.value = false
    }
  }

  function openAccountCenter() {
    openNimiCenter({ section: 'account' })
  }

  async function logout() {
    clearSessionCryptoKey()
    try {
      localStorage.removeItem(LOCAL_USER_KEY)
    } catch {
      // ignore
    }
    user.value = null
    token.value = null
    organizations.value = []
    activeOrganization.value = null
    localUser.value = { id: 'guest', username: 'guest', displayName: '本地访客' }
    if (nimiSessionState.mode === 'nimi') {
      await purgePrivateSessionAndReturnToGuest('signed-out')
    }
  }

  return {
    user,
    token,
    loading,
    error,
    localUser,
    organizations,
    activeOrganization,
    isAuthenticated,
    isNimiConnected,
    activeDisplayName,
    login,
    register,
    localLogin,
    localRegister,
    switchOrg,
    openAccountCenter,
    logout,
    hydrate
  }
})
