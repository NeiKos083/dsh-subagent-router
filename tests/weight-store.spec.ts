import { afterEach, describe, expect, it } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LOCK_TIMEOUT_MS,
  WEIGHT_MAX,
  WEIGHT_MIN,
  WEIGHT_STORE_VERSION,
  WEIGHT_UNSET,
  WeightStore,
  weightKey,
  type PenaltyEvidence,
  type Row,
  type Slot,
} from '../src/weight-store.ts'

const dirs: string[] = []

function newDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-weight-store-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fileOf(dir: string): string {
  return join(dir, 'weights.json')
}

function readRaw(dir: string): string {
  return readFileSync(fileOf(dir), 'utf8')
}

function readDoc(dir: string): Record<string, unknown> {
  return JSON.parse(readRaw(dir)) as Record<string, unknown>
}

function writeDoc(dir: string, doc: unknown): void {
  writeFileSync(fileOf(dir), JSON.stringify(doc, null, 2) + '\n')
}

function slot(provider: string, model: string, effort?: string): Slot {
  return { provider, model, ...effort === undefined ? {} : { effort } }
}

function row(provider: string, model: string, weight: number, effort?: string): Row {
  return { provider, model, weight, ...effort === undefined ? {} : { effort } }
}

function evidence(patch: Partial<PenaltyEvidence> = {}): PenaltyEvidence {
  return {
    run: 'run-1',
    estimate: 1_000,
    actual: 2_500,
    behavior: 'tool-loop',
    detail: 'retried 4 times before the deadline',
    ...patch,
  }
}

function weights(dir: string, slotKey: Slot): number {
  return (readDoc(dir).entries as Record<string, { weight: number }>)[weightKey(slotKey)]!.weight
}

function entriesOf(dir: string): Record<string, Record<string, unknown>> {
  return readDoc(dir).entries as Record<string, Record<string, unknown>>
}

function auditOf(dir: string): Array<Record<string, unknown>> {
  return readDoc(dir).audit as Array<Record<string, unknown>>
}

const A = slot('provider-a', 'model-a')
const B = slot('provider-b', 'model-b')

describe('WeightStore.sync', () => {
  it('creates the document and returns -1 rows in slot order', async () => {
    const dir = newDir()
    const store = new WeightStore(dir)
    const rows = await store.sync([A, B])

    expect(rows).toEqual([
      { provider: 'provider-a', model: 'model-a', weight: -1 },
      { provider: 'provider-b', model: 'model-b', weight: -1 },
    ])
    const doc = readDoc(dir)
    expect(doc.version).toBe(WEIGHT_STORE_VERSION)
    expect(weights(dir, A)).toBe(WEIGHT_UNSET)
    expect(weights(dir, B)).toBe(WEIGHT_UNSET)
  })

  it('returns one row per slot, keeping duplicates in input order', async () => {
    const dir = newDir()
    const store = new WeightStore(dir)
    expect(await store.sync([A], [row('provider-a', 'model-a', 42)])).toBeDefined()

    const rows = await store.sync([A, B, A])
    expect(rows!.map(r => r.weight)).toEqual([42, -1, 42])
    expect(Object.keys(entriesOf(dir))).toHaveLength(2)
  })

  it('uses full provider/model/effort strings verbatim (no normalization)', async () => {
    const dir = newDir()
    const store = new WeightStore(dir)
    const spaced = slot(' provider-a ', ' Model-A ', ' HIGH ')
    const rows = await store.sync([spaced])

    expect(rows).toEqual([{ provider: ' provider-a ', model: ' Model-A ', effort: ' HIGH ', weight: -1 }])
    const entry = entriesOf(dir)[weightKey(spaced)]
    expect(entry).toMatchObject({ provider: ' provider-a ', model: ' Model-A ', effort: ' HIGH ', weight: -1 })
    expect(entriesOf(dir)[weightKey(slot('provider-a', 'model-a', 'high'))]).toBeUndefined()
  })

  it('treats missing effort and an explicit effort as different routes', async () => {
    const dir = newDir()
    const store = new WeightStore(dir)
    await store.sync([A, slot('provider-a', 'model-a', 'low')], [
      row('provider-a', 'model-a', 70),
      row('provider-a', 'model-a', 80, 'low'),
    ])

    const doc = readDoc(dir)
    const entries = doc.entries as Record<string, Record<string, unknown>>
    expect(entries[weightKey(A)]).toMatchObject({ weight: 70 })
    expect(entries[weightKey(A)])!.not.toHaveProperty('effort')
    expect(entries[weightKey(slot('provider-a', 'model-a', 'low'))]).toMatchObject({
      provider: 'provider-a', model: 'model-a', effort: 'low', weight: 80,
    })
  })

  it('seeds only -1 rows and ignores seeds for existing weights', async () => {
    const dir = newDir()
    const store = new WeightStore(dir)
    await store.sync([A], [row('provider-a', 'model-a', 70)])

    const rows = await store.sync(
      [A, B],
      [row('provider-a', 'model-a', 20), row('provider-b', 'model-b', 30)],
    )
    expect(rows!.map(r => r.weight)).toEqual([70, 30])
    expect(weights(dir, A)).toBe(70)
    expect(weights(dir, B)).toBe(30)
  })

  it('accepts duplicate seed weights but rejects duplicate seed keys', async () => {
    const dir = newDir()
    const store = new WeightStore(dir)
    const ok = await store.sync([A, B], [row('provider-a', 'model-a', 50), row('provider-b', 'model-b', 50)])
    expect(ok!.map(r => r.weight)).toEqual([50, 50])

    const dupDir = newDir()
    const dup = new WeightStore(dupDir)
    expect(await dup.sync([A], [row('provider-a', 'model-a', 10), row('provider-a', 'model-a', 10)])).toBeUndefined()
    expect(await dup.sync([A], [row('provider-a', 'model-a', 10), row('provider-a', 'model-a', 20)])).toBeUndefined()
    expect(existsSync(fileOf(dupDir))).toBe(false)
  })

  it('accepts seed weights 0 and 100', async () => {
    const dir = newDir()
    const store = new WeightStore(dir)
    const rows = await store.sync([A, B], [row('provider-a', 'model-a', 0), row('provider-b', 'model-b', 100)])
    expect(rows!.map(r => r.weight)).toEqual([0, 100])
  })

  it('rejects seeds outside the requested slots', async () => {
    const dir = newDir()
    const store = new WeightStore(dir)
    expect(await store.sync([A], [row('provider-b', 'model-b', 50)])).toBeUndefined()
    expect(existsSync(fileOf(dir))).toBe(false)

    const mixedDir = newDir()
    const mixed = new WeightStore(mixedDir)
    expect(await mixed.sync([A], [row('provider-a', 'model-a', 10), row('provider-b', 'model-b', 20)])).toBeUndefined()
    expect(existsSync(fileOf(mixedDir))).toBe(false)
  })

  it.each([
    ['negative', -1],
    ['above max', 101],
    ['fractional', 1.5],
    ['string', '50'],
    ['NaN', Number.NaN],
    ['null', null],
    ['missing', undefined],
  ])('rejects an initial weight that is %s', async (_label, weight) => {
    const dir = newDir()
    const store = new WeightStore(dir)
    const bad = { provider: 'provider-a', model: 'model-a', ...weight === undefined ? {} : { weight } }
    expect(await store.sync([A], [bad as unknown as Row])).toBeUndefined()
    expect(existsSync(fileOf(dir))).toBe(false)
  })

  it.each([
    ['null slot', null],
    ['missing provider', { model: 'model-a' }],
    ['empty provider', { provider: '', model: 'model-a' }],
    ['empty model', { provider: 'provider-a', model: '' }],
    ['empty effort', { provider: 'provider-a', model: 'model-a', effort: '' }],
    ['non-string effort', { provider: 'provider-a', model: 'model-a', effort: 2 }],
    ['NUL in provider', { provider: 'a\u0000b', model: 'model-a' }],
    ['NUL in model', { provider: 'provider-a', model: 'a\u0000b' }],
    ['NUL in effort', { provider: 'provider-a', model: 'model-a', effort: 'a\u0000b' }],
    ['array slot', ['provider-a', 'model-a']],
  ])('rejects %s without touching the store', async (_label, bad) => {
    const dir = newDir()
    const store = new WeightStore(dir)
    expect(await store.sync([bad as unknown as Slot])).toBeUndefined()
    expect(existsSync(fileOf(dir))).toBe(false)
  })

  it('returns [] for an empty slot list without creating a document', async () => {
    const dir = newDir()
    const store = new WeightStore(dir)
    expect(await store.sync([])).toEqual([])
    expect(existsSync(fileOf(dir))).toBe(false)
  })

  it('preserves entries for routes outside the current slot list', async () => {
    const dir = newDir()
    const store = new WeightStore(dir)
    await store.sync([A, B], [row('provider-a', 'model-a', 10), row('provider-b', 'model-b', 20)])

    expect(await store.sync([A])).toEqual([{ provider: 'provider-a', model: 'model-a', weight: 10 }])
    expect(weights(dir, B)).toBe(20)
  })

  it('preserves unknown top-level and per-entry fields', async () => {
    const dir = newDir()
    writeDoc(dir, {
      version: WEIGHT_STORE_VERSION,
      note: 'root note',
      entries: {
        [weightKey(A)]: {
          provider: 'provider-a', model: 'model-a', weight: 40,
          note: 'entry note', stats: { runs: 3 },
        },
      },
      audit: [],
    })
    const store = new WeightStore(dir)
    const rows = await store.sync([A, B], [row('provider-a', 'model-a', 90)])
    expect(rows!.map(r => r.weight)).toEqual([40, -1])

    const doc = readDoc(dir)
    expect(doc.note).toBe('root note')
    const entries = entriesOf(dir)
    expect(entries[weightKey(A)]).toMatchObject({ weight: 40, note: 'entry note', stats: { runs: 3 } })
    expect(entries[weightKey(B)]).toMatchObject({ provider: 'provider-b', model: 'model-b', weight: -1 })
  })

  it('pretty-prints the document for hand editing', async () => {
    const dir = newDir()
    await new WeightStore(dir).sync([A])
    const raw = readRaw(dir)
    expect(raw.startsWith('{\n  "version": 1,')).toBe(true)
    expect(raw).toContain('\n  "entries": {')
    expect(raw.endsWith('\n')).toBe(true)
    expect(() => JSON.parse(raw)).not.toThrow()
  })

  it.each([
    ['future version', { version: WEIGHT_STORE_VERSION + 1, entries: {}, audit: [] }],
    ['string version', { version: '1', entries: {}, audit: [] }],
    ['missing version', { entries: {}, audit: [] }],
    ['unknown object', { foo: 1 }],
  ])('backs off on %s, leaving the file byte-identical', async (_label, doc) => {
    const dir = newDir()
    writeDoc(dir, doc)
    const before = readRaw(dir)
    const store = new WeightStore(dir)
    expect(await store.sync([A])).toBeUndefined()
    expect(readRaw(dir)).toBe(before)
  })

  it.each([
    ['entries array', { version: 1, entries: [], audit: [] }],
    ['entry not object', { version: 1, entries: { [weightKey(A)]: 'x' }, audit: [] }],
    ['entry weight above max', { version: 1, entries: { [weightKey(A)]: { provider: 'provider-a', model: 'model-a', weight: 101 } }, audit: [] }],
    ['entry weight below unset', { version: 1, entries: { [weightKey(A)]: { provider: 'provider-a', model: 'model-a', weight: -2 } }, audit: [] }],
    ['entry weight fractional', { version: 1, entries: { [weightKey(A)]: { provider: 'provider-a', model: 'model-a', weight: 1.5 } }, audit: [] }],
    ['entry provider not string', { version: 1, entries: { [weightKey(A)]: { provider: 1, model: 'model-a', weight: 5 } }, audit: [] }],
    ['audit object', { version: 1, entries: {}, audit: {} }],
    ['audit item not object', { version: 1, entries: {}, audit: ['x'] }],
    ['audit item missing session', { version: 1, entries: {}, audit: [{}] }],
    ['audit session not string', { version: 1, entries: {}, audit: [{ session: 1, provider: 'p', model: 'm' }] }],
    ['entries null', { version: 1, entries: null, audit: [] }],
    ['audit null', { version: 1, entries: {}, audit: null }],
  ])('backs off on malformed %s, leaving the file byte-identical', async (_label, doc) => {
    const dir = newDir()
    writeDoc(dir, doc)
    const before = readRaw(dir)
    const store = new WeightStore(dir)
    expect(await store.sync([A])).toBeUndefined()
    expect(readRaw(dir)).toBe(before)
  })

  it('accepts a document with entries and audit omitted', async () => {
    const dir = newDir()
    writeDoc(dir, { version: WEIGHT_STORE_VERSION })
    const rows = await new WeightStore(dir).sync([A], [row('provider-a', 'model-a', 25)])
    expect(rows!.map(r => r.weight)).toEqual([25])
    expect(auditOf(dir)).toEqual([])
  })

  it.each([
    ['unparseable JSON', '{not json'],
    ['JSON array', '[]'],
    ['JSON null', 'null'],
  ])('moves %s aside and rebuilds', async (_label, rawText) => {
    const dir = newDir()
    writeFileSync(fileOf(dir), rawText)
    const store = new WeightStore(dir)
    expect(await store.sync([A])).toEqual([{ provider: 'provider-a', model: 'model-a', weight: -1 }])

    const backups = readdirSync(dir).filter(name => name.startsWith('weights.json.corrupt-'))
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(dir, backups[0]!), 'utf8')).toBe(rawText)
    expect(readDoc(dir).version).toBe(WEIGHT_STORE_VERSION)
  })

  it('backs off instead of treating an unreadable file as empty', async () => {
    const dir = newDir()
    mkdirSync(fileOf(dir))
    const store = new WeightStore(dir)
    expect(await store.sync([A])).toBeUndefined()
    expect(statSync(fileOf(dir)).isDirectory()).toBe(true)
    expect(readdirSync(dir).filter(name => name.endsWith('.lock'))).toEqual([])
  })

  it('waits about a second for a foreign lock, then backs off without removing it', async () => {
    const dir = newDir()
    writeFileSync(fileOf(dir) + '.lock', 'foreign-lock-holder')
    const store = new WeightStore(dir)
    const started = Date.now()
    expect(await store.sync([A])).toBeUndefined()
    expect(Date.now() - started).toBeGreaterThanOrEqual(LOCK_TIMEOUT_MS - 100)
    expect(existsSync(fileOf(dir))).toBe(false)
    expect(readFileSync(fileOf(dir) + '.lock', 'utf8')).toBe('foreign-lock-holder')

    rmSync(fileOf(dir) + '.lock')
    expect(await store.sync([A], [row('provider-a', 'model-a', 55)])).toBeDefined()
  })

  it('does not steal an old lock: a crashed holder needs manual removal', async () => {
    const dir = newDir()
    const store = new WeightStore(dir)
    await store.sync([A], [row('provider-a', 'model-a', 60)])
    const before = readRaw(dir)

    const lock = fileOf(dir) + '.lock'
    writeFileSync(lock, 'crashed-holder')
    const old = new Date(Date.now() - 60_000)
    utimesSync(lock, old, old)

    expect(await store.sync([A])).toBeUndefined()
    expect(await store.penalize(A, 's1', evidence(), 10)).toBe(false)
    expect(readRaw(dir)).toBe(before)
    expect(existsSync(lock)).toBe(true)
  })
})

describe('WeightStore.penalize', () => {
  it('lowers a positive weight once and persists the evidence', async () => {
    const dir = newDir()
    const store = new WeightStore(dir)
    await store.sync([A], [row('provider-a', 'model-a', 100)])

    expect(await store.penalize(A, 'session-1', evidence(), 30)).toBe(true)
    expect(weights(dir, A)).toBe(70)

    const audit = auditOf(dir)
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({
      session: 'session-1',
      provider: 'provider-a',
      model: 'model-a',
      amount: 30,
      applied: 30,
      before: 100,
      after: 70,
      evidence: evidence(),
    })
    expect(typeof audit[0]!.at).toBe('number')
  })

  it('never drops below zero and records the clamped amount', async () => {
    const dir = newDir()
    const store = new WeightStore(dir)
    await store.sync([A], [row('provider-a', 'model-a', 10)])

    expect(await store.penalize(A, 's1', evidence(), 25)).toBe(true)
    expect(weights(dir, A)).toBe(WEIGHT_MIN)
    expect(auditOf(dir)[0]).toMatchObject({ before: 10, after: 0, applied: 10, amount: 25 })
  })

  it('applies at most once per (session, route)', async () => {
    const dir = newDir()
    const store = new WeightStore(dir)
    await store.sync([A], [row('provider-a', 'model-a', 100)])

    expect(await store.penalize(A, 's1', evidence(), 10)).toBe(true)
    const afterFirst = readRaw(dir)
    expect(await store.penalize(A, 's1', evidence(), 10)).toBe(false)
    expect(readRaw(dir)).toBe(afterFirst)
    expect(weights(dir, A)).toBe(90)
  })

  it('allows different sessions, different routes and different efforts', async () => {
    const dir = newDir()
    const store = new WeightStore(dir)
    const low = slot('provider-a', 'model-a', 'low')
    await store.sync([A, B, low], [
      row('provider-a', 'model-a', 100),
      row('provider-b', 'model-b', 100),
      row('provider-a', 'model-a', 100, 'low'),
    ])

    expect(await store.penalize(A, 's1', evidence(), 10)).toBe(true)
    expect(await store.penalize(A, 's2', evidence(), 10)).toBe(true)
    expect(await store.penalize(B, 's1', evidence(), 10)).toBe(true)
    expect(await store.penalize(low, 's1', evidence(), 10)).toBe(true)

    expect(weights(dir, A)).toBe(80)
    expect(weights(dir, B)).toBe(90)
    expect(weights(dir, low)).toBe(90)
    expect(auditOf(dir)).toHaveLength(4)
  })

  it.each([
    ['absent route', async (store: WeightStore) => store.penalize(A, 's1', evidence(), 10)],
    ['unrated route (-1)', async (store: WeightStore) => {
      await store.sync([A])
      return store.penalize(A, 's1', evidence(), 10)
    }],
  ])('returns false for an %s', async (_label, run) => {
    const dir = newDir()
    const store = new WeightStore(dir)
    expect(await run(store)).toBe(false)
    if (existsSync(fileOf(dir))) expect(auditOf(dir)).toEqual([])
  })

  it('refuses to penalize an already-zero weight', async () => {
    const dir = newDir()
    const store = new WeightStore(dir)
    await store.sync([A], [row('provider-a', 'model-a', 10)])
    expect(await store.penalize(A, 's1', evidence(), 20)).toBe(true)
    const before = readRaw(dir)
    expect(await store.penalize(A, 's2', evidence(), 20)).toBe(false)
    expect(readRaw(dir)).toBe(before)
  })

  it.each([
    ['actual equals estimate', { estimate: 1_000, actual: 1_000 }],
    ['actual below estimate', { estimate: 1_000, actual: 999 }],
  ])('requires actual > estimate (%s)', async (_label, patch) => {
    const dir = newDir()
    const store = new WeightStore(dir)
    await store.sync([A], [row('provider-a', 'model-a', 100)])
    const before = readRaw(dir)
    expect(await store.penalize(A, 's1', evidence(patch), 10)).toBe(false)
    expect(readRaw(dir)).toBe(before)
  })

  it.each([
    ['zero', 0],
    ['negative', -5],
    ['fractional', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['string', '10'],
  ])('rejects an amount that is %s', async (_label, amount) => {
    const dir = newDir()
    const store = new WeightStore(dir)
    await store.sync([A], [row('provider-a', 'model-a', 100)])
    const before = readRaw(dir)
    expect(await store.penalize(A, 's1', evidence(), amount as number)).toBe(false)
    expect(readRaw(dir)).toBe(before)
  })

  it('rejects an invalid slot, session or evidence', async () => {
    const dir = newDir()
    const store = new WeightStore(dir)
    await store.sync([A], [row('provider-a', 'model-a', 100)])
    const before = readRaw(dir)

    expect(await store.penalize(slot('a\u0000b', 'm'), 's1', evidence(), 10)).toBe(false)
    expect(await store.penalize(slot('', 'm'), 's1', evidence(), 10)).toBe(false)
    expect(await store.penalize(A, '', evidence(), 10)).toBe(false)
    expect(await store.penalize(A, 's1', evidence({ detail: 1 as unknown as string }), 10)).toBe(false)
    expect(await store.penalize(A, 's1', evidence({ estimate: Number.NaN }), 10)).toBe(false)
    expect(await store.penalize(A, 's1', { ...evidence(), behavior: 1 as unknown as string }, 10)).toBe(false)
    expect(await store.penalize(A, 's1', null as unknown as PenaltyEvidence, 10)).toBe(false)

    expect(readRaw(dir)).toBe(before)
  })

  it('backs off on an unknown version without penalizing', async () => {
    const dir = newDir()
    writeDoc(dir, { version: 2, entries: { [weightKey(A)]: { provider: 'provider-a', model: 'model-a', weight: 50 } }, audit: [] })
    const before = readRaw(dir)
    expect(await new WeightStore(dir).penalize(A, 's1', evidence(), 10)).toBe(false)
    expect(readRaw(dir)).toBe(before)
  })

  it('re-reads under the lock so separate instances merge their updates', async () => {
    const dir = newDir()
    const first = new WeightStore(dir)
    await first.sync([A], [row('provider-a', 'model-a', 50)])
    const second = new WeightStore(dir)

    expect(await first.penalize(A, 's1', evidence(), 20)).toBe(true)
    expect(await second.penalize(A, 's2', evidence(), 10)).toBe(true)
    expect(weights(dir, A)).toBe(20)

    const audit = auditOf(dir)
    expect(audit.map(entry => [entry.before, entry.after])).toEqual([[50, 30], [30, 20]])
  })

  it('serializes concurrent penalties from different sessions', async () => {
    const dir = newDir()
    const store = new WeightStore(dir)
    await store.sync([A], [row('provider-a', 'model-a', 100)])

    const results = await Promise.all([
      store.penalize(A, 's1', evidence(), 10),
      store.penalize(A, 's2', evidence(), 10),
    ])
    expect(results).toEqual([true, true])
    expect(weights(dir, A)).toBe(80)

    const transitions = auditOf(dir).map(entry => [entry.before, entry.after]).sort((x, y) => (x[0] as number) - (y[0] as number))
    expect(transitions).toEqual([[90, 80], [100, 90]])
  })

  it('backs off while a foreign lock is held', async () => {
    const dir = newDir()
    const store = new WeightStore(dir)
    await store.sync([A], [row('provider-a', 'model-a', 100)])
    const before = readRaw(dir)
    const lock = fileOf(dir) + '.lock'
    writeFileSync(lock, 'foreign-lock-holder')

    expect(await store.penalize(A, 's1', evidence(), 10)).toBe(false)
    expect(readRaw(dir)).toBe(before)
    expect(readFileSync(lock, 'utf8')).toBe('foreign-lock-holder')
  })

  it('preserves unknown fields through a penalty and keeps JSON formatted', async () => {
    const dir = newDir()
    writeDoc(dir, {
      version: 1,
      note: 'root note',
      entries: {
        [weightKey(A)]: {
          provider: 'provider-a', model: 'model-a', weight: 40,
          note: 'entry note', stats: { runs: 3 },
        },
      },
      audit: [],
    })
    const store = new WeightStore(dir)
    expect(await store.penalize(A, 's1', evidence(), 10)).toBe(true)

    const doc = readDoc(dir)
    expect(doc.note).toBe('root note')
    expect(entriesOf(dir)[weightKey(A)]).toMatchObject({ weight: 30, note: 'entry note', stats: { runs: 3 } })
    expect(readRaw(dir)).toContain('\n  "entries": {')
    expect(readRaw(dir)).toContain('\n  "audit": [')
  })
})

describe('weightKey', () => {
  it('keeps full strings and distinguishes effort', () => {
    expect(weightKey({ provider: 'p', model: 'm' })).toBe('p\u0000m\u0000')
    expect(weightKey({ provider: 'p', model: 'm', effort: 'low' })).toBe('p\u0000m\u0000low')
    expect(weightKey({ provider: 'P', model: 'm' })).not.toBe(weightKey({ provider: 'p', model: 'm' }))
    expect(weightKey({ provider: 'p ', model: 'm' })).not.toBe(weightKey({ provider: 'p', model: 'm' }))
  })

  it('accepts the maximum weight and rejects seeds above it', async () => {
    const dir = newDir()
    const store = new WeightStore(dir)
    expect(await store.sync([A], [row('provider-a', 'model-a', WEIGHT_MAX)])).toBeDefined()
    expect(weights(dir, A)).toBe(WEIGHT_MAX)
  })
})
