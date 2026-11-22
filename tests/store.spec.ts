/**
 * dsh-subagent-router — persistent capability cache (Phase A).
 *
 * Unit tests drive CapabilityStore against an in-memory fake fs: load,
 * get/set, TTL expiry, fingerprint reconcile, clear, atomic flush, and
 * graceful degradation on corrupt / version-mismatched files.
 */
import { describe, expect, it } from 'vitest'
import {
  CapabilityStore,
  catalogFingerprint,
  defaultStoreDir,
  routeKey,
  STORE_VERSION,
  type StoreFs,
} from '../src/store.ts'
import { join } from 'node:path'

/** In-memory fs: a path→content map, no disk. */
function fakeFs(initial: Record<string, string> = {}): StoreFs & { files: Map<string, string> } {
  const files = new Map<string, string>(Object.entries(initial))
  return {
    files,
    read: (path) => files.get(path),
    write: (path, data) => { files.set(path, data) },
    remove: (path) => { files.delete(path) },
    ensureDir: () => { /* no-op */ },
  }
}

const DIR = join('/data', 'dsh-subagent-router')
const FILE = join(DIR, 'catalog.json')

describe('catalogFingerprint', () => {
  it('is order-independent', () => {
    const a = catalogFingerprint([{ provider: 'p', model: 'm1' }, { provider: 'p', model: 'm2' }])
    const b = catalogFingerprint([{ provider: 'p', model: 'm2' }, { provider: 'p', model: 'm1' }])
    expect(a).toBe(b)
  })
  it('changes when a route is added', () => {
    const a = catalogFingerprint([{ provider: 'p', model: 'm1' }])
    const b = catalogFingerprint([{ provider: 'p', model: 'm1' }, { provider: 'p', model: 'm2' }])
    expect(a).not.toBe(b)
  })
})

describe('defaultStoreDir', () => {
  it('uses DSH_HOME when set', () => {
    expect(defaultStoreDir({ DSH_HOME: '/home/.dsh' })).toContain('plugin-data')
    expect(defaultStoreDir({ DSH_HOME: '/home/.dsh' })).toContain('dsh-subagent-router')
  })
  it('falls back to USERPROFILE/.dsh', () => {
    expect(defaultStoreDir({ USERPROFILE: '/users/x' })).toContain('.dsh')
  })
})

describe('CapabilityStore', () => {
  const record = (checkedAt: number) => ({ efforts: ['low', 'high'], dynamicEffort: false, checkedAt })

  it('persists set() atomically on flush', () => {
    const fs = fakeFs()
    const store = new CapabilityStore(fs, DIR, 1000, () => 100)
    store.set('p', 'm', record(100))
    expect(fs.files.has(FILE)).toBe(false) // not written until flush
    store.flush()
    expect(fs.files.has(FILE)).toBe(true)
    const doc = JSON.parse(fs.files.get(FILE) as string)
    expect(doc.version).toBe(STORE_VERSION)
    expect(doc.entries[routeKey('p', 'm')].efforts).toEqual(['low', 'high'])
  })

  it('reloads persisted records in a fresh instance', () => {
    const fs = fakeFs()
    const first = new CapabilityStore(fs, DIR, 100000, () => 100)
    first.reconcile('fp')
    first.set('p', 'm', record(100))
    first.flush()
    const second = new CapabilityStore(fs, DIR, 100000, () => 200)
    second.reconcile('fp')
    expect(second.get('p', 'm')?.efforts).toEqual(['low', 'high'])
  })

  it('expires records past the TTL', () => {
    const fs = fakeFs()
    let clock = 100
    const store = new CapabilityStore(fs, DIR, 1000, () => clock)
    store.set('p', 'm', record(100))
    clock = 100 + 1000 // exactly TTL → still fresh
    expect(store.get('p', 'm')).toBeDefined()
    clock = 100 + 1001 // past TTL
    expect(store.get('p', 'm')).toBeUndefined()
  })

  it('drops all records when the fingerprint changes', () => {
    const fs = fakeFs()
    const store = new CapabilityStore(fs, DIR, 100000, () => 100)
    store.reconcile('fp-1')
    store.set('p', 'm', record(100))
    expect(store.get('p', 'm')).toBeDefined()
    store.reconcile('fp-2')
    expect(store.get('p', 'm')).toBeUndefined()
  })

  it('keeps records when the fingerprint is unchanged', () => {
    const fs = fakeFs()
    const store = new CapabilityStore(fs, DIR, 100000, () => 100)
    store.reconcile('fp-1')
    store.set('p', 'm', record(100))
    store.reconcile('fp-1')
    expect(store.get('p', 'm')).toBeDefined()
  })

  it('clear() wipes every record', () => {
    const fs = fakeFs()
    const store = new CapabilityStore(fs, DIR, 100000, () => 100)
    store.set('p', 'm', record(100))
    store.clear()
    expect(store.get('p', 'm')).toBeUndefined()
  })

  it('starts empty on a corrupt file', () => {
    const fs = fakeFs({ [FILE]: '{ not json' })
    const store = new CapabilityStore(fs, DIR, 100000, () => 100)
    expect(store.snapshot().entries).toEqual({})
  })

  it('starts empty on a version mismatch', () => {
    const fs = fakeFs({ [FILE]: JSON.stringify({ version: 999, fingerprint: 'x', entries: { k: {} }, savedAt: 1 }) })
    const store = new CapabilityStore(fs, DIR, 100000, () => 100)
    expect(store.snapshot().entries).toEqual({})
  })

  it('flush is a no-op when nothing changed', () => {
    const fs = fakeFs()
    const store = new CapabilityStore(fs, DIR, 100000, () => 100)
    store.flush()
    expect(fs.files.has(FILE)).toBe(false)
  })
})
