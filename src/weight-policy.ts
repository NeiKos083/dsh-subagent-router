/**
 * dsh-subagent-router — weight learning policy (pure, strict).
 *
 * The planner and the post-run reviewer both emit JSON into the router. This
 * module is the trust boundary: it validates that JSON strictly, then turns it
 * into the two decisions the store cannot make for itself:
 *
 *   - {@link parsePlan} — accept a plan only when it is a bare JSON object with
 *     exactly the expected keys, a known tier, a positive safe-integer
 *     estimate, and (optionally) up to {@link MAX_PLAN_ROWS} well-formed weight
 *     rows. Anything else is `undefined`; malformed plans are never partially
 *     applied.
 *   - {@link rankWeights} — rank positive rows for a task tier. Each tier has a
 *     target weight (trivial 25, light 45, standard 65, complex 75). Cheaper
 *     tiers prefer the row CLOSEST to their target from above, so a cheap task
 *     does not buy a 100-weight route; when nothing reaches the target the
 *     strongest available row wins. Complex work is gated at weight ≥ 75 and
 *     ranked by the highest weight. Rows within {@link CLOSE_WEIGHT} points of
 *     each other are near-ties: cheaper, then lower-effort, then input order.
 *     If nothing is eligible the result is EMPTY — the caller must dispatch
 *     nothing rather than send hard work to a weak route.
 *   - {@link parseReview} — accept a demotion only when a CHILD-attributed run
 *     exceeded its estimate, a concrete overspend behavior is named, and the
 *     detail carries review evidence. The demotion amount is computed from the
 *     overspend ratio and clamped, so one bad run can never walk a weight to
 *     zero or invert the ranking by itself.
 *
 * Weight scale: a route's weight is a 0–100 preference score (higher = more
 * suitable). All functions are pure and never mutate their inputs.
 */
import type { EffortTier } from './capability.ts'
import type { Row } from './weight-store.ts'
import { modelMeta } from './meta.ts'

/** A growth plan produced before dispatch and reviewed after the run. */
export interface Plan {
  /** Task difficulty tier the plan was priced for. */
  tier: EffortTier
  /** Expected cost (tokens / credits — the caller's unit); positive safe integer. */
  estimate: number
  /** Candidate routes with their initial weights; omitted when not supplied. */
  initial?: Row[]
}

/** Concrete overspend behaviors a review may name. */
export const REVIEW_BEHAVIORS = [
  'retry-storm',
  'tool-loop',
  'scope-creep',
  'manual-repair',
  'output-rejected',
  'invalid-proof',
] as const

/** A concrete overspend behavior (see {@link REVIEW_BEHAVIORS}). */
export type ReviewBehavior = typeof REVIEW_BEHAVIORS[number]

/** The validated outcome of a post-run review. */
export interface Review {
  /** Child run id the review is about. */
  run: string
  /** Actual cost; always greater than the plan estimate. */
  actual: number
  /** Named overspend behavior. */
  behavior: ReviewBehavior
  /** Concrete review evidence (counts, paths, quoted output). */
  detail: string
  /** Bounded weight demotion in weight points (0–100 scale). */
  amount: number
}

/** Every tier a plan may declare. */
export const PLAN_TIERS: readonly EffortTier[] = ['trivial', 'light', 'standard', 'complex']

/** Largest weight on the 0–100 scale. */
export const MAX_WEIGHT = 100

/** Largest accepted `initial` list — keeps a hostile plan bounded. */
export const MAX_PLAN_ROWS = 4096

/** Weight a route needs before it may take complex work. */
export const COMPLEX_MIN_WEIGHT = 75

/**
 * Weight each tier aims for. Cheaper tiers take the closest row at or above
 * the target; complex uses {@link COMPLEX_MIN_WEIGHT} as a floor and ranks by
 * the highest weight.
 */
export const TIER_TARGET: Readonly<Record<EffortTier, number>> = {
  trivial: 25,
  light: 45,
  standard: 65,
  complex: COMPLEX_MIN_WEIGHT,
}

/** Weight difference at or below which two rows count as "close". */
export const CLOSE_WEIGHT = 5

/** Smallest demotion a valid review may apply. */
export const MIN_DEMOTION = 1

/** Largest demotion one review may apply. */
export const MAX_DEMOTION = 20

/** Shortest detail that can plausibly carry evidence. */
const MIN_DETAIL_LENGTH = 8

/** Evidence: a count/number, a quoted artifact, or a slash/backslash path. */
const EVIDENCE = /[0-9]|`[^`]+`|[A-Za-z0-9_.-]+(?:[\\/][A-Za-z0-9_.-]+)+/

const COST_RANK = { low: 0, mid: 1, high: 2 } as const

/**
 * Effort ordering, low → high. Missing effort counts as the provider default
 * (lowest); unknown ids sit at the middle so they neither beat an explicit low
 * nor lose to an explicit max in a cost tie.
 */
const EFFORT_RANK: Readonly<Record<string, number>> = {
  none: 0, off: 0,
  minimal: 1, min: 1, low: 1,
  medium: 2, mid: 2, moderate: 2,
  high: 3,
  xhigh: 4, extra: 4,
  max: 5,
}

function effortRank(effort: string | undefined): number {
  if (effort === undefined) return 0
  return EFFORT_RANK[effort.trim().toLowerCase()] ?? 3
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isText(value: unknown): value is string {
  return typeof value === 'string'
}

function hasControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value)
}

function isRouteText(value: unknown): value is string {
  return isNonEmptyText(value) && !hasControlChars(value)
}

function isTier(value: unknown): value is EffortTier {
  return typeof value === 'string' && (PLAN_TIERS as readonly string[]).includes(value)
}

function isBehavior(value: unknown): value is ReviewBehavior {
  return typeof value === 'string' && (REVIEW_BEHAVIORS as readonly string[]).includes(value)
}

/** Parse a bare JSON object; whitespace is fine, fences / trailing text are not. */
function parseObject(raw: string): Record<string, unknown> | undefined {
  if (typeof raw !== 'string') return undefined
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return undefined
  }
  return isRecord(value) ? value : undefined
}

/** Required keys present and every key in the allowed set. */
function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const allowed = new Set([...required, ...optional])
  if (!Object.keys(value).every(key => allowed.has(key))) return false
  return required.every(key => Object.hasOwn(value, key))
}

/** Validate and normalize one plan row. */
function parseRow(value: unknown): Row | undefined {
  if (!isRecord(value)) return undefined
  if (!exactKeys(value, ['provider', 'model', 'weight'], ['effort', 'version'])) return undefined
  const { provider, model, weight, effort, version } = value
  if (version !== undefined && !isRouteText(version)) return undefined
  if (!isRouteText(provider) || !isRouteText(model)) return undefined
  if (typeof weight !== 'number' || !Number.isSafeInteger(weight) || weight < 0 || weight > MAX_WEIGHT) return undefined
  if (effort !== undefined && !isRouteText(effort)) return undefined
  return {
    ...(typeof version === 'string' && { version }),
    provider: provider.trim(),
    model: model.trim(),
    weight,
    ...(typeof effort === 'string' && { effort: effort.trim() }),
  }
}

/**
 * Parse a plan from bare JSON. Strict: unknown/missing keys, an unknown tier,
 * a non-positive/non-safe-integer estimate, oversized row lists, and malformed
 * rows all yield `undefined` (never a throw, never a partial plan).
 */
export function parsePlan(raw: string): Plan | undefined {
  const value = parseObject(raw)
  if (value === undefined) return undefined
  if (!exactKeys(value, ['tier', 'estimate'], ['initial'])) return undefined
  if (!isTier(value.tier)) return undefined
  if (!isPositiveSafeInt(value.estimate)) return undefined

  if (value.initial === undefined) return { tier: value.tier, estimate: value.estimate }
  if (!Array.isArray(value.initial) || value.initial.length > MAX_PLAN_ROWS) return undefined
  const initial: Row[] = []
  for (const entry of value.initial) {
    const row = parseRow(entry)
    if (row === undefined) return undefined
    initial.push(row)
  }
  return { tier: value.tier, estimate: value.estimate, initial }
}

type Meta = ReturnType<typeof modelMeta>

/** Near-tie order: cheaper route, then lower effort; weight order stays stable. */
function compareClose(a: { row: Row; meta: Meta }, b: { row: Row; meta: Meta }): number {
  const cost = COST_RANK[a.meta.cost] - COST_RANK[b.meta.cost]
  if (cost !== 0) return cost
  return effortRank(a.row.effort) - effortRank(b.row.effort)
}

/**
 * Sort one monotonic run and re-order each close-weight cluster. `direction`
 * is +1 for ascending public weights and -1 for descending ones.
 */
function rankRun(
  entries: Array<{ row: Row; index: number; meta: Meta }>,
  direction: 1 | -1,
): Row[] {
  entries.sort((a, b) => direction === 1
    ? a.row.weight - b.row.weight || a.index - b.index
    : b.row.weight - a.row.weight || a.index - b.index)
  const ranked: Row[] = []
  let start = 0
  while (start < entries.length) {
    const edge = entries[start]!.row.weight
    let end = start + 1
    while (end < entries.length && Math.abs(entries[end]!.row.weight - edge) <= CLOSE_WEIGHT) end += 1
    const cluster = entries.slice(start, end)
    cluster.sort(compareClose)
    for (const entry of cluster) ranked.push(entry.row)
    start = end
  }
  return ranked
}

/**
 * Rank candidate rows for a task tier (best first), never mutating the input.
 *
 * 1. Drop non-finite / non-positive weights.
 * 2. Complex gate: keep only weight ≥ {@link COMPLEX_MIN_WEIGHT}; no model-name
 *    exclusion. If none survive, return [].
 * 3. trivial/light/standard: rows at or above the tier target come first,
 *    closest target first; rows below the target follow, strongest first.
 *    Complex: highest weight first.
 * 4. Rows within {@link CLOSE_WEIGHT} points form a near-tie cluster ordered
 *    by cost, then low effort, then caller input order.
 */
export function rankWeights(rows: Row[], tier: EffortTier): Row[] {
  const eligible: Array<{ row: Row; index: number; meta: Meta }> = []
  rows.forEach((row, index) => {
    if (typeof row.weight !== 'number' || !Number.isFinite(row.weight) || row.weight <= 0) return
    if (tier === 'complex' && row.weight < COMPLEX_MIN_WEIGHT) return
    eligible.push({ row, index, meta: modelMeta(row.model) })
  })

  if (tier === 'complex') return rankRun(eligible, -1)

  const target = TIER_TARGET[tier]
  const met = eligible.filter(entry => entry.row.weight >= target)
  const unmet = eligible.filter(entry => entry.row.weight < target)
  return [...rankRun(met, 1), ...rankRun(unmet, -1)]
}

/**
 * Parse a post-run review. A demotion requires ALL of: a bare JSON object with
 * exactly the expected keys, a non-empty child run id, a positive safe-integer
 * actual cost strictly above `estimate`, `reviewed: true`,
 * `attribution: 'child'`, a known behavior, and detail that carries concrete
 * evidence (a number, a quoted artifact, or a path). Any failure returns
 * `undefined`.
 *
 * The demotion amount is computed here — never trusted from the reviewer — as
 * `ceil((actual - estimate) * 10 / estimate)` (integer-safe, no floating
 * ratio) clamped to [{@link MIN_DEMOTION}, {@link MAX_DEMOTION}].
 */
export function parseReview(raw: string, estimate: number): Review | undefined {
  if (!isPositiveSafeInt(estimate)) return undefined
  const value = parseObject(raw)
  if (value === undefined) return undefined
  if (!exactKeys(value, ['run', 'actual', 'behavior', 'detail', 'reviewed', 'attribution'])) return undefined
  if (!isRouteText(value.run)) return undefined
  if (!isPositiveSafeInt(value.actual) || value.actual <= estimate) return undefined
  if (value.reviewed !== true) return undefined
  if (value.attribution !== 'child') return undefined
  if (!isBehavior(value.behavior)) return undefined
  if (!isText(value.detail)) return undefined
  const detail = value.detail.trim()
  if (detail.length < MIN_DETAIL_LENGTH || !EVIDENCE.test(detail)) return undefined

  const amount = Math.min(MAX_DEMOTION, Math.max(MIN_DEMOTION, Math.ceil(((value.actual - estimate) * 10) / estimate)))
  return {
    run: value.run.trim(),
    actual: value.actual,
    behavior: value.behavior,
    detail,
    amount,
  }
}
