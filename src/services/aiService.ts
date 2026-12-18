import { FEATURES } from '../config/ai'
import { type RoleName } from '../config/roles'
import { sanitizeJson, repairTruncatedJson } from './ai/aiHelpers'
import { estimateTokens } from './ai/contextBudget'
import {
  resolveMaxTokens,
  checkInputBudget,
  estimateSchemaOverhead,
  getContextWindow
} from './ai/modelBudget'
import { TokenLimitError, InputBudgetExceededError } from './ai/tokenLimitError'
import { FALLBACK_CONTEXT_WINDOW } from '../config/generationLimits'
import { recordObservedUsage, recordFeatureTokens } from './ai/tokenCalibration'
import * as ollamaProvider from './providers/ollama'
import { useCostTrackingStore } from '../stores/costTrackingStore'
import { appendGenerationCall } from './db-generation-ledger'
import { computeCost } from '../config/modelPricing'
import { providerBudget, SessionBudget, SessionBudgetExceededError } from './aiProviderBudget'
import { latencyBudget } from './latencyBudget'
import {
  createSemaphore,
  resetSemaphores,
  PROVIDER_CONCURRENCY,
  slotFor,
  foregroundSlot
} from './providerGate'
import * as aiResponseCache from './aiResponseCache'
import {
  guardPrompt,
  guardStructuredOutput,
  recordProviderFailure
} from '../guardrails/integration/aiGuardrails'
import {
  buildNimiStructuredFormat,
  nimiExecuteChoiceProbabilities,
  nimiExecuteTextTurn,
  resolveNimiSlotForTask,
  type NimiTextSlotId
} from './nimi/aiBridge'
import { isNimiConnectionRequiredError, isNimiConnected, getSlotState } from './nimi/nimiSession'

export interface TokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export interface AiGenerateOptions {
  feature?: string
  phase?: string
  provider?: string
  model?: string
  slotId?: NimiTextSlotId
  temperature?: number
  maxTokens?: number
  stop?: string | string[]
  signal?: AbortSignal
  timeout?: number
  repeatPenalty?: number
  repeatLastN?: number
  topP?: number
  minP?: number
  idleTimeout?: number
  firstTokenTimeout?: number
  onToken?: (chunk: string, full: string) => void
  maxRetries?: number
  retryDelay?: number
  complexity?: string
  workspaceType?: string
  role?: RoleName | 'prose'
  background?: boolean
  schema?: Record<string, unknown>
  schemaName?: string
  sessionBudget?: SessionBudget | null
  ledger?: {
    projectId?: string | number | null
    runId?: string | null
    checkpointId?: string | null
    chapterId?: string | number | null
    sceneId?: string | number | null
    step?: string | null
  }
}

const RETRYABLE_ERROR_PATTERNS = [
  /(?:timeout|timed\s*out)/i,
  /rate limit/i,
  /429/i,
  /5\d{2}/i,
  /too many requests/i,
  /service unavailable/i,
  /internal server error/i,
  /bad gateway/i,
  /econnrefused/i,
  /econnreset/i,
  /etimedout/i,
  /network/i,
  /socket/i
]

export function isRetryable(error: unknown): boolean {
  if (isNimiConnectionRequiredError(error)) return false
  if (error instanceof TokenLimitError) return error.retryable !== false
  const message = (error as Record<string, unknown>)?.message || ''
  return RETRYABLE_ERROR_PATTERNS.some((p) => p.test(String(message)))
}

const IDEMPOTENCY_TTL_MS = 60_000

interface IdempotencyEntry {
  createdAt: number
  promise: Promise<string>
}

export class IdempotencyTracker {
  private _inFlight = new Map<string, IdempotencyEntry>()

  private async _hashKey(
    provider: string,
    model: string,
    temperature: number | undefined,
    feature: string,
    systemPrompt: string,
    prompt: string
  ): Promise<string> {
    const encoder = new TextEncoder()
    const data = encoder.encode(
      JSON.stringify({ provider, model, temperature, feature, systemPrompt, prompt })
    )
    const hashBuffer = await crypto.subtle.digest('SHA-256', data)
    const hashArray = Array.from(new Uint8Array(hashBuffer))
    return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('')
  }

  async dedup(
    provider: string,
    model: string,
    temperature: number | undefined,
    feature: string,
    systemPrompt: string,
    prompt: string,
    factory: () => Promise<string>
  ): Promise<string> {
    const key = await this._hashKey(provider, model, temperature, feature, systemPrompt, prompt)

    const existing = this._inFlight.get(key)
    if (existing) {
      return existing.promise
    }

    const entry: IdempotencyEntry = {
      createdAt: Date.now(),
      promise: factory().finally(() => {
        this._inFlight.delete(key)
      })
    }
    this._inFlight.set(key, entry)

    return entry.promise
  }

  _cleanup(): void {
    const cutoff = Date.now() - IDEMPOTENCY_TTL_MS
    for (const [key, entry] of this._inFlight) {
      if (entry.createdAt < cutoff) this._inFlight.delete(key)
    }
  }

  get size(): number {
    return this._inFlight.size
  }
}

export const idempotencyTracker = new IdempotencyTracker()

export { createSemaphore, PROVIDER_CONCURRENCY, resetSemaphores as __resetSemaphores }

const NIMI_PROVIDER_TAG = 'nimi'

/**
 * Resolve the declared Nimi AI slot for a Versatile feature/role.
 * Nimi Center owns actual model selection; Versatile never hardcodes providers or API keys.
 */
export function resolveFeatureConfig(feature: string): { provider: string; model: string | null } {
  const slotId = resolveNimiSlotForTask(feature)
  const slot = getSlotState(slotId)
  return {
    provider: NIMI_PROVIDER_TAG,
    model: slot?.modelName || slotId
  }
}

export function getConfiguredModel(feature: string): string | null {
  return resolveFeatureConfig(feature).model
}

export function getConfiguredProvider(feature: string): string {
  return resolveFeatureConfig(feature).provider
}

export function resolveOptimalConfig(
  feature: string,
  options: AiGenerateOptions = {}
): { provider: string; model: string | null } {
  const slotId = options.slotId ?? resolveNimiSlotForTask(feature, options.role)
  const slot = getSlotState(slotId)
  return {
    provider: NIMI_PROVIDER_TAG,
    model: slot?.modelName || slotId
  }
}

function prepareBudget(
  modelLabel: string,
  systemPrompt: string,
  prompt: string,
  explicitMaxTokens?: number,
  feature?: string,
  schemaOverhead?: number
): { inputTokens: number; maxTokens: number } {
  const inputTokens = estimateTokens(systemPrompt) + estimateTokens(prompt)
  const contextWindow = getContextWindow(modelLabel) ?? FALLBACK_CONTEXT_WINDOW
  const sanityCap = contextWindow * 2
  if (inputTokens > sanityCap) {
    throw new InputBudgetExceededError(
      `[aiService] ${modelLabel}: input is ${inputTokens} tokens, exceeds sanity cap of ${sanityCap}`,
      modelLabel,
      inputTokens,
      sanityCap
    )
  }
  checkInputBudget(modelLabel, inputTokens)
  if (feature) recordFeatureTokens(feature, inputTokens)
  return {
    inputTokens,
    maxTokens: resolveMaxTokens(modelLabel, inputTokens, explicitMaxTokens, schemaOverhead)
  }
}

function recordLedgerAndUsage(
  slotId: string,
  modelLabel: string,
  feature: string,
  options: AiGenerateOptions,
  durationMs: number,
  estimatedInputTokens: number,
  usage: TokenUsage | null,
  status: 'succeeded' | 'failed',
  cacheHit: boolean,
  error?: unknown
): void {
  if (status === 'succeeded' && usage) {
    recordObservedUsage(modelLabel, estimatedInputTokens, usage.promptTokens)
    const cost = computeCost(modelLabel, usage)
    try {
      useCostTrackingStore().logCost(
        {
          model: modelLabel,
          provider: `${NIMI_PROVIDER_TAG}:${slotId}`,
          feature,
          phase: options.phase,
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          totalTokens: usage.totalTokens,
          cost
        },
        {
          projectId: options.ledger?.projectId ?? null,
          runId: options.ledger?.runId ?? null,
          checkpointId: options.ledger?.checkpointId ?? null,
          chapterId: options.ledger?.chapterId ?? null,
          sceneId: options.ledger?.sceneId ?? null,
          step: options.ledger?.step ?? null,
          cacheHit,
          cacheState: 'known',
          status: 'succeeded',
          durationMs
        }
      )
    } catch {
      // Pinia may be absent in isolated service unit tests
    }
    providerBudget.record(NIMI_PROVIDER_TAG, usage.promptTokens + usage.completionTokens, cost)
    if (options.sessionBudget) {
      options.sessionBudget.record(
        NIMI_PROVIDER_TAG,
        usage.promptTokens + usage.completionTokens,
        cost
      )
    }
    return
  }

  void appendGenerationCall({
    projectId: options.ledger?.projectId ?? null,
    runId: options.ledger?.runId ?? null,
    checkpointId: options.ledger?.checkpointId ?? null,
    chapterId: options.ledger?.chapterId ?? null,
    sceneId: options.ledger?.sceneId ?? null,
    step: options.ledger?.step ?? null,
    provider: `${NIMI_PROVIDER_TAG}:${slotId}`,
    model: modelLabel,
    feature: feature ?? null,
    phase: options.phase ?? null,
    tokensState: 'unknown',
    costState: 'unknown',
    cacheState: cacheHit ? 'known' : 'unknown',
    cacheHit,
    status,
    durationMs,
    ...(error ? { error: error instanceof Error ? error.message : String(error) } : {}),
    timestamp: Date.now()
  }).catch(() => {})
}

/**
 * Generate text through Nimi Runtime (`scope.client.ai.text.streamTurn`).
 * No upstream direct provider keys, no auto-provider-switching fallback chains,
 * and no automatic retries of paid calls.
 */
export async function aiGenerate(
  prompt: string,
  systemPrompt: string,
  options: AiGenerateOptions = {}
): Promise<string> {
  const feature = options.feature || FEATURES.CONTENT
  const slotId = options.slotId ?? resolveNimiSlotForTask(feature, options.role)
  const modelLabel = getSlotState(slotId)?.modelName || slotId

  const cacheHit = await aiResponseCache.lookup(
    NIMI_PROVIDER_TAG,
    `${slotId}:${modelLabel}`,
    options.temperature,
    feature,
    systemPrompt,
    prompt
  )
  if (cacheHit) {
    recordLedgerAndUsage(slotId, modelLabel, feature, options, 0, 0, null, 'succeeded', true)
    return cacheHit
  }

  guardPrompt({
    prompt,
    systemPrompt,
    provider: NIMI_PROVIDER_TAG,
    feature,
    entryPoint: 'aiService.aiGenerate'
  })

  return idempotencyTracker.dedup(
    NIMI_PROVIDER_TAG,
    `${slotId}:${modelLabel}`,
    options.temperature,
    feature,
    systemPrompt,
    prompt,
    async () => {
      if (options.sessionBudget) {
        const sCheck = options.sessionBudget.check()
        if (!sCheck.allowed) throw new SessionBudgetExceededError(sCheck.reason)
      }
      providerBudget.check(NIMI_PROVIDER_TAG)

      const schemaOverhead = estimateSchemaOverhead(options.schema)
      const budget = prepareBudget(
        modelLabel,
        systemPrompt,
        prompt,
        options.maxTokens,
        feature,
        schemaOverhead
      )
      const start = performance.now()

      const gate = options.background
        ? slotFor(NIMI_PROVIDER_TAG)
        : foregroundSlot(NIMI_PROVIDER_TAG)

      try {
        const result = await gate(() =>
          latencyBudget.wrap(feature, () =>
            nimiExecuteTextTurn(prompt, systemPrompt, {
              feature,
              role: options.role,
              slotId,
              temperature: options.temperature,
              maxTokens: budget.maxTokens,
              topP: options.topP,
              stop: options.stop,
              signal: options.signal,
              onChunk: options.onToken
            })
          )()
        )

        const durationMs = performance.now() - start
        recordLedgerAndUsage(
          slotId,
          modelLabel,
          feature,
          options,
          durationMs,
          budget.inputTokens,
          result.usage,
          'succeeded',
          false
        )

        aiResponseCache
          .store(
            NIMI_PROVIDER_TAG,
            `${slotId}:${modelLabel}`,
            options.temperature,
            feature,
            systemPrompt,
            prompt,
            result.text
          )
          .catch(() => {})

        return result.text
      } catch (error) {
        const durationMs = performance.now() - start
        if (!isNimiConnectionRequiredError(error)) {
          recordProviderFailure(NIMI_PROVIDER_TAG, error)
          recordLedgerAndUsage(
            slotId,
            modelLabel,
            feature,
            options,
            durationMs,
            budget.inputTokens,
            null,
            'failed',
            false,
            error
          )
        }
        throw error
      }
    }
  )
}

/**
 * Stream text through Nimi Runtime (`scope.client.ai.text.streamTurn`).
 * Preserves live token chunks, AbortSignal cancellation, and explicit terminal errors.
 */
export async function aiStream(
  prompt: string,
  systemPrompt: string,
  onChunk?: ((delta: string, full: string) => void) | null,
  options: AiGenerateOptions = {}
): Promise<string> {
  const feature = options.feature || FEATURES.CONTENT
  const slotId = options.slotId ?? resolveNimiSlotForTask(feature, options.role)
  const modelLabel = getSlotState(slotId)?.modelName || slotId

  guardPrompt({
    prompt,
    systemPrompt,
    provider: NIMI_PROVIDER_TAG,
    feature,
    entryPoint: 'aiService.aiStream'
  })

  if (options.sessionBudget) {
    const sCheck = options.sessionBudget.check()
    if (!sCheck.allowed) throw new SessionBudgetExceededError(sCheck.reason)
  }
  providerBudget.check(NIMI_PROVIDER_TAG)

  const budget = prepareBudget(modelLabel, systemPrompt, prompt, options.maxTokens, feature)
  const start = performance.now()

  const gate = options.background ? slotFor(NIMI_PROVIDER_TAG) : foregroundSlot(NIMI_PROVIDER_TAG)

  try {
    const result = await gate(() =>
      latencyBudget.wrap(feature, () =>
        nimiExecuteTextTurn(prompt, systemPrompt, {
          feature,
          role: options.role,
          slotId,
          temperature: options.temperature,
          maxTokens: budget.maxTokens,
          topP: options.topP,
          stop: options.stop,
          signal: options.signal,
          onChunk: onChunk ?? options.onToken
        })
      )()
    )

    const durationMs = performance.now() - start
    recordLedgerAndUsage(
      slotId,
      modelLabel,
      feature,
      options,
      durationMs,
      budget.inputTokens,
      result.usage,
      'succeeded',
      false
    )
    return result.text
  } catch (error) {
    const durationMs = performance.now() - start
    if (!isNimiConnectionRequiredError(error)) {
      recordProviderFailure(NIMI_PROVIDER_TAG, error)
      recordLedgerAndUsage(
        slotId,
        modelLabel,
        feature,
        options,
        durationMs,
        budget.inputTokens,
        null,
        'failed',
        false,
        error
      )
    }
    throw error
  }
}

/**
 * Structured JSON generation routed through Nimi Runtime `scope.client.ai.text.streamTurn`
 * with explicit `responseFormat` (`json-schema` / `json-object`).
 *
 * Never auto-retries on failure and never silently switches providers.
 */
export async function aiGenerateStructured(
  prompt: string,
  systemPrompt: string,
  options: AiGenerateOptions = {}
): Promise<Record<string, unknown>> {
  const feature = options.feature || FEATURES.CONTENT
  const slotId = options.slotId ?? resolveNimiSlotForTask(feature, options.role)
  const modelLabel = getSlotState(slotId)?.modelName || slotId
  const schema = options.schema

  const cacheHit = await aiResponseCache.lookup(
    NIMI_PROVIDER_TAG,
    `${slotId}:${modelLabel}:structured`,
    options.temperature,
    feature,
    systemPrompt,
    prompt
  )
  if (cacheHit) {
    const parsedCached = typeof cacheHit === 'string' ? sanitizeJson(cacheHit) : cacheHit
    if (parsedCached && typeof parsedCached === 'object') {
      recordLedgerAndUsage(slotId, modelLabel, feature, options, 0, 0, null, 'succeeded', true)
      return parsedCached as Record<string, unknown>
    }
  }

  guardPrompt({
    prompt,
    systemPrompt,
    provider: NIMI_PROVIDER_TAG,
    feature,
    entryPoint: 'aiService.aiGenerateStructured'
  })

  if (options.sessionBudget) {
    const sCheck = options.sessionBudget.check()
    if (!sCheck.allowed) throw new SessionBudgetExceededError(sCheck.reason)
  }
  providerBudget.check(NIMI_PROVIDER_TAG)

  const schemaOverhead = estimateSchemaOverhead(schema)
  const budget = prepareBudget(
    modelLabel,
    systemPrompt,
    prompt,
    options.maxTokens,
    feature,
    schemaOverhead
  )
  const start = performance.now()

  const jsonDirective =
    '\n\nRespond with ONLY a single valid JSON object. No prose, no markdown, no code fences.'
  const effectiveSystem = systemPrompt ? systemPrompt + jsonDirective : jsonDirective.trim()

  const gate = options.background ? slotFor(NIMI_PROVIDER_TAG) : foregroundSlot(NIMI_PROVIDER_TAG)

  try {
    const result = await gate(() =>
      latencyBudget.wrap(feature, () =>
        nimiExecuteTextTurn(prompt, effectiveSystem, {
          feature,
          role: options.role,
          slotId,
          temperature: options.temperature,
          maxTokens: budget.maxTokens,
          topP: options.topP,
          signal: options.signal,
          responseFormat: buildNimiStructuredFormat(schema, options.schemaName),
          onChunk: options.onToken
        })
      )()
    )

    const durationMs = performance.now() - start
    let parsed = sanitizeJson(result.text)
    if (!parsed && result.finishReason === 'length' && result.text.trim()) {
      parsed = repairTruncatedJson(result.text)
    }
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('Structured generation failed: Nimi AI model did not return valid JSON.')
    }

    if (schema) {
      guardStructuredOutput({
        data: parsed,
        schema,
        provider: NIMI_PROVIDER_TAG,
        entryPoint: 'aiService.aiGenerateStructured'
      })
    }

    recordLedgerAndUsage(
      slotId,
      modelLabel,
      feature,
      options,
      durationMs,
      budget.inputTokens,
      result.usage,
      'succeeded',
      false
    )

    aiResponseCache
      .store(
        NIMI_PROVIDER_TAG,
        `${slotId}:${modelLabel}:structured`,
        options.temperature,
        feature,
        systemPrompt,
        prompt,
        JSON.stringify(parsed)
      )
      .catch(() => {})

    return parsed
  } catch (error) {
    const durationMs = performance.now() - start
    if (!isNimiConnectionRequiredError(error)) {
      recordProviderFailure(NIMI_PROVIDER_TAG, error)
      recordLedgerAndUsage(
        slotId,
        modelLabel,
        feature,
        options,
        durationMs,
        budget.inputTokens,
        null,
        'failed',
        false,
        error
      )
    }
    throw error
  }
}

export async function aiTestConnection(
  _provider?: string,
  _apiKey?: string,
  _accountId?: string
): Promise<boolean> {
  return isNimiConnected()
}

/**
 * Conditional capability: option-probability evaluation via Nimi `text-decide`
 * on the optional `decision` slot. Degrades cleanly to `null` when unsupported
 * or unconfigured rather than faking results.
 */
export async function aiChoiceProbabilities(
  prompt: string,
  systemPrompt: string,
  choices: string[],
  options: AiGenerateOptions = {}
): Promise<Record<string, number> | null> {
  if (options.sessionBudget && !options.sessionBudget.check().allowed) return null
  return nimiExecuteChoiceProbabilities(prompt, systemPrompt, choices, {
    signal: options.signal
  })
}

export async function aiListModels(): Promise<string[]> {
  const slots = ['writing', 'planning', 'review', 'embedding', 'decision'] as const
  const names = new Set<string>()
  for (const id of slots) {
    const st = getSlotState(id)
    if (st?.modelName) names.add(st.modelName)
  }
  return [...names]
}

export { ollamaProvider }
