/**
 * # Threat Model — Client-Side Encryption
 *
 * API keys are encrypted via AES-GCM with a key that lives in localStorage.
 * This is client-side **obfuscation**, not server-grade encryption:
 *
 * - Any code running in the same origin (including 3rd-party scripts, XSS)
 *   can read both the persisted crypto key and the ciphertext, and decrypt.
 * - localStorage is scoped per origin — no other site or extension can
 *   read it unless they share an origin.
 * - A user with physical access to the machine can extract keys from
 *   the browser's profile directory.
 *
 * **Recommendation**: Use dedicated API keys with spend limits and
 * service-scoped permissions. Never paste a full-access admin key.
 *
 * For zero-trust key management, supply keys at session start via
 * environment variables or a secure backend proxy. The session-only
 * option (`setSessionCryptoKey`) stores the key in memory only —
 * it is lost on tab close, refresh, or navigation away.
 */

import { aiGenerate, aiStream } from '../composables/useAiService'
import { FEATURES } from '../config/ai'
import { STORAGE_KEYS } from '../config/storageKeys'
import Dexie from 'dexie'

const LOG_PREFIX = '[OllamaService]'

function log(...args: unknown[]) {
  console.debug(LOG_PREFIX, ...args)
}

const DEFAULT_EMBEDDING_MODEL = 'nomic-embed-text'

const embeddingDB = new Dexie('VersatileEmbeddings')
embeddingDB.version(1).stores({
  embeddings: 'key, embedding, text, timestamp'
})

const CRYPTO_KEY_NAME = 'versatile-crypto-key'

let sessionCryptoKey: CryptoKey | null = null

export function setSessionCryptoKey(key: CryptoKey) {
  sessionCryptoKey = key
}

export function clearSessionCryptoKey() {
  sessionCryptoKey = null
}

interface EmbeddingRecord {
  key: string
  embedding: number[]
  text: string
  timestamp: number
}

type EmbeddingCacheEntry = Omit<EmbeddingRecord, 'key'>

async function getCryptoKey(): Promise<CryptoKey> {
  if (sessionCryptoKey) return sessionCryptoKey
  const stored = localStorage.getItem(CRYPTO_KEY_NAME)
  if (stored) {
    const raw = Uint8Array.from(atob(stored), (c) => c.charCodeAt(0))
    return await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, [
      'encrypt',
      'decrypt'
    ])
  }
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
    'encrypt',
    'decrypt'
  ])
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', key))
  localStorage.setItem(CRYPTO_KEY_NAME, btoa(String.fromCharCode(...raw)))
  return key
}

export async function encrypt(text: string): Promise<string> {
  try {
    const key = await getCryptoKey()
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const encoded = new TextEncoder().encode(text)
    const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded)
    const combined = new Uint8Array(iv.length + encrypted.byteLength)
    combined.set(iv)
    combined.set(new Uint8Array(encrypted), iv.length)
    return btoa(String.fromCharCode(...combined))
  } catch {
    return ''
  }
}

function legacyDeobfuscate(encoded: string): string {
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)))
  } catch {
    return ''
  }
}
export { legacyDeobfuscate as deobfuscate }

export async function decrypt(encoded: string): Promise<string> {
  try {
    const key = await getCryptoKey()
    const combined = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))
    const iv = combined.slice(0, 12)
    const data = combined.slice(12)
    const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data)
    return new TextDecoder().decode(decrypted)
  } catch {
    const legacy = legacyDeobfuscate(encoded)
    if (legacy) return legacy
    return ''
  }
}

export async function getStoredOpenAIKey(): Promise<string | null> {
  const encrypted = localStorage.getItem(STORAGE_KEYS.OPENAI_KEY)
  if (!encrypted) return null
  try {
    return await decrypt(encrypted)
  } catch {
    return legacyDeobfuscate(encrypted) || null
  }
}

export async function setStoredOpenAIKey(key: string | null) {
  localStorage.setItem(STORAGE_KEYS.OPENAI_KEY, key ? await encrypt(key) : '')
}

export async function hasOpenAIKey(): Promise<boolean> {
  return !!(await getStoredOpenAIKey())
}

export function hasPromptedForOpenAI(): boolean {
  return localStorage.getItem(STORAGE_KEYS.OPENAI_FALLBACK_PROMPTED) === 'true'
}

import { getEmbedding as getNimiEmbedding } from './embeddingService'
import { isNimiConnected, getSlotState } from './nimi/nimiSession'
import { isNimiSlotReady } from './nimi/aiBridge'

export async function testOllamaConnection(): Promise<{ success: boolean; message: string }> {
  if (isNimiConnected()) {
    return { success: true, message: 'Connected to Nimi PC Runtime' }
  }
  return { success: false, message: 'Not connected to Nimi PC Runtime' }
}

export function setPromptedForOpenAI() {
  localStorage.setItem(STORAGE_KEYS.OPENAI_FALLBACK_PROMPTED, 'true')
}

export function getEmbeddingModel(): string {
  return localStorage.getItem(STORAGE_KEYS.EMBEDDING_MODEL) || DEFAULT_EMBEDDING_MODEL
}

export function setEmbeddingModel(model: string) {
  localStorage.setItem(STORAGE_KEYS.EMBEDDING_MODEL, model)
}

function embeddings() {
  return embeddingDB.table<EmbeddingRecord>('embeddings')
}

export async function getEmbeddingCache(): Promise<Record<string, EmbeddingCacheEntry>> {
  try {
    const all = await embeddings().toArray()
    return all.reduce<Record<string, EmbeddingCacheEntry>>((acc, item) => {
      acc[item.key] = { embedding: item.embedding, text: item.text, timestamp: item.timestamp }
      return acc
    }, {})
  } catch {
    return {}
  }
}

export async function setEmbeddingCache(cache: Record<string, EmbeddingCacheEntry>) {
  try {
    const entries = Object.entries(cache).map(([key, value]) => ({
      key,
      embedding: value.embedding,
      text: value.text,
      timestamp: value.timestamp
    }))
    await embeddings().clear()
    await embeddings().bulkAdd(entries)
  } catch (e) {
    console.warn('Failed to save embedding cache:', e)
  }
}

export async function clearEmbeddingCache() {
  await embeddings().clear()
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a || !b || a.length !== b.length) return 0
  let dotProduct = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }
  if (normA === 0 || normB === 0) return 0
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB))
}

export async function ollamaEmbeddings(
  text: string,
  _model: string | null = null
): Promise<number[] | null> {
  if (!text || text.trim().length === 0) {
    return null
  }
  try {
    const vec = await getNimiEmbedding(text, { silent: true })
    return vec ? Array.from(vec) : null
  } catch (error) {
    log('Nimi embeddings failed:', (error as Error).message)
    return null
  }
}

export async function getEmbedding(
  entityType: string,
  entityId: string,
  fullText: string
): Promise<number[] | null> {
  const cache = await getEmbeddingCache()
  const cacheKey = `${entityType}_${entityId}`
  const cached = cache[cacheKey]

  if (cached?.text === fullText) {
    log('Using cached embedding for:', cacheKey)
    return cached.embedding
  }

  try {
    const embedding = await ollamaEmbeddings(fullText)
    if (embedding) {
      cache[cacheKey] = { embedding, text: fullText, timestamp: Date.now() }
      await setEmbeddingCache(cache)
    }
    return embedding
  } catch (error) {
    log('Failed to get embedding:', (error as Error).message)
    return null
  }
}

export async function getAvailableEmbeddingModels(): Promise<string[]> {
  const st = getSlotState('embedding')
  return st?.modelName ? [st.modelName] : []
}

export async function checkEmbeddingModelAvailable(_model: string | null = null): Promise<boolean> {
  if (!isNimiConnected()) return false
  return isNimiSlotReady(getSlotState('embedding'))
}

export async function ollamaGenerate(prompt: string, systemPrompt: string): Promise<string> {
  return await aiGenerate(prompt, systemPrompt, { feature: FEATURES.CONTENT })
}

export async function ollamaStream(
  prompt: string,
  systemPrompt: string,
  onChunk: (chunk: string) => void
): Promise<unknown> {
  return await aiStream(prompt, systemPrompt, onChunk, { feature: FEATURES.CONTENT })
}

export async function checkOllamaHealth(): Promise<{ online: boolean; message: string }> {
  const online = isNimiConnected()
  return {
    online,
    message: online
      ? 'Connected to Nimi PC Runtime.'
      : 'Connect your Nimi PC in Nimi Center to enable AI features.'
  }
}

export async function checkOllamaConnection(): Promise<boolean> {
  return isNimiConnected()
}

export async function checkOpenAIConnection(_apiKey: string): Promise<boolean> {
  return false
}

export async function getAvailableModels(): Promise<string[]> {
  const names = new Set<string>()
  for (const id of ['writing', 'planning', 'review', 'embedding', 'decision'] as const) {
    const st = getSlotState(id)
    if (st?.modelName) names.add(st.modelName)
  }
  return [...names]
}
