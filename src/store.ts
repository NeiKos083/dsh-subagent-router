/**
 * dsh-subagent-router — persistent model-capability cache (Phase A).
 *
 * The live catalog is cheap to LIST (`llm.listModels` → id/name only) but the
 * capability facts we need per model — notably whether a model exposes
 * externally-selectable reasoning efforts (`llm.resolveModelInfo(...).reasoning`)
 * — require a heavier per-model resolve. Re-resolving every model on every
 * session wastes tokens and latency. This module persists the resolved
 * capability facts to disk so a later session reuses them until the catalog
 * actually changes.
 *
 * Invalidation is conservative — a stale capability record is worse than a
 * miss, so the cache is dropped when ANY of these hold:
 *   - the catalog fingerprint (sorted provider/model id list) changed,
 *   - the host emitted `llm/adapters-updated` (handled by the caller, which
 *     calls {@link CapabilityStore.clear}),
 *   - the record is older than the TTL (default 7 days), or
 *   - the on-disk file is missing / unparseable / a version mismatch.
 *
 * Authorization is NEVER cached: the Session policy filter runs live on every
 * read (callers pass already-authorized routes in), so a persisted record can
 * never widen what a Session may delegate to.
 *
 * The plugin runs on the host plane (not the tool sandbox), so Node fs/path
 * are available here exactly as `catalog.ts` already uses `node:http`.
 */
import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

/** Cache schema version — bump on any shape change to force a cold rebuild. */
export const STORE_VERSION = 1

/** Default record lifetime: 7 days in milliseconds. */
export const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** Capability facts resolved for one (provider, model) route. */
export interface CapabilityRecord {
  /**
   * Externally-selectable reasoning effort ids (from
   * `LlmResolvedModelInfo.reasoning.efforts`). An EMPTY array means the model
   * has no externally-settable effort — it is either dynamic (self-adjusting)
   * or has no effort concept — so callers must NOT pass a reasoningEffort for it.
   */
  readonly efforts: readonly string[]
  /** Adapter-configured default effort, when the model exposes one. */
  readonly defaultEffort?: string
  /** True when the model has no externally-settable effort (efforts empty). */
  readonly dynamicEffort: boolean
  /** Known context-window label when the adapter reports one. */
  readonly contextWindow?: string
  /** Wall-clock ms when this record was resolved. */
  readonly checkedAt: number
}

/** The on-disk document. */
export interface StoreDocument {
  readonly version: number
  /** Sorted "provider/model" id list signature of the catalog at save time. */
  readonly fingerprint: string
  /** Keyed by `provider + "\u0000" + model`. */
  readonly entries: Record<string, CapabilityRecord>
  /** Wall-clock ms the document was last written. */
  readonly savedAt: number
}

/** The fs surface the store needs; injectable so tests never touch disk. */
export interface StoreFs {
  read(path: string): string | undefined
  write(path: string, data: string): void
  remove(path: string): void
  ensureDir(path: string): void
}

/** Default fs backed by Node, with atomic temp+rename writes. */
export function nodeStoreFs(): StoreFs {
  return {
    read(path) {
      try {
        return readFileSync(path, 'utf8')
      } catch {
        return undefined
      }
    },
    write(path, data) {
      const tmp = path + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp'
      writeFileSync(tmp, data, { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, path)
    },
    remove(path) {
      try {
        rmSync(path, { force: true })
      } catch { /* ignore */ }
    },
    ensureDir(path) {
      mkdirSync(path, { recursive: true, mode: 0o700 })
    },
  }
}

/** Resolve the plugin's persistent data directory under the dsh home. */
export function defaultStoreDir(env: Record<string, string | undefined> = process.env): string {
  const home = env.DSH_HOME
    ?? (env.USERPROFILE !== undefined ? join(env.USERPROFILE, '.dsh') : undefined)
    ?? (env.HOME !== undefined ? join(env.HOME, '.dsh') : undefined)
    ?? '.'
  return join(home, 'plugin-data', 'dsh-subagent-router')
}

/** Compose the key for one route. */
export function routeKey(provider: string, model: string): string {
  return provider + '\u0000' + model
}

/**
 * Compute the catalog fingerprint from the full (provider, model) id list.
 * Order-independent: ids are sorted so provider listing order cannot churn it.
 */
export function catalogFingerprint(routes: ReadonlyArray<{ provider: string; model: string }>): string {
  return [...routes]
    .map(route => route.provider + '/' + route.model)
    .sort()
    .join('\n')
}

/**
 * Persistent capability cache. Holds an in-memory view loaded from disk and
 * flushes atomically on write. One instance per plugin fiber.
 */
export class CapabilityStore {
  private doc: StoreDocument
  private readonly path: string
  private dirty = false

  constructor(
    private readonly fs: StoreFs = nodeStoreFs(),
    dir: string = defaultStoreDir(),
    private readonly ttlMs: number = DEFAULT_TTL_MS,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.path = join(dir, 'catalog.json')
    this.doc = this.load(dir)
  }

  /** Load from disk, tolerating any corruption by starting empty. */
  private load(dir: string): StoreDocument {
    try {
      this.fs.ensureDir(dir)
    } catch { /* a non-writable dir just means no persistence */ }
    const raw = this.fs.read(this.path)
    const empty: StoreDocument = { version: STORE_VERSION, fingerprint: '', entries: {}, savedAt: 0 }
    if (raw === undefined) return empty
    try {
      const parsed = JSON.parse(raw) as Partial<StoreDocument>
      if (parsed.version !== STORE_VERSION
        || typeof parsed.fingerprint !== 'string'
        || typeof parsed.entries !== 'object' || parsed.entries === null) {
        return empty
      }
      return {
        version: STORE_VERSION,
        fingerprint: parsed.fingerprint,
        entries: parsed.entries as Record<string, CapabilityRecord>,
        savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0,
      }
    } catch {
      return empty
    }
  }

  /**
   * Reconcile against the current catalog fingerprint: when it differs, the
   * topology changed, so every cached record is dropped. Call once before a
   * batch of {@link get} lookups.
   */
  reconcile(fingerprint: string): void {
    if (this.doc.fingerprint !== fingerprint) {
      this.doc = { version: STORE_VERSION, fingerprint, entries: {}, savedAt: this.doc.savedAt }
      this.dirty = true
    }
  }

  /** A fresh (non-expired) record for a route, or undefined on miss/expiry. */
  get(provider: string, model: string): CapabilityRecord | undefined {
    const record = this.doc.entries[routeKey(provider, model)]
    if (record === undefined) return undefined
    if (this.now() - record.checkedAt > this.ttlMs) return undefined
    return record
  }

  /** Insert or replace a route's capability record. */
  set(provider: string, model: string, record: CapabilityRecord): void {
    this.doc = {
      ...this.doc,
      entries: { ...this.doc.entries, [routeKey(provider, model)]: record },
    }
    this.dirty = true
  }

  /** Drop every record (e.g. on `llm/adapters-updated`). */
  clear(): void {
    this.doc = { version: STORE_VERSION, fingerprint: '', entries: {}, savedAt: this.doc.savedAt }
    this.dirty = true
  }

  /** Atomically persist pending changes; a no-op when nothing changed. */
  flush(): void {
    if (!this.dirty) return
    this.doc = { ...this.doc, savedAt: this.now() }
    try {
      this.fs.write(this.path, JSON.stringify(this.doc))
      this.dirty = false
    } catch { /* persistence is best-effort; keep the in-memory view */ }
  }

  /** Current in-memory document (for diagnostics / tests). */
  snapshot(): StoreDocument {
    return this.doc
  }
}
