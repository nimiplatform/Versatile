import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const mockExecuteEmbeddings = vi.hoisted(() => vi.fn())

vi.mock('../../services/nimi/aiBridge', () => ({
  nimiExecuteEmbeddings: mockExecuteEmbeddings
}))

vi.mock('../../services/researchDb', () => ({
  getBulkCachedEmbeddings: vi.fn(() => Promise.resolve(new Map())),
  setEmbeddingCacheEntry: vi.fn()
}))

import {
  getEmbeddings,
  clearEmbeddingCache,
  getEmbeddingCacheSize
} from '../../services/embeddingService'

function expectVector(actual, expected) {
  expect(actual).toBeInstanceOf(Float32Array)
  expect(actual).toHaveLength(expected.length)
  expected.forEach((v, i) => expect(actual[i]).toBeCloseTo(v, 6))
}

describe('content-hash embedding cache (Nimi text-embed)', () => {
  beforeEach(() => {
    clearEmbeddingCache()
    mockExecuteEmbeddings.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('getEmbeddingCacheSize returns 0 after clear', () => {
    expect(getEmbeddingCacheSize()).toBe(0)
  })

  it('caches repeated text and avoids duplicate Nimi text-embed call', async () => {
    const mockVec = new Float32Array([0.1, 0.2, 0.3])
    mockExecuteEmbeddings.mockResolvedValue({
      vectors: [mockVec],
      spaceId: 'nimi-embed-v1',
      usage: null
    })

    const r1 = await getEmbeddings(['hello world'])
    expectVector(r1.vectors[0], [0.1, 0.2, 0.3])
    expect(mockExecuteEmbeddings).toHaveBeenCalledTimes(1)

    const r2 = await getEmbeddings(['hello world'])
    expectVector(r2.vectors[0], [0.1, 0.2, 0.3])
    expect(mockExecuteEmbeddings).toHaveBeenCalledTimes(1)
  })

  it('returns Float32Array vectors', async () => {
    mockExecuteEmbeddings.mockResolvedValue({
      vectors: [new Float32Array([0.1, 0.2, 0.3])],
      spaceId: 'nimi-embed-v1',
      usage: null
    })

    const r = await getEmbeddings(['hello world'])
    expect(r.vectors[0]).toBeInstanceOf(Float32Array)
  })

  it('different texts each miss cache and call Nimi text-embed', async () => {
    mockExecuteEmbeddings.mockResolvedValue({
      vectors: [new Float32Array([0.1])],
      spaceId: 'm1',
      usage: null
    })

    await getEmbeddings(['alpha'])
    await getEmbeddings(['beta'])
    expect(mockExecuteEmbeddings).toHaveBeenCalledTimes(2)
  })

  it('partial cache hit merges cached and API results in order', async () => {
    let callCount = 0
    mockExecuteEmbeddings.mockImplementation(async () => {
      callCount++
      if (callCount === 1) {
        return { vectors: [new Float32Array([0.1])], spaceId: 'm1', usage: null }
      }
      return { vectors: [new Float32Array([0.2])], spaceId: 'm1', usage: null }
    })

    await getEmbeddings(['first call'])
    const r2 = await getEmbeddings(['first call', 'new text'])
    expect(r2.vectors).toHaveLength(2)
    expectVector(r2.vectors[0], [0.1])
    expectVector(r2.vectors[1], [0.2])
    expect(mockExecuteEmbeddings).toHaveBeenCalledTimes(2)
  })

  it('clearEmbeddingCache resets cache so next call refetches', async () => {
    mockExecuteEmbeddings.mockResolvedValue({
      vectors: [new Float32Array([0.1])],
      spaceId: 'm1',
      usage: null
    })

    await getEmbeddings(['hello'])
    expect(getEmbeddingCacheSize()).toBeGreaterThan(0)

    clearEmbeddingCache()
    expect(getEmbeddingCacheSize()).toBe(0)

    await getEmbeddings(['hello'])
    expect(mockExecuteEmbeddings).toHaveBeenCalledTimes(2)
  })

  it('cache handles empty input gracefully', async () => {
    const r = await getEmbeddings([])
    expect(r.vectors).toEqual([])
    expect(mockExecuteEmbeddings).not.toHaveBeenCalled()
  })

  it('cache handles texts with only whitespace as null vectors', async () => {
    mockExecuteEmbeddings.mockResolvedValue({
      vectors: [new Float32Array([0.1, 0.2, 0.3])],
      spaceId: 'nimi-embed-v1',
      usage: null
    })

    const r = await getEmbeddings(['  ', '', 'hello'])
    expect(r.vectors[0]).toBeNull()
    expect(r.vectors[1]).toBeNull()
    expect(r.vectors[2]).not.toBeNull()
  })
})
