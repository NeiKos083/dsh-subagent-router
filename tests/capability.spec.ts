import { describe, it, expect } from 'vitest'
import { CapabilityStore } from '../src/store.ts'
import type { StoreFs } from '../src/store.ts'
import { resolveCapability, effortForTier, effortTag } from '../src/capability.ts'
import type { CapabilityLlm } from '../src/capability.ts'

/** In-memory fs so the store never touches disk. */
function memFs(): StoreFs {
  const files = new Map<string, string>()
  return {
    read: path => files.get(path),
    write: (path, data) => { files.set(path, data) },
    remove: path => { files.delete(path) },
    ensureDir: () => {},
  }
}

function makeStore(now: () => number = () => 1000): CapabilityStore {
  return new CapabilityStore(memFs(), '/tmp/cap', 7 * 24 * 60 * 60 * 1000, now)
}

/** A resolveModelInfo fake that counts calls. */
function makeLlm(
  reply: (provider: string, model: string) => Awaited<ReturnType<CapabilityLlm['resolveModelInfo']>> | Promise<never>,
): { llm: CapabilityLlm; calls: () => number } {
  let calls = 0
  return {
    calls: () => calls,
    llm: {
      async resolveModelInfo(provider, model) {
        calls += 1
        return reply(provider, model)
      },
    },
  }
}

describe('resolveCapability (lazy strategy A)', () => {
  it('store hit returns without any resolveModelInfo call', async () => {
    const store = makeStore()
    store.set('p', 'm', { efforts: ['low', 'high'], dynamicEffort: false, checkedAt: 1000 })
    const { llm, calls } = makeLlm(() => { throw new Error('should not be called') })
    const rec = await resolveCapability(llm, store, 'p', 'm')
    expect(rec?.efforts).toEqual(['low', 'high'])
    expect(calls()).toBe(0)
  })

  it('miss pays one resolve, caches the derived record, second call is a hit', async () => {
    const store = makeStore()
    const { llm, calls } = makeLlm(() => ({ reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' }, context: { contextWindow: 200000 } }))
    const rec = await resolveCapability(llm, store, 'p', 'm')
    expect(rec).toMatchObject({ efforts: ['low', 'high'], defaultEffort: 'low', dynamicEffort: false, contextWindow: '200000' })
    expect(calls()).toBe(1)
    const again = await resolveCapability(llm, store, 'p', 'm')
    expect(again?.efforts).toEqual(['low', 'high'])
    expect(calls()).toBe(1) // still 1: served from cache
  })

  it('a model with no reasoning efforts is recorded as dynamicEffort', async () => {
    const store = makeStore()
    const { llm } = makeLlm(() => ({}))
    const rec = await resolveCapability(llm, store, 'p', 'dyn')
    expect(rec).toMatchObject({ efforts: [], dynamicEffort: true })
    expect(rec?.defaultEffort).toBeUndefined()
  })

  it('a resolve failure returns undefined and caches nothing', async () => {
    const store = makeStore()
    const { llm, calls } = makeLlm(() => { throw new Error('provider gone') })
    const rec = await resolveCapability(llm, store, 'p', 'm')
    expect(rec).toBeUndefined()
    expect(store.get('p', 'm')).toBeUndefined()
    expect(calls()).toBe(1)
  })
})

describe('effortForTier', () => {
  it('maps tiers linearly onto an ordered efforts list (3 efforts)', () => {
    const rec = { efforts: ['low', 'mid', 'high'], dynamicEffort: false, checkedAt: 0 }
    expect(effortForTier(rec, 'trivial')).toBe('low')   // round(0/3*2)=0
    expect(effortForTier(rec, 'light')).toBe('mid')     // round(1/3*2)=1
    expect(effortForTier(rec, 'standard')).toBe('mid')  // round(2/3*2)=1
    expect(effortForTier(rec, 'complex')).toBe('high')  // round(3/3*2)=2
  })

  it('maps onto two efforts', () => {
    const rec = { efforts: ['low', 'high'], dynamicEffort: false, checkedAt: 0 }
    expect(effortForTier(rec, 'trivial')).toBe('low')   // round(0)=0
    expect(effortForTier(rec, 'light')).toBe('low')     // round(1/3)=0
    expect(effortForTier(rec, 'standard')).toBe('high') // round(2/3)=1
    expect(effortForTier(rec, 'complex')).toBe('high')  // round(1)=1
  })

  it.each([
    [['off', 'low', 'medium', 'high', 'xhigh', 'max'], 'high', 'max'],
    [['low', 'medium', 'xhigh', 'max'], 'medium', 'max'],
    [['low', 'medium', 'xhigh'], 'medium', 'medium'],
    [['xhigh', 'max'], undefined, 'max'],
    [['max'], undefined, 'max'],
  ] as const)('caps automatic selection within %j', (ids, capped, exceptional) => {
    const record = { efforts: [...ids], dynamicEffort: false, checkedAt: 0 }
    for (const tier of ['trivial', 'light', 'standard', 'complex'] as const) {
      expect(['xhigh', 'max']).not.toContain(effortForTier(record, tier))
    }
    expect(effortForTier(record, 'complex')).toBe(capped)
    expect(effortForTier(record, 'complex', true)).toBe(exceptional)
    expect(effortTag(record).efforts).toEqual(ids)
  })

  it('a single ordinary effort is always chosen', () => {
    const rec = { efforts: ['only'], dynamicEffort: false, checkedAt: 0 }
    expect(effortForTier(rec, 'trivial')).toBe('only')
    expect(effortForTier(rec, 'complex')).toBe('only')
  })

  it('dynamic / empty / undefined yields undefined (never force an effort)', () => {
    expect(effortForTier({ efforts: [], dynamicEffort: true, checkedAt: 0 }, 'complex')).toBeUndefined()
    expect(effortForTier({ efforts: [], dynamicEffort: false, checkedAt: 0 }, 'complex')).toBeUndefined()
    expect(effortForTier(undefined, 'complex')).toBeUndefined()
  })
})

describe('effortTag', () => {
  it('dynamic model advertises only dynamicEffort', () => {
    expect(effortTag({ efforts: [], dynamicEffort: true, checkedAt: 0 })).toEqual({ dynamicEffort: true })
  })
  it('settable model advertises its efforts and default', () => {
    expect(effortTag({ efforts: ['low', 'high'], defaultEffort: 'low', dynamicEffort: false, checkedAt: 0 }))
      .toEqual({ efforts: ['low', 'high'], defaultEffort: 'low' })
  })
  it('no cached record yields an empty tag', () => {
    expect(effortTag(undefined)).toEqual({})
  })
})
