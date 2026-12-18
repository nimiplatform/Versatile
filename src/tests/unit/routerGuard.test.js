import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

// The views are irrelevant to the guard and heavy to load.
vi.mock('@/views/LoginView.vue', () => ({ default: { render: () => null } }))
vi.mock('@/views/WorkspaceView.vue', () => ({ default: { render: () => null } }))
vi.mock('@/views/ManageOrganizationView.vue', () => ({ default: { render: () => null } }))
vi.mock('@/views/EditorView.vue', () => ({ default: { render: () => null } }))

// In Nimi single-user `guest-preview` delivery, there is no local login wall:
// writers enter `/workspace` and `/editor/:projectId` directly, while retired
// `/login` and `/org/manage` routes redirect cleanly to `/workspace`.
describe('router guard', () => {
  let router
  beforeEach(async () => {
    setActivePinia(createPinia())
    localStorage.clear()
    vi.resetModules()
    router = (await import('@/router/index')).default
  })

  it('opens workspace and editor directly for guest visitors without a login wall', async () => {
    await router.push('/editor/1')
    expect(router.currentRoute.value.path).toBe('/editor/1')
    await router.push('/')
    expect(router.currentRoute.value.path).toBe('/workspace')
  })

  it('redirects retired /login and /org/manage routes to /workspace', async () => {
    await router.push('/login')
    expect(router.currentRoute.value.path).toBe('/workspace')
    await router.push('/org/manage')
    expect(router.currentRoute.value.path).toBe('/workspace')
  })

  it('does not warn about the deprecated next() callback', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await router.push('/editor/1')
    expect(warn.mock.calls.flat().join(' ')).not.toMatch(/R0025|next\(\) callback/)
    warn.mockRestore()
  })
})
