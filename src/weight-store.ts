/**
 * dsh-subagent-router — persistent per-route routing weights (Phase D).
 *
 * A weight is a 0..100 integer per fully-qualified route (provider + model +
 * optional effort); -1 means "seen, not rated". Mutations hold a cross-process
 * lock and re-read the file, so writers merge instead of clobbering. Unparseable
 * JSON is moved aside before rebuilding; a different version, malformed
 * entries/audit or an invalid stored weight backs off untouched. Unknown fields
 * survive every rewrite and the file is pretty-printed for hand editing.
 */
import { closeSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { defaultStoreDir, nodeStoreFs, type StoreFs } from './store.ts'

/** Schema version of `weights.json`. */
export const WEIGHT_STORE_VERSION = 1

/** Sentinel: route known, not rated yet. */
export const WEIGHT_UNSET = -1

/** Lowest real weight; penalties never go below it. */
export const WEIGHT_MIN = 0

/** Highest real weight (also the `initial` ceiling). */
export const WEIGHT_MAX = 100

/**
 * Total wait for a contended lock. A lock left by a crashed process is never
 * stolen by age — that races with a live holder — so it needs manual removal.
 */
export const LOCK_TIMEOUT_MS = 1_000

const LOCK_RETRY_MS = 20

/** A fully-qualified route. */
export interface Slot {
  readonly version?: string
  readonly provider: string
  readonly model: string
  readonly effort?: string
}

/** One resolved row: the slot plus its current weight (or -1). */
export interface Row extends Slot {
  readonly weight: number
}

/** Evidence attached to one penalty. */
export interface PenaltyEvidence {
  readonly run: string
  readonly estimate: number
  readonly actual: number
  readonly behavior: string
  readonly detail: string
}

/** One persisted penalty and the weight transition it caused. */
export interface WeightAuditEntry {
  readonly version?: string
  readonly at: number
  readonly session: string
  readonly provider: string
  readonly model: string
  readonly effort?: string
  /** Requested deduction (positive integer). */
  readonly amount: number
  /** Applied deduction, clamped by the 0 floor. */
  readonly applied: number
  readonly before: number
  readonly after: number
  readonly evidence: PenaltyEvidence
  readonly [key: string]: unknown
}

type UnknownRecord = Record<string, unknown>

interface DocumentState {
  /** Parsed root, re-spread on write so unknown top-level fields survive. */
  readonly root: UnknownRecord
  readonly entries: UnknownRecord
  readonly audit: unknown[]
}

interface Update<T> {
  readonly value: T
  readonly entries?: UnknownRecord
  readonly audit?: unknown[]
}

/**
 * Persistent per-route weights. Every operation re-reads under the lock, so
 * instances and processes never synchronize in memory.
 */
export class WeightStore {
  private readonly dir: string
  private readonly file: string
  private readonly lockFile: string
  private readonly fs: StoreFs = nodeStoreFs()

  constructor(dir: string = defaultStoreDir()) {
    this.dir = dir
    this.file = join(dir, 'weights.json')
    this.lockFile = this.file + '.lock'
  }

  /**
   * Return one row per slot in input order (duplicates included), storing -1
   * for unseen slots. `initial` may only seed -1 rows; existing weights are
   * ignored. A seed outside `slots`, a duplicate seed key or an invalid weight
   * rejects the whole call without writing. Bad input, an unknown version,
   * malformed document, invalid stored weight or lock timeout yields undefined.
   */
  async sync(slots: Slot[], initial?: Row[]): Promise<Row[] | undefined> {
    if (!Array.isArray(slots) || !slots.every(isSlot)) return undefined
    const unique = new Map<string, Slot>()
    for (const slot of slots) unique.set(weightKey(slot), slot)
    const seeds = seedMap(initial, unique)
    if (seeds === undefined) return undefined
    if (slots.length === 0) return []

    return this.update(state => {
      const entries = { ...state.entries }
      let changed = false
      for (const [key, slot] of unique) {
        const entry = asRecord(entries[key])
        if (entry === undefined) {
          entries[key] = composeEntry(undefined, slot, seeds.get(key) ?? WEIGHT_UNSET)
          changed = true
        } else if (storedWeight(entry.weight) === WEIGHT_UNSET && seeds.has(key)) {
          entries[key] = composeEntry(entry, slot, seeds.get(key)!)
          changed = true
        }
      }
      return {
        value: slots.map(slot => toRow(slot, readWeight(entries[weightKey(slot)]) ?? WEIGHT_UNSET)),
        ...(changed ? { entries } : {}),
      }
    })
  }

  /**
   * Apply a once-per-(session, route) penalty when the weight is positive and
   * actual > estimate, never below 0, and persist the evidence. Returns false
   * for duplicates, unrated/non-positive/absent routes, invalid input, an
   * unknown version or a lock/write failure.
   */
  async penalize(
    slot: Slot,
    session: string,
    evidence: PenaltyEvidence,
    amount: number,
  ): Promise<boolean> {
    if (!isSlot(slot)) return false
    if (typeof session !== 'string' || session.length === 0) return false
    if (!isEvidence(evidence) || !(evidence.actual > evidence.estimate)) return false
    if (!Number.isInteger(amount) || amount <= 0) return false

    const key = weightKey(slot)
    const result = await this.update<boolean>(state => {
      for (const raw of state.audit) {
        if (!isRecord(raw) || raw.session !== session) continue
        if (auditKey(raw) === key) return undefined
      }

      const entry = asRecord(state.entries[key])
      if (entry === undefined) return undefined
      const before = storedWeight(entry.weight)
      if (before === undefined || before <= WEIGHT_MIN) return undefined
      const after = Math.max(WEIGHT_MIN, before - amount)

      const auditEntry: WeightAuditEntry = {
        at: Date.now(),
        session,
        ...(slot.version && { version: slot.version }),
        provider: slot.provider,
        model: slot.model,
        ...(slot.effort === undefined ? {} : { effort: slot.effort }),
        amount,
        applied: before - after,
        before,
        after,
        evidence: { ...evidence },
      }
      return {
        value: true,
        entries: { ...state.entries, [key]: composeEntry(entry, slot, after) },
        audit: [...state.audit, auditEntry],
      }
    })
    return result === true
  }

  /** Lock, re-read, run `work`, and persist only when it changed something. */
  private async update<T>(
    work: (state: DocumentState) => Update<T> | undefined,
  ): Promise<T | undefined> {
    try {
      this.fs.ensureDir(this.dir)
    } catch {
      return undefined
    }
    const token = await this.acquireLock()
    if (token === undefined) return undefined
    try {
      const state = this.load()
      if (state === undefined) return undefined
      const outcome = work(state)
      if (outcome === undefined) return undefined
      if (outcome.entries !== undefined || outcome.audit !== undefined) {
        if (!this.save(state.root, outcome.entries ?? state.entries, outcome.audit ?? state.audit)) {
          return undefined
        }
      }
      return outcome.value
    } finally {
      this.releaseLock(token)
    }
  }

  /**
   * Only a missing file starts empty. Unreadable files, unknown versions,
   * malformed entries/audit and invalid stored weights back off; unparseable
   * JSON is preserved and rebuilt.
   */
  private load(): DocumentState | undefined {
    let raw: string
    try {
      raw = readFileSync(this.file, 'utf8')
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? emptyState() : undefined
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      parsed = undefined
    }
    if (!isRecord(parsed)) return this.preserveCorrupt() ? emptyState() : undefined
    if (parsed.version !== WEIGHT_STORE_VERSION) return undefined

    const entries = parsed.entries === undefined ? {} : parsed.entries
    if (!isRecord(entries) || !Object.values(entries).every(isEntry)) return undefined
    const audit = parsed.audit === undefined ? [] : parsed.audit
    if (!Array.isArray(audit) || !audit.every(isAuditEntry)) return undefined
    return { root: parsed, entries, audit }
  }

  /** Move the unreadable file aside; false when that is impossible. */
  private preserveCorrupt(): boolean {
    try {
      const stamp = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
      renameSync(this.file, this.file + '.corrupt-' + stamp)
      return true
    } catch {
      return false
    }
  }

  /** One atomic write, spreading the old root to keep unknown fields. */
  private save(root: UnknownRecord, entries: UnknownRecord, audit: unknown[]): boolean {
    const doc = {
      ...root,
      version: WEIGHT_STORE_VERSION,
      entries,
      audit,
      savedAt: Date.now(),
    }
    try {
      this.fs.write(this.file, JSON.stringify(doc, null, 2) + '\n')
      return true
    } catch {
      return false
    }
  }

  /** Acquire the lock file, waiting at most {@link LOCK_TIMEOUT_MS}. */
  private async acquireLock(): Promise<string | undefined> {
    const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`
    const deadline = Date.now() + LOCK_TIMEOUT_MS
    for (;;) {
      let fd: number
      try {
        fd = openSync(this.lockFile, 'wx', 0o600)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || Date.now() >= deadline) {
          return undefined
        }
        await delay(LOCK_RETRY_MS)
        continue
      }
      try {
        writeSync(fd, token)
        return token
      } catch {
        try { rmSync(this.lockFile, { force: true }) } catch { /* ignore */ }
        return undefined
      } finally {
        closeSync(fd)
      }
    }
  }

  /** Release only our own lock; a foreign lock is left alone. */
  private releaseLock(token: string): void {
    try {
      if (readFileSync(this.lockFile, 'utf8') !== token) return
      rmSync(this.lockFile, { force: true })
    } catch {
      /* best-effort cleanup */
    }
  }
}

/** Stable key for one route: full strings verbatim; a trailing empty effort. */
export function weightKey(slot: Slot): string {
  return slot.provider + '\u0000' + slot.model + '\u0000' + (slot.effort ?? '') + (slot.version ? '\u0000' + slot.version : '')
}

function emptyState(): DocumentState {
  return { root: { version: WEIGHT_STORE_VERSION }, entries: {}, audit: [] }
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asRecord(value: unknown): UnknownRecord | undefined {
  return isRecord(value) ? value : undefined
}

function isRouteText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.includes('\u0000')
}

function isSlot(value: unknown): value is Slot {
  if (!isRecord(value)) return false
  return (value.version === undefined || isRouteText(value.version)) && isRouteText(value.provider) && isRouteText(value.model)
    && (value.effort === undefined || isRouteText(value.effort))
}

function isSeed(value: unknown): value is Row {
  if (!isSlot(value)) return false
  const weight = (value as { weight?: unknown }).weight
  return typeof weight === 'number'
    && Number.isInteger(weight)
    && weight >= WEIGHT_MIN
    && weight <= WEIGHT_MAX
}

function isEvidence(value: unknown): value is PenaltyEvidence {
  if (!isRecord(value)) return false
  return typeof value.run === 'string'
    && typeof value.behavior === 'string'
    && typeof value.detail === 'string'
    && isFiniteNumber(value.estimate)
    && isFiniteNumber(value.actual)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** A stored weight is valid only as an integer in [-1, 100]. */
function storedWeight(value: unknown): number | undefined {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= WEIGHT_UNSET
    && value <= WEIGHT_MAX
    ? value
    : undefined
}

function readWeight(entry: unknown): number | undefined {
  const record = asRecord(entry)
  return record === undefined ? undefined : storedWeight(record.weight)
}

function isEntry(value: unknown): boolean {
  if (!isRecord(value)) return false
  return typeof value.provider === 'string'
    && typeof value.model === 'string'
    && (value.effort === undefined || typeof value.effort === 'string')
    && storedWeight(value.weight) !== undefined
}

function isAuditEntry(value: unknown): boolean {
  if (!isRecord(value)) return false
  return typeof value.session === 'string'
    && typeof value.provider === 'string'
    && typeof value.model === 'string'
    && (value.effort === undefined || typeof value.effort === 'string')
}

/** Validate `initial`: distinct keys, all inside `slots`, weights 0..100. */
function seedMap(initial: Row[] | undefined, slots: Map<string, Slot>): Map<string, number> | undefined {
  const seeds = new Map<string, number>()
  if (initial === undefined) return seeds
  if (!Array.isArray(initial)) return undefined
  for (const row of initial) {
    if (!isSeed(row)) return undefined
    const key = weightKey(row)
    if (!slots.has(key) || seeds.has(key)) return undefined
    seeds.set(key, row.weight)
  }
  return seeds
}

/** Rewrite known fields while preserving unknown entry fields. */
function composeEntry(
  entry: UnknownRecord | undefined,
  slot: Slot,
  weight: number,
): UnknownRecord {
  const next: UnknownRecord = {
    ...entry,
    provider: slot.provider,
    model: slot.model,
    weight,
  }
  if (slot.version) next.version = slot.version
  if (slot.effort === undefined) delete next.effort
  else next.effort = slot.effort
  return next
}

function toRow(slot: Slot, weight: number): Row {
  return {
    provider: slot.provider,
    model: slot.model,
    ...(slot.version && { version: slot.version }),
    ...(slot.effort === undefined ? {} : { effort: slot.effort }),
    weight,
  }
}

/** Recompute a persisted audit entry's route key (undefined when malformed). */
function auditKey(entry: UnknownRecord): string | undefined {
  if (typeof entry.provider !== 'string' || typeof entry.model !== 'string') return undefined
  if (entry.effort !== undefined && typeof entry.effort !== 'string') return undefined
  return weightKey({
    ...(typeof entry.version === 'string' && { version: entry.version }),
    provider: entry.provider,
    model: entry.model,
    ...(typeof entry.effort === 'string' && { effort: entry.effort }),
  })
}
