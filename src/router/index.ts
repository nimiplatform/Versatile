import { createRouter, createWebHashHistory } from 'vue-router'

/**
 * Hash history guarantees deep links (`#/editor/1`) and page reloads work
 * identically under Desktop `managed-web` fixed top-level entry AND Hosted Web.
 *
 * No second local login wall: in `guest-preview` mode the writing studio opens
 * directly to `/workspace` or `/editor/:projectId`.
 */
const routes = [
  {
    path: '/login',
    name: 'login',
    redirect: '/workspace'
  },
  {
    path: '/workspace',
    name: 'workspace',
    component: () => import('../views/WorkspaceView.vue')
  },
  {
    path: '/org/manage',
    name: 'org-manage',
    redirect: '/workspace'
  },
  {
    path: '/editor/:projectId',
    name: 'editor',
    component: () => import('../views/EditorView.vue')
  },
  {
    path: '/study',
    name: 'human-review',
    component: () => import('../views/HumanReviewView.vue')
  },
  {
    path: '/:pathMatch(.*)*',
    redirect: '/workspace'
  }
]

const router = createRouter({
  history: createWebHashHistory(),
  routes
})

// Returns `true` directly (no deprecated vue-router 5 `next()` callback).
router.beforeEach(() => true)

export default router
