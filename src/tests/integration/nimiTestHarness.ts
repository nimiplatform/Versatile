import { vi } from 'vitest'
import {
  isNimiSlotReady,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  type NimiAppScope,
  type NimiAppSessionSnapshot,
  type NimiRequireRuntimeOptions,
  type NimiRequireRuntimeResult,
  type NimiScopeChangeReason,
  type NimiShellElement,
  type NimiShellSlotState
} from '@nimiplatform/app-shell'
import { sha256Bytes } from '@/services/nimi/managedStorage'
import { waitForNimiSessionIdle } from '@/services/nimi/nimiSession'

function makeNotFoundError(path: string): Error & { reasonCode: string } {
  const err = new Error(`Storage entry not found: ${path}`) as Error & { reasonCode: string }
  err.reasonCode = 'APP_STORAGE_ENTRY_NOT_FOUND'
  return err
}

function makeAlreadyExistsError(path: string): Error & { reasonCode: string } {
  const err = new Error(`Storage entry already exists: ${path}`) as Error & { reasonCode: string }
  err.reasonCode = 'APP_STORAGE_ENTRY_ALREADY_EXISTS'
  return err
}

function makeConflictError(path: string): Error & { reasonCode: string } {
  const err = new Error(`Precondition failed (expectedSha256 mismatch) for ${path}`) as Error & {
    reasonCode: string
  }
  err.reasonCode = 'APP_STORAGE_PRECONDITION_FAILED'
  return err
}

async function collectBody(
  body: Uint8Array | AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>
): Promise<Uint8Array> {
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength))
  }
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of body as AsyncIterable<Uint8Array>) {
    const view = new Uint8Array(
      chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength)
    )
    chunks.push(view)
    total += view.byteLength
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export interface FakeRuntimeBackend {
  jsonStore: Map<string, string>
  assetStore: Map<string, { bytes: Uint8Array; sha256: string; mediaType: string }>
  writeHistory: Array<{
    relativePath: string
    overwrite?: boolean
    expectedSha256?: string
    sizeBytes: number
  }>
  failNextAssetWrite: (err: Error, matchPath?: string | RegExp) => void
  failNextStorageRead: (err: Error) => void
  manifestPaths: () => string[]
  totalAssetBytes: () => number
  getStorageJsonBytes: (path: string) => number
  streamTurnMock: ReturnType<typeof vi.fn>
  scenarioExecuteMock: ReturnType<typeof vi.fn>
  createScope: (options?: { viewKey?: string; abortController?: AbortController }) => NimiAppScope
}

/**
 * Faithful fake Nimi Runtime backend matching the real `@nimiplatform/sdk` +
 * `local-app-runtime-platform-assets` contracts:
 * - `storage.readJson` and `assets.stat` THROW `{ reasonCode: 'APP_STORAGE_ENTRY_NOT_FOUND' }` when missing
 * - `storage.writeJson` enforces the 256 KiB single-JSON limit
 * - `assets.write` REJECTS combining `overwrite: true` with `expectedSha256`
 * - `assets.write` validates `/^sha256:[0-9a-f]{64}$/` and conditional `expectedSha256` compare
 */
export function createFakeRuntimeBackend(): FakeRuntimeBackend {
  const jsonStore = new Map<string, string>()
  const assetStore = new Map<string, { bytes: Uint8Array; sha256: string; mediaType: string }>()
  const writeHistory: FakeRuntimeBackend['writeHistory'] = []
  let pendingAssetWriteFail: { err: Error; matchPath?: string | RegExp } | null = null
  let pendingStorageReadFail: Error | null = null

  const streamTurnMock = vi.fn()
  const scenarioExecuteMock = vi.fn()

  /**
   * Mirrors real SDK `assertStorageJsonValue`: rejects ANY own object property
   * with `undefined`, non-finite numbers, symbols, or functions.
   */
  function assertStrictStorageJsonValue(value: unknown, pathLabel: string): void {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        const err = new Error(`Non-finite number in storage JSON at ${pathLabel}`) as Error & {
          reasonCode: string
        }
        err.reasonCode = 'SDK_LOCAL_APP_STORAGE_VALUE_INVALID'
        throw err
      }
      return
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        assertStrictStorageJsonValue(value[i], `${pathLabel}[${i}]`)
      }
      return
    }
    if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v === undefined) {
          const err = new Error(
            `Undefined own property "${k}" in storage JSON at ${pathLabel}`
          ) as Error & { reasonCode: string }
          err.reasonCode = 'SDK_LOCAL_APP_STORAGE_VALUE_INVALID'
          throw err
        }
        assertStrictStorageJsonValue(v, `${pathLabel}.${k}`)
      }
      return
    }
    const err = new Error(`Unsupported value type (${typeof value}) at ${pathLabel}`) as Error & {
      reasonCode: string
    }
    err.reasonCode = 'SDK_LOCAL_APP_STORAGE_VALUE_INVALID'
    throw err
  }

  function createScope(options?: {
    viewKey?: string
    abortController?: AbortController
  }): NimiAppScope {
    const controller = options?.abortController ?? new AbortController()
    const viewKey = options?.viewKey ?? 'vk-default'

    const client = {
      storage: {
        async readJson(path: string) {
          if (pendingStorageReadFail) {
            const err = pendingStorageReadFail
            pendingStorageReadFail = null
            throw err
          }
          if (!jsonStore.has(path)) {
            throw makeNotFoundError(path)
          }
          const raw = jsonStore.get(path)!
          const bytes = new TextEncoder().encode(raw)
          return {
            path,
            value: JSON.parse(raw),
            sizeBytes: bytes.byteLength,
            sha256: await sha256Bytes(bytes)
          }
        },
        async writeJson(path: string, value: unknown) {
          assertStrictStorageJsonValue(value, path)
          const raw = JSON.stringify(value)
          const bytes = new TextEncoder().encode(raw)
          if (bytes.byteLength > 256 * 1024) {
            throw new Error(
              `APP_STORAGE_ENTRY_TOO_LARGE: ${path} is ${bytes.byteLength} bytes (> 256 KiB)`
            )
          }
          jsonStore.set(path, raw)
          return {
            path,
            sizeBytes: bytes.byteLength,
            sha256: await sha256Bytes(bytes)
          }
        },
        async remove(path: string) {
          jsonStore.delete(path)
        },
        assets: {
          async stat(relativePath: string) {
            const entry = assetStore.get(relativePath)
            if (!entry) {
              throw makeNotFoundError(relativePath)
            }
            return {
              relativePath,
              sizeBytes: entry.bytes.byteLength,
              sha256: entry.sha256,
              mediaType: entry.mediaType
            }
          },
          async read(input: { relativePath: string }) {
            const entry = assetStore.get(input.relativePath)
            if (!entry) {
              throw makeNotFoundError(input.relativePath)
            }
            async function* bodyGen() {
              yield new Uint8Array(entry!.bytes)
            }
            return {
              asset: {
                relativePath: input.relativePath,
                sizeBytes: entry.bytes.byteLength,
                sha256: entry.sha256,
                mediaType: entry.mediaType
              },
              body: bodyGen()
            }
          },
          async write(input: {
            relativePath: string
            body: Uint8Array | AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>
            mediaType?: string
            overwrite?: boolean
            expectedSha256?: string
          }) {
            if (input.overwrite === true && input.expectedSha256 !== undefined) {
              throw new Error('Cannot combine overwrite=true with expectedSha256')
            }
            if (
              input.expectedSha256 !== undefined &&
              !/^sha256:[0-9a-f]{64}$/.test(input.expectedSha256)
            ) {
              throw new Error(`Invalid expectedSha256 format: ${input.expectedSha256}`)
            }
            if (pendingAssetWriteFail) {
              const matches =
                !pendingAssetWriteFail.matchPath ||
                (typeof pendingAssetWriteFail.matchPath === 'string'
                  ? input.relativePath.includes(pendingAssetWriteFail.matchPath)
                  : pendingAssetWriteFail.matchPath.test(input.relativePath))
              if (matches) {
                const err = pendingAssetWriteFail.err
                pendingAssetWriteFail = null
                throw err
              }
            }

            const existing = assetStore.get(input.relativePath)
            if (input.expectedSha256 !== undefined) {
              if (!existing || existing.sha256 !== input.expectedSha256) {
                throw makeConflictError(input.relativePath)
              }
            } else if (input.overwrite !== true && existing) {
              throw makeAlreadyExistsError(input.relativePath)
            }

            const bytes = await collectBody(input.body)
            const digest = await sha256Bytes(bytes)
            assetStore.set(input.relativePath, {
              bytes,
              sha256: digest,
              mediaType: input.mediaType ?? 'application/octet-stream'
            })
            writeHistory.push({
              relativePath: input.relativePath,
              overwrite: input.overwrite,
              expectedSha256: input.expectedSha256,
              sizeBytes: bytes.byteLength
            })
            return {
              relativePath: input.relativePath,
              sizeBytes: bytes.byteLength,
              sha256: digest,
              mediaType: input.mediaType ?? 'application/octet-stream'
            }
          },
          async remove(relativePath: string) {
            if (!assetStore.has(relativePath)) {
              throw makeNotFoundError(relativePath)
            }
            assetStore.delete(relativePath)
          },
          async list(input?: { prefix?: string }) {
            const prefix = input?.prefix ?? ''
            const assets = [...assetStore.entries()]
              .filter(([path]) => path.startsWith(prefix))
              .map(([relativePath, entry]) => ({
                relativePath,
                sizeBytes: entry.bytes.byteLength,
                sha256: entry.sha256,
                mediaType: entry.mediaType
              }))
            return { assets, nextCursor: null }
          }
        }
      },
      ai: {
        text: {
          streamTurn: streamTurnMock
        },
        scenario: {
          execute: scenarioExecuteMock
        }
      }
    }

    return {
      viewKey,
      signal: controller.signal,
      client
    } as unknown as NimiAppScope
  }

  return {
    jsonStore,
    assetStore,
    writeHistory,
    failNextAssetWrite(err: Error, matchPath?: string | RegExp) {
      pendingAssetWriteFail = { err, matchPath }
    },
    failNextStorageRead(err: Error) {
      pendingStorageReadFail = err
    },
    manifestPaths() {
      return [...assetStore.keys()].filter((k) => k.endsWith('/manifest.json'))
    },
    totalAssetBytes() {
      let sum = 0
      for (const entry of assetStore.values()) sum += entry.bytes.byteLength
      return sum
    },
    getStorageJsonBytes(path: string) {
      const raw = jsonStore.get(path)
      return raw ? new TextEncoder().encode(raw).byteLength : 0
    },
    streamTurnMock,
    scenarioExecuteMock,
    createScope
  }
}

export function createFakeNimiEnvironment(options?: {
  accountId?: string
  displayName?: string
  handle?: string
  slots?: Partial<Record<string, NimiShellSlotState>>
  runtime?: FakeRuntimeBackend
}) {
  const runtime = options?.runtime ?? createFakeRuntimeBackend()
  const et = new EventTarget()

  let currentAccountId = options?.accountId ?? 'acct-test-1'
  let currentDisplayName = options?.displayName ?? 'Alice Writer'
  let currentHandle = options?.handle ?? 'alice'
  let currentScope: NimiAppScope | null = null
  let currentAbort: AbortController | null = null
  let currentSnapshot: NimiAppSessionSnapshot = {
    identity: { status: 'signed-out' },
    runtime: { status: 'disconnected' },
    busy: 'none',
    issue: null,
    view: null,
    revoked: false,
    webView: null,
    pendingRevocation: false
  }

  const defaultSlots: Record<string, NimiShellSlotState> = {
    writing: {
      slotId: 'writing',
      capabilityContract: 'text.generate',
      label: 'Prose Writing',
      source: 'local',
      posture: 'local-configured',
      ready: true,
      modelName: 'qwen3-writer'
    } as unknown as NimiShellSlotState,
    planning: {
      slotId: 'planning',
      capabilityContract: 'text.generate',
      label: 'Planning & Structure',
      source: 'local',
      posture: 'local-configured',
      ready: true,
      modelName: 'qwen3-planner'
    } as unknown as NimiShellSlotState,
    review: {
      slotId: 'review',
      capabilityContract: 'text.generate',
      label: 'Consistency & Review',
      source: 'local',
      posture: 'local-configured',
      ready: true,
      modelName: 'qwen3-reviewer'
    } as unknown as NimiShellSlotState,
    embedding: {
      slotId: 'embedding',
      capabilityContract: 'text.embed',
      label: 'Semantic Retrieval',
      source: 'unset',
      posture: 'not-configured',
      ready: false,
      modelName: ''
    } as unknown as NimiShellSlotState,
    decision: {
      slotId: 'decision',
      capabilityContract: 'text.decide',
      label: 'Option Probability Judge',
      source: 'unset',
      posture: 'not-configured',
      ready: false,
      modelName: ''
    } as unknown as NimiShellSlotState,
    ...(options?.slots || {})
  }

  const READY_POSTURES = new Set(['local-configured', 'cloud-configured', 'external-configured'])

  const requireRuntimeSpy = vi.fn(
    async (reqOpts?: NimiRequireRuntimeOptions): Promise<NimiRequireRuntimeResult> => {
      if (currentScope && !currentScope.signal.aborted) {
        if (reqOpts?.slotId) {
          const st = defaultSlots[reqOpts.slotId]
          if (st && !isNimiSlotReady(st)) {
            return {
              ok: false,
              reason: st.source === 'unset' ? 'slot-unconfigured' : 'slot-blocked',
              reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
              prompted: !reqOpts.silent,
              slotId: reqOpts.slotId
            } as NimiRequireRuntimeResult
          }
        }
        return { ok: true, scope: currentScope } as NimiRequireRuntimeResult
      }
      return {
        ok: false,
        reason: 'signed-out',
        reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
        prompted: !reqOpts?.silent,
        ...(reqOpts?.slotId ? { slotId: reqOpts.slotId } : {})
      } as NimiRequireRuntimeResult
    }
  )

  const refreshSlotSpy = vi.fn(async (slotId: string) => {
    const st = defaultSlots[slotId]
    if (st && currentScope && !currentScope.signal.aborted && READY_POSTURES.has(st.posture)) {
      defaultSlots[slotId] = Object.freeze({ ...st, ready: true })
    }
  })

  const openCenterSpy = vi.fn()

  const shell = Object.assign(et, {
    ready: true,
    listSlotStates: () => Object.values(defaultSlots),
    getSlotState: (slotId: string) => defaultSlots[slotId] ?? null,
    requireRuntime: requireRuntimeSpy,
    refreshSlot: refreshSlotSpy,
    openCenter: openCenterSpy,
    setSlotState(slotId: string, state: NimiShellSlotState) {
      defaultSlots[slotId] = state
      et.dispatchEvent(new CustomEvent('nimi:slot-change', { detail: { slotId, slot: state } }))
    }
  }) as unknown as NimiShellElement & {
    setSlotState: (slotId: string, state: NimiShellSlotState) => void
  }

  Object.defineProperties(shell, {
    scope: {
      configurable: true,
      enumerable: true,
      get: () => currentScope
    },
    snapshot: {
      configurable: true,
      enumerable: true,
      get: () => currentSnapshot
    }
  })

  async function flushMicrotasks(rounds = 8) {
    for (let i = 0; i < rounds; i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    await waitForNimiSessionIdle()
  }

  async function connectAccount(override?: {
    accountId?: string
    displayName?: string
    handle?: string
    viewKey?: string
    scopeViewKey?: string
    identityViewKey?: string
    stableViewKey?: string
    emitScopeChange?: boolean
    runtimeOverride?: FakeRuntimeBackend
  }) {
    if (override?.accountId) currentAccountId = override.accountId
    if (override?.displayName) currentDisplayName = override.displayName
    if (override?.handle) currentHandle = override.handle
    const activeRuntime = override?.runtimeOverride ?? runtime
    const baseKey = override?.viewKey ?? `vk-${currentAccountId}`
    const scopeViewKey = override?.scopeViewKey ?? baseKey
    const identityViewKey = override?.identityViewKey ?? baseKey
    const stableViewKey = override?.stableViewKey ?? baseKey
    currentAbort = new AbortController()
    currentScope = activeRuntime.createScope({
      viewKey: scopeViewKey,
      abortController: currentAbort
    })
    for (const [id, slot] of Object.entries(defaultSlots)) {
      if (READY_POSTURES.has(slot.posture) && !slot.ready) {
        defaultSlots[id] = Object.freeze({ ...slot, ready: true })
      }
    }
    currentSnapshot = {
      identity: {
        status: 'signed-in',
        viewKey: identityViewKey,
        signal: currentAbort.signal,
        user: {
          accountId: currentAccountId,
          displayName: currentDisplayName,
          handle: currentHandle
        }
      },
      runtime: { status: 'connected', scope: currentScope },
      busy: 'none',
      issue: null,
      view: { viewKey: stableViewKey, scope: currentScope },
      revoked: false,
      webView: null,
      pendingRevocation: false
    }
    if (override?.emitScopeChange !== false) {
      et.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: {
            scope: currentScope,
            viewKey: stableViewKey,
            retained: false,
            reason: 'connected' satisfies NimiScopeChangeReason
          }
        })
      )
      et.dispatchEvent(
        new CustomEvent('nimi:state-change', { detail: { snapshot: currentSnapshot } })
      )
    }
    await flushMicrotasks()
    return currentScope
  }

  async function emitReady() {
    et.dispatchEvent(
      new CustomEvent('nimi:ready', {
        detail: { shell, snapshot: currentSnapshot }
      })
    )
    await flushMicrotasks()
  }

  async function triggerRetainedTransientDisconnect() {
    const viewKey = currentSnapshot.view!.viewKey
    currentAbort?.abort(new Error('transient disconnect'))
    currentScope = null
    // Real <nimi-shell>@0.28 keeps editable slot postures but sets ready: false on retained disconnect!
    for (const [id, slot] of Object.entries(defaultSlots)) {
      if (slot.ready) {
        defaultSlots[id] = Object.freeze({ ...slot, ready: false })
      }
    }
    // Real <nimi-shell> keeps identity signed-in & view non-null during retained disconnect!
    currentSnapshot = {
      ...currentSnapshot,
      runtime: { status: 'disconnected' },
      view: { viewKey, scope: null },
      revoked: false,
      webView: null,
      pendingRevocation: false
    }
    et.dispatchEvent(
      new CustomEvent('nimi:disconnected', { detail: { manual: false, retained: true } })
    )
    // Followed immediately by nimi:scope-change({ scope: null, viewKey, retained: true, reason: 'transient-disconnect' })!
    et.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: {
          scope: null,
          viewKey,
          retained: true,
          reason: 'transient-disconnect' satisfies NimiScopeChangeReason
        }
      })
    )
    et.dispatchEvent(
      new CustomEvent('nimi:state-change', { detail: { snapshot: currentSnapshot } })
    )
    await flushMicrotasks()
  }

  async function manualDisconnect() {
    currentAbort?.abort(new Error('manual disconnect'))
    currentScope = null
    currentSnapshot = {
      ...currentSnapshot,
      runtime: { status: 'disconnected', reason: 'manual-disconnect' },
      view: null,
      revoked: false,
      webView: null,
      pendingRevocation: false
    }
    et.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: {
          scope: null,
          viewKey: null,
          retained: false,
          reason: 'manual-disconnect' satisfies NimiScopeChangeReason
        }
      })
    )
    et.dispatchEvent(
      new CustomEvent('nimi:disconnected', { detail: { manual: true, retained: false } })
    )
    et.dispatchEvent(
      new CustomEvent('nimi:state-change', { detail: { snapshot: currentSnapshot } })
    )
    await flushMicrotasks()
  }

  async function triggerCrossAccountViewKeyChange(nextViewKey: string) {
    currentAbort?.abort(new Error('session changed'))
    currentScope = null
    currentSnapshot = {
      ...currentSnapshot,
      runtime: { status: 'disconnected' },
      view: { viewKey: nextViewKey, scope: null },
      revoked: false,
      webView: null,
      pendingRevocation: false
    }
    et.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: {
          scope: null,
          viewKey: nextViewKey,
          retained: false,
          reason: 'session-changed' satisfies NimiScopeChangeReason
        }
      })
    )
    et.dispatchEvent(
      new CustomEvent('nimi:state-change', { detail: { snapshot: currentSnapshot } })
    )
    await flushMicrotasks()
  }

  async function signOut() {
    currentAbort?.abort(new Error('signed out'))
    currentScope = null
    currentSnapshot = {
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected', reason: 'signed-out' },
      busy: 'none',
      issue: null,
      view: null,
      revoked: false,
      webView: null,
      pendingRevocation: false
    }
    et.dispatchEvent(
      new CustomEvent('nimi:disconnected', { detail: { manual: true, retained: false } })
    )
    et.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: {
          scope: null,
          viewKey: null,
          retained: false,
          reason: 'signed-out' satisfies NimiScopeChangeReason
        }
      })
    )
    et.dispatchEvent(
      new CustomEvent('nimi:state-change', { detail: { snapshot: currentSnapshot } })
    )
    await flushMicrotasks()
  }

  async function explicitSignOutStateOnly() {
    currentAbort?.abort(new Error('signed out'))
    currentScope = null
    currentSnapshot = {
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected', reason: 'signed-out' },
      busy: 'none',
      issue: null,
      view: null,
      revoked: false,
      webView: null,
      pendingRevocation: false
    }
    et.dispatchEvent(
      new CustomEvent('nimi:state-change', { detail: { snapshot: currentSnapshot } })
    )
    await flushMicrotasks()
  }

  async function updateAdmission(revoked: boolean) {
    currentAbort?.abort()
    currentScope = null
    currentSnapshot = {
      ...currentSnapshot,
      runtime: { status: 'disconnected' },
      view: null,
      revoked
    }
    et.dispatchEvent(
      new CustomEvent('nimi:state-change', { detail: { snapshot: currentSnapshot } })
    )
    await flushMicrotasks()
  }

  async function revoke(reasonCode = 'DEVICE_REVOKED') {
    currentAbort?.abort(new Error(reasonCode))
    currentScope = null
    currentSnapshot = {
      ...currentSnapshot,
      runtime: { status: 'disconnected' },
      view: null,
      revoked: true,
      webView: null,
      pendingRevocation: false
    }
    et.dispatchEvent(new CustomEvent('nimi:revoked', { detail: { reasonCode } }))
    et.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: {
          scope: null,
          viewKey: null,
          retained: false,
          reason: 'revoked' satisfies NimiScopeChangeReason
        }
      })
    )
    et.dispatchEvent(
      new CustomEvent('nimi:state-change', { detail: { snapshot: currentSnapshot } })
    )
    await flushMicrotasks()
  }

  return {
    shell,
    runtime,
    requireRuntimeSpy,
    refreshSlotSpy,
    openCenterSpy,
    connectAccount,
    emitReady,
    triggerRetainedTransientDisconnect,
    manualDisconnect,
    triggerCrossAccountViewKeyChange,
    signOut,
    explicitSignOutStateOnly,
    updateAdmission,
    revoke,
    flushMicrotasks
  }
}
