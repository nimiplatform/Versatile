import { getBulkCachedEmbeddings, setEmbeddingCacheEntry } from './researchDb'
import { nimiExecuteEmbeddings, isNimiSlotReady } from './nimi/aiBridge'
import { getSlotState, isNimiConnected } from './nimi/nimiSession'

const MAX_CACHE_SIZE = 5000
const MAX_BATCH_SIZE = 64

const embeddingCache = new Map<string, Float32Array>()
let lastKnownSpaceId = 'default'

export function hasMistralKey(): boolean {
  return false
}

function ensureCacheSize(): void {
  if (embeddingCache.size >= MAX_CACHE_SIZE) {
    const halfSize = Math.floor(MAX_CACHE_SIZE / 2)
    const keysToDelete = [...embeddingCache.keys()].slice(0, embeddingCache.size - halfSize)
    for (const key of keysToDelete) {
      embeddingCache.delete(key)
    }
  }
}

async function sha256(text: string): Promise<string> {
  const encoder = new TextEncoder()
  const data = encoder.encode(text)
  const hashBuffer = await crypto.subtle.digest('SHA-256', data)
  const hashArray = Array.from(new Uint8Array(hashBuffer))
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function clearEmbeddingCache(): void {
  embeddingCache.clear()
  lastKnownSpaceId = 'default'
}

export function getEmbeddingCacheSize(): number {
  return embeddingCache.size
}

export function isNimiEmbeddingConfigured(): boolean {
  if (!isNimiConnected()) return false
  return isNimiSlotReady(getSlotState('embedding'))
}

export interface EmbeddingApiResult {
  vectors: (Float32Array | null)[]
  provider: string | null
  model: string | null
  spaceId?: string | null
}

async function embedBatchInternal(
  inputs: string[],
  options: {
    purpose?: 'retrieval-document' | 'retrieval-query'
    signal?: AbortSignal
    silent?: boolean
  } = {}
): Promise<{ vectors: (Float32Array | null)[]; spaceId: string | null }> {
  if (inputs.length === 0) return { vectors: [], spaceId: lastKnownSpaceId }

  const slot = getSlotState('embedding')
  const cacheNamespace = `nimi:${slot?.modelName || lastKnownSpaceId}:`
  const hashes = await Promise.all(inputs.map((t) => sha256(cacheNamespace + t)))
  const results: (Float32Array | null)[] = new Array(inputs.length)
  const uncachedInputs: string[] = []
  const uncachedIndices: number[] = []

  for (let i = 0; i < inputs.length; i++) {
    const cached = embeddingCache.get(hashes[i])
    if (cached !== undefined) {
      results[i] = cached
    } else {
      uncachedInputs.push(inputs[i])
      uncachedIndices.push(i)
    }
  }

  if (uncachedInputs.length > 0) {
    const dexieCached = await getBulkCachedEmbeddings(uncachedIndices.map((idx) => hashes[idx]))
    if (dexieCached.size > 0) {
      const stillUncachedInputs: string[] = []
      const stillUncachedIndices: number[] = []
      for (let i = 0; i < uncachedIndices.length; i++) {
        const hash = hashes[uncachedIndices[i]]
        const dexieEntry = dexieCached.get(hash)
        if (dexieEntry) {
          results[uncachedIndices[i]] = dexieEntry
          embeddingCache.set(hash, dexieEntry)
        } else {
          stillUncachedInputs.push(uncachedInputs[i])
          stillUncachedIndices.push(uncachedIndices[i])
        }
      }
      uncachedInputs.length = 0
      uncachedIndices.length = 0
      uncachedInputs.push(...stillUncachedInputs)
      uncachedIndices.push(...stillUncachedIndices)
    }
  }

  if (uncachedInputs.length === 0) {
    return { vectors: results, spaceId: lastKnownSpaceId }
  }

  // Call Nimi Runtime `scope.client.ai.scenario.execute({ type: 'text-embed' })`
  // Optional capability: default silent=true so background retrieval/indexing never pops Nimi Center
  const apiResult = await nimiExecuteEmbeddings(uncachedInputs, {
    purpose: options.purpose,
    signal: options.signal,
    silent: options.silent ?? true
  })

  if (apiResult.spaceId) {
    lastKnownSpaceId = apiResult.spaceId
  }

  const finalSpacePrefix = `nimi:${apiResult.spaceId || slot?.modelName || lastKnownSpaceId}:`
  const dexieWrites: Promise<void>[] = []

  for (let i = 0; i < apiResult.vectors.length; i++) {
    const embedding = apiResult.vectors[i] ?? null
    const idx = uncachedIndices[i]
    results[idx] = embedding
    if (embedding) {
      const keyHash =
        finalSpacePrefix === cacheNamespace
          ? hashes[idx]
          : await sha256(finalSpacePrefix + uncachedInputs[i])
      embeddingCache.set(keyHash, embedding)
      dexieWrites.push(setEmbeddingCacheEntry(keyHash, embedding))
    }
  }

  ensureCacheSize()
  if (dexieWrites.length > 0) {
    Promise.all(dexieWrites).catch(() => {})
  }

  return { vectors: results, spaceId: apiResult.spaceId }
}

async function embedBatch(
  inputs: string[],
  options: {
    purpose?: 'retrieval-document' | 'retrieval-query'
    signal?: AbortSignal
    silent?: boolean
  } = {}
): Promise<{ vectors: (Float32Array | null)[]; spaceId: string | null }> {
  if (inputs.length <= MAX_BATCH_SIZE) {
    return embedBatchInternal(inputs, options)
  }
  const allVectors: (Float32Array | null)[] = []
  let resolvedSpaceId: string | null = lastKnownSpaceId
  for (let i = 0; i < inputs.length; i += MAX_BATCH_SIZE) {
    const slice = inputs.slice(i, i + MAX_BATCH_SIZE)
    const part = await embedBatchInternal(slice, options)
    allVectors.push(...part.vectors)
    if (part.spaceId) resolvedSpaceId = part.spaceId
  }
  return { vectors: allVectors, spaceId: resolvedSpaceId }
}

export async function getEmbedding(
  text: string,
  options: {
    provider?: string
    model?: string
    purpose?: 'retrieval-document' | 'retrieval-query'
    signal?: AbortSignal
    silent?: boolean
  } = {}
): Promise<Float32Array | null> {
  if (!text || !text.trim()) return null
  const { vectors } = await embedBatch([text], {
    purpose: options.purpose ?? 'retrieval-query',
    signal: options.signal,
    silent: options.silent
  })
  return vectors[0] || null
}

export async function getEmbeddings(
  texts: string[],
  options: {
    provider?: string
    model?: string
    purpose?: 'retrieval-document' | 'retrieval-query'
    signal?: AbortSignal
    silent?: boolean
  } = {}
): Promise<EmbeddingApiResult> {
  const valid = texts.map((t, i) => ({ text: t, index: i }))
  const toEmbed = valid.filter((v) => v.text && v.text.trim())
  if (toEmbed.length === 0) {
    return { vectors: texts.map(() => null), provider: null, model: null, spaceId: null }
  }

  const uniqueMap = new Map<string, number[]>()
  for (const v of toEmbed) {
    if (!uniqueMap.has(v.text)) {
      uniqueMap.set(v.text, [v.index])
    } else {
      uniqueMap.get(v.text)!.push(v.index)
    }
  }
  const uniqueTexts = [...uniqueMap.keys()]

  const { vectors, spaceId } = await embedBatch(uniqueTexts, {
    purpose: options.purpose ?? 'retrieval-document',
    signal: options.signal,
    silent: options.silent
  })

  const results: (Float32Array | null)[] = texts.map(() => null)
  let vi = 0
  for (const text of uniqueMap.keys()) {
    const indices = uniqueMap.get(text)!
    const vec = vectors[vi] || null
    for (const idx of indices) {
      results[idx] = vec
    }
    vi++
  }

  const slot = getSlotState('embedding')
  return {
    vectors: results,
    provider: 'nimi',
    model: slot?.modelName || spaceId || 'embedding',
    spaceId
  }
}
