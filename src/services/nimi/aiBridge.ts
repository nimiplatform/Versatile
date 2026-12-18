import type { NimiResponseFormat } from '@nimiplatform/sdk/ai'
import type { NimiJsonObject, NimiUsage } from '@nimiplatform/sdk/contracts'
import type { NimiLocalAppTextMessage, NimiLocalAppTextTurnInput } from '@nimiplatform/sdk/app'
import type { NimiShellSlotState } from '@nimiplatform/app-shell'
import { FEATURES } from '../../config/ai'
import {
  requireRuntimeScope,
  getSlotState,
  getSessionAbortSignal,
  isNimiConnectionRequiredError,
  type VersatileSlotId
} from './nimiSession'

const READY_SLOT_POSTURES = new Set(['local-configured', 'cloud-configured', 'external-configured'])

/**
 * Exact `@nimiplatform/app-shell` slot posture classification.
 * Ready postures are strictly `local-configured`, `cloud-configured`, or
 * `external-configured`; unset (`not-configured` / `source === 'unset'`) and
 * unavailable (`local-unavailable`, `cloud-unavailable`, `external-unavailable`,
 * `unavailable`) all return false.
 */
export function isNimiSlotReady(slotState: NimiShellSlotState | null | undefined): boolean {
  if (!slotState) return false
  return slotState.source !== 'unset' && READY_SLOT_POSTURES.has(slotState.posture)
}

export type NimiTextSlotId = 'writing' | 'planning' | 'review'

export interface NimiTextGenerationOptions {
  feature?: string
  role?: string
  slotId?: NimiTextSlotId
  temperature?: number
  maxTokens?: number
  topP?: number
  stop?: string | string[]
  signal?: AbortSignal
  responseFormat?: NimiResponseFormat
  onChunk?: (delta: string, full: string) => void
  silent?: boolean
}

export interface NimiTextGenerationResult {
  text: string
  slotId: NimiTextSlotId
  finishReason: 'stop' | 'length' | 'tool-calls' | 'content-filter'
  usage: { promptTokens: number; completionTokens: number; totalTokens: number } | null
  traceId: string
}

export interface NimiEmbeddingResult {
  vectors: (Float32Array | null)[]
  spaceId: string | null
  usage: NimiUsage | null
}

/**
 * Deterministic mapping from Versatile feature/role semantics to declared `ai_slots`
 * in `nimi.app.yaml` (`writing`, `planning`, `review`).
 */
export function resolveNimiSlotForTask(feature?: string, role?: string): NimiTextSlotId {
  if (role === 'critic' || role === 'editor') return 'review'
  if (role === 'director' || role === 'utility') return 'planning'
  if (role === 'writer' || role === 'prose') return 'writing'

  switch (feature) {
    case FEATURES.POLISH:
    case FEATURES.SHAPE_ANALYSIS:
      return 'review'
    case FEATURES.SPARK:
    case FEATURES.WORLDBUILDING:
    case FEATURES.COMPACTION:
    case FEATURES.NETWORK:
    case FEATURES.TAGGING:
      return 'planning'
    case FEATURES.STORY_GENERATION:
    case FEATURES.CONTENT:
    case FEATURES.CHARACTER_CHAT:
    case FEATURES.POV_WRITING:
    case FEATURES.BLURB:
    default:
      return 'writing'
  }
}

function featureLabelForPrompt(feature?: string, slotId?: VersatileSlotId): string {
  switch (slotId) {
    case 'writing':
      return 'AI 正文写作'
    case 'planning':
      return 'AI 情节规划与结构分析'
    case 'review':
      return 'AI 审校与一致性检查'
    case 'embedding':
      return 'AI 语义检索'
    case 'decision':
      return 'AI 选项概率评估'
    default:
      return feature ? `AI 功能 (${feature})` : 'AI 创作功能'
  }
}

function normalizeStop(stop?: string | string[]): readonly string[] | undefined {
  if (!stop) return undefined
  const arr = (Array.isArray(stop) ? stop : [stop]).filter(
    (s) => typeof s === 'string' && s.length > 0
  )
  return arr.length > 0 ? arr : undefined
}

function normalizeUsage(usage?: NimiUsage): {
  promptTokens: number
  completionTokens: number
  totalTokens: number
} | null {
  if (!usage) return null
  const promptTokens = Number(usage.promptTokens ?? 0)
  const completionTokens = Number(usage.completionTokens ?? 0)
  const totalTokens = Number(usage.totalTokens ?? promptTokens + completionTokens)
  return { promptTokens, completionTokens, totalTokens }
}

/**
 * Execute a text turn (streaming or non-streaming, plain or structured JSON)
 * exclusively through Nimi Runtime `scope.client.ai.text.streamTurn`.
 *
 * - Gates on `requireNimiRuntime({ feature, action: 'ai', slotId })`.
 * - Preserves `AbortSignal` cancellation via `stream.cancel()`.
 * - Enforces explicit terminal states (`completed` / `failed`); NEVER treats truncated
 *   or dropped streams as successful, NEVER auto-retries paid calls, and NEVER
 *   auto-switches providers behind the user's back.
 */
function combineAbortSignals(signals: Array<AbortSignal | undefined>): {
  signal: AbortSignal
  cleanup: () => void
} {
  const controller = new AbortController()
  const active = signals.filter((s): s is AbortSignal => Boolean(s))
  const listeners: Array<() => void> = []

  for (const s of active) {
    if (s.aborted) {
      controller.abort(s.reason ?? new DOMException('AI request aborted', 'AbortError'))
      return { signal: controller.signal, cleanup: () => {} }
    }
  }

  for (const s of active) {
    const onAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort(s.reason ?? new DOMException('AI request aborted', 'AbortError'))
      }
    }
    s.addEventListener('abort', onAbort, { once: true })
    listeners.push(() => s.removeEventListener('abort', onAbort))
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      for (const off of listeners) off()
    }
  }
}

export async function nimiExecuteTextTurn(
  prompt: string,
  systemPrompt: string,
  options: NimiTextGenerationOptions = {}
): Promise<NimiTextGenerationResult> {
  const sessionSignal = getSessionAbortSignal()
  if (options.signal?.aborted || sessionSignal.aborted) {
    throw (
      options.signal?.reason ??
      sessionSignal.reason ??
      new DOMException('AI generation aborted', 'AbortError')
    )
  }

  const slotId = options.slotId ?? resolveNimiSlotForTask(options.feature, options.role)
  const scope = await requireRuntimeScope({
    feature: featureLabelForPrompt(options.feature, slotId),
    action: 'ai',
    slotId,
    silent: options.silent,
    signal: options.signal
  })

  if (options.signal?.aborted || scope.signal.aborted || sessionSignal.aborted) {
    throw (
      options.signal?.reason ??
      sessionSignal.reason ??
      new DOMException('AI generation aborted', 'AbortError')
    )
  }

  const messages: NimiLocalAppTextMessage[] = []
  if (systemPrompt && systemPrompt.trim().length > 0) {
    messages.push({ role: 'system', text: systemPrompt })
  }
  messages.push({ role: 'user', text: prompt })

  const stop = normalizeStop(options.stop)
  const input: NimiLocalAppTextTurnInput = {
    selection: { slotId },
    messages,
    ...(options.responseFormat ? { responseFormat: options.responseFormat } : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(options.maxTokens !== undefined
      ? { maxTokens: Math.max(1, Math.floor(options.maxTokens)) }
      : {}),
    ...(options.topP !== undefined ? { topP: options.topP } : {}),
    ...(stop ? { stop } : {})
  }

  const stream = await scope.client.ai.text.streamTurn(input)

  let aborted = false
  const onAbort = () => {
    aborted = true
    void stream.cancel().catch(() => {})
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })
  scope.signal.addEventListener('abort', onAbort, { once: true })
  sessionSignal.addEventListener('abort', onAbort, { once: true })

  let fullText = ''
  let completed = false
  let finishReason: NimiTextGenerationResult['finishReason'] = 'stop'
  let usage: NimiTextGenerationResult['usage'] = null
  let traceId = ''

  try {
    for await (const event of stream) {
      if (aborted || options.signal?.aborted || scope.signal.aborted || sessionSignal.aborted) {
        throw (
          options.signal?.reason ??
          sessionSignal.reason ??
          new DOMException('AI generation aborted', 'AbortError')
        )
      }

      if (event.type === 'delta') {
        traceId = event.traceId || traceId
        fullText += event.text
        options.onChunk?.(event.text, fullText)
      } else if (event.type === 'completed') {
        traceId = event.traceId || traceId
        completed = true
        finishReason = event.finishReason
        usage = normalizeUsage(event.usage)
      } else if (event.type === 'failed') {
        const detail = event.actionHint
          ? `${event.reasonCode}: ${event.actionHint}`
          : event.reasonCode
        const err = new Error(
          `Nimi AI generation failed (${detail || 'unknown error'})`
        ) as Error & {
          reasonCode?: string
          actionHint?: string
          interruption?: unknown
        }
        err.reasonCode = event.reasonCode
        err.actionHint = event.actionHint
        err.interruption = event.interruption
        throw err
      }
    }

    if (aborted || options.signal?.aborted || scope.signal.aborted || sessionSignal.aborted) {
      throw (
        options.signal?.reason ??
        sessionSignal.reason ??
        new DOMException('AI generation aborted', 'AbortError')
      )
    }

    if (!completed) {
      throw new Error(
        'Nimi AI stream ended without a terminal completion event; partial output was not committed.'
      )
    }

    if (finishReason === 'content-filter') {
      throw new Error('Nimi AI refused to complete this request due to content safety filtering.')
    }

    return {
      text: fullText,
      slotId,
      finishReason,
      usage,
      traceId
    }
  } finally {
    options.signal?.removeEventListener('abort', onAbort)
    scope.signal.removeEventListener('abort', onAbort)
    sessionSignal.removeEventListener('abort', onAbort)
  }
}

/**
 * Build an explicit `json-schema` or `json-object` response format for Nimi text turns.
 */
export function buildNimiStructuredFormat(
  schema?: Record<string, unknown>,
  schemaName?: string
): NimiResponseFormat {
  if (schema && typeof schema === 'object') {
    return {
      type: 'json-schema',
      name: schemaName || 'structured_output',
      schema: schema as NimiJsonObject
    }
  }
  return { type: 'json-object' }
}

/**
 * Route vector embeddings through Nimi Runtime `scope.client.ai.scenario.execute({ type: 'text-embed' })`
 * on the optional `embedding` slot (`required: false`).
 *
 * Defaults to silent degradation (`silent: true`) so background RAG/context retrieval and
 * post-generation indexing never interrupt active writing with an unsolicited Nimi Center drawer
 * when the optional `embedding` slot is unconfigured or unavailable.
 */
export async function nimiExecuteEmbeddings(
  inputs: string[],
  options: {
    purpose?: 'retrieval-document' | 'retrieval-query'
    signal?: AbortSignal
    silent?: boolean
  } = {}
): Promise<NimiEmbeddingResult> {
  if (inputs.length === 0) {
    return { vectors: [], spaceId: null, usage: null }
  }
  if (options.signal?.aborted) {
    throw options.signal.reason ?? new DOMException('Embedding request aborted', 'AbortError')
  }

  const silent = options.silent !== false
  const slotState = getSlotState('embedding')
  if (silent && !isNimiSlotReady(slotState)) {
    return { vectors: inputs.map(() => null), spaceId: null, usage: null }
  }

  let scope
  try {
    scope = await requireRuntimeScope({
      feature: featureLabelForPrompt(undefined, 'embedding'),
      action: 'ai',
      slotId: 'embedding',
      silent,
      signal: options.signal
    })
  } catch (err) {
    // Optional embedding slot: when called silently/passively (background retrieval/indexing),
    // degrade gracefully to lexical/entity search without interrupting the user.
    if (silent && isNimiConnectionRequiredError(err)) {
      return { vectors: inputs.map(() => null), spaceId: null, usage: null }
    }
    throw err
  }

  const sessionSignal = getSessionAbortSignal()
  const { signal: combinedSignal, cleanup } = combineAbortSignals([
    options.signal,
    scope.signal,
    sessionSignal
  ])
  try {
    const result = await scope.client.ai.scenario.execute(
      {
        type: 'text-embed',
        inputs,
        ...(options.purpose ? { purpose: options.purpose } : {})
      },
      {
        selection: { slotId: 'embedding' },
        signal: combinedSignal,
        timeoutMs: 120_000
      }
    )

    if (result.output.type !== 'text-embed') {
      throw new Error(`Unexpected Nimi scenario output for text-embed: ${result.output.type}`)
    }

    return {
      vectors: result.output.vectors.map((row) => (row ? new Float32Array(row) : null)),
      spaceId: result.output.spaceId || 'default',
      usage: result.output.usage ?? null
    }
  } finally {
    cleanup()
  }
}

/**
 * Conditional capability: option-probability evaluation via `scope.client.ai.scenario.execute({ type: 'text-decide' })`
 * on the optional `decision` slot (`required: false`).
 *
 * - Always checks silently: NEVER pops up Nimi Center on an optional judge probe.
 * - NEVER fakes probabilities: returns `null` cleanly if disconnected, unconfigured,
 *   unsupported by the runtime/model, or if fewer than 2 candidates are supplied.
 */
export async function nimiExecuteChoiceProbabilities(
  prompt: string,
  systemPrompt: string,
  choices: string[],
  options: { signal?: AbortSignal } = {}
): Promise<Record<string, number> | null> {
  if (!Array.isArray(choices) || choices.length < 2) return null
  if (options.signal?.aborted) {
    throw options.signal.reason ?? new DOMException('Decision evaluation aborted', 'AbortError')
  }

  // Check optional `decision` slot silently — do not prompt or fake results if unconfigured or unavailable.
  const slotState = getSlotState('decision')
  if (slotState && !isNimiSlotReady(slotState)) {
    return null
  }

  let scope
  try {
    scope = await requireRuntimeScope({
      feature: featureLabelForPrompt(undefined, 'decision'),
      action: 'ai',
      slotId: 'decision',
      silent: true,
      signal: options.signal
    })
  } catch (err) {
    if (isNimiConnectionRequiredError(err)) return null
    throw err
  }

  const sessionSignal = getSessionAbortSignal()
  const { signal: combinedSignal, cleanup } = combineAbortSignals([
    options.signal,
    scope.signal,
    sessionSignal
  ])
  try {
    const stateText = systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt
    const result = await scope.client.ai.scenario.execute(
      {
        type: 'text-decide',
        state: { text: stateText },
        questions: [
          {
            id: 'choice',
            instructions: { text: 'Choose the best matching option.' },
            kind: 'choice',
            candidates: choices.map((c) => ({ id: c, description: { text: c } }))
          }
        ]
      },
      {
        selection: { slotId: 'decision' },
        signal: combinedSignal,
        timeoutMs: 60_000
      }
    )

    if (result.output.type !== 'text-decide') return null
    const answer = result.output.answers.find(
      (a) => a.questionId === 'choice' && a.kind === 'choice'
    )
    if (!answer || answer.kind !== 'choice') return null

    const probs: Record<string, number> = {}
    for (const entry of answer.probabilities) {
      probs[entry.candidateId] = entry.probability
    }
    return Object.keys(probs).length > 0 ? probs : null
  } catch (err) {
    if (options.signal?.aborted || sessionSignal.aborted) throw err
    // Conditional capability: degrade explicitly to `null` rather than faking probabilities.
    console.warn('[nimi/aiBridge] Optional text-decide unavailable; degrading cleanly:', err)
    return null
  } finally {
    cleanup()
  }
}
