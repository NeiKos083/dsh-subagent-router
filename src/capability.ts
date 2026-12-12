/**
 * dsh-subagent-router — lazy capability resolution + tier→effort mapping (Phase B).
 *
 * The persistent {@link CapabilityStore} (Phase A) holds the heavy per-model
 * facts resolved from `llm.resolveModelInfo`. This module is the thin, pure
 * layer that decides WHEN to pay for a resolve and HOW a resolved record maps
 * onto a task tier:
 *
 *   - {@link resolveCapability} — LAZY (strategy A): a store hit returns with no
 *     network call; only a miss pays for one `resolveModelInfo`, then caches it.
 *     A resolve FAILURE returns `undefined` (the caller treats the route as
 *     having no externally-settable effort and passes no `reasoningEffort`),
 *     never throwing — effort is an optimization, not a correctness gate.
 *   - {@link effortForTier} — maps a task tier onto one of the model's
 *     externally-selectable efforts. A model with no selectable effort
 *     (`dynamicEffort`: the adapter self-adjusts, or the model has no effort
 *     concept) returns `undefined` so the caller NEVER forces an effort on it
 *     (host contract: provider/model change + `reasoningEffort === undefined`
 *     drops the inherited effort — forcing one on a dynamic model would pin it).
 *
 * Both functions are catalog-agnostic and fs-free: all persistence lives in the
 * injected store, all network in the injected llm surface, so they unit-test
 * with plain fakes.
 */
import type { CapabilityRecord, CapabilityStore } from './store.ts'

/** Task tier an effort is chosen for (mirrors the auto-selection AutoTier). */
export type EffortTier = 'trivial' | 'light' | 'standard' | 'complex'

/** Ordinal rung per tier: heavier task → higher rung → stronger effort. */
const TIER_LEVEL: Readonly<Record<EffortTier, number>> = { trivial: 0, light: 1, standard: 2, complex: 3 }

/** The minimal `llm.resolveModelInfo` surface capability resolution consumes. */
export interface CapabilityLlm {
  resolveModelInfo(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly reasoning?: { readonly efforts: ReadonlyArray<{ readonly id: string; readonly name: string }>; readonly defaultEffort?: string }
    readonly context?: { readonly contextWindow: number }
  }>
}

/**
 * Resolve (and cache) the capability record for one route, lazily.
 *
 * A store hit returns immediately with no resolve call — the whole point of the
 * persistent cache. A miss pays for exactly one `resolveModelInfo`, records the
 * derived {@link CapabilityRecord}, and returns it. Callers MUST pass an
 * already-authorized (provider, model): authorization is never cached here.
 *
 * Returns `undefined` when the resolve throws (provider gone, transport error):
 * the caller then delegates without an explicit effort, which is always safe.
 */
export async function resolveCapability(
  llm: CapabilityLlm,
  store: CapabilityStore,
  provider: string,
  model: string,
  now: () => number = () => Date.now(),
  signal?: AbortSignal,
  refresh = false,
): Promise<CapabilityRecord | undefined> {
  const cached = store.get(provider, model)
  if (!refresh && cached !== undefined) return cached
  let info: Awaited<ReturnType<CapabilityLlm['resolveModelInfo']>>
  try {
    info = await llm.resolveModelInfo(provider, model, signal)
  } catch {
    return undefined
  }
  const efforts = (info.reasoning?.efforts ?? []).map(effort => String(effort.id))
  const record: CapabilityRecord = {
    efforts,
    ...info.reasoning?.defaultEffort !== undefined ? { defaultEffort: String(info.reasoning.defaultEffort) } : {},
    dynamicEffort: efforts.length === 0,
    ...info.context?.contextWindow !== undefined ? { contextWindow: String(info.context.contextWindow) } : {},
    checkedAt: now(),
  }
  store.set(provider, model, record)
  return record
}

/**
 * Pick the reasoning effort for a task tier, or `undefined` when the model has
 * no externally-settable effort (dynamic / none) — in which case the caller
 * must pass no `reasoningEffort` at all.
 *
 * The host advertises efforts least→greatest. Map within the allowed prefix:
 * ordinary work stops at high (or before the first premium rung if high is
 * absent). Only affirmative exceptional difficulty may select an advertised
 * max; xhigh is never an automatic substitute for a missing max.
 */
export function effortForTier(record: CapabilityRecord | undefined, tier: EffortTier, allowMax = false): string | undefined {
  if (!record || record.dynamicEffort) return undefined
  const { efforts } = record
  if (allowMax) {
    const max = efforts.find(id => /^max$/i.test(id))
    if (max !== undefined) return max
  }
  const boundary = efforts.findIndex(id => /^(?:high|xhigh|max)$/i.test(id))
  const count = boundary < 0 ? efforts.length : boundary + (/^high$/i.test(efforts[boundary]!) ? 1 : 0)
  if (!count) return undefined
  return efforts[Math.round(TIER_LEVEL[tier] / 3 * (count - 1))]
}

/**
 * Effort-tag view for a route, from an ALREADY-CACHED record only (never
 * triggers a resolve — keeps the read-only catalog tool lazy). Shapes the
 * record into the catalog's advisory metadata.
 */
export function effortTag(record: CapabilityRecord | undefined): {
  efforts?: string[]
  defaultEffort?: string
  dynamicEffort?: boolean
} {
  if (record === undefined) return {}
  if (record.dynamicEffort) return { dynamicEffort: true }
  return {
    efforts: [...record.efforts],
    ...record.defaultEffort !== undefined ? { defaultEffort: record.defaultEffort } : {},
  }
}
