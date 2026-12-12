import { describe, it, expect } from 'vitest'
import {
  parsePlan,
  rankWeights,
  parseReview,
  REVIEW_BEHAVIORS,
  MAX_PLAN_ROWS,
  COMPLEX_MIN_WEIGHT,
  CLOSE_WEIGHT,
  MAX_DEMOTION,
  MIN_DEMOTION,
} from '../src/weight-policy.ts'
import type { Row } from '../src/weight-store.ts'

/** A row fixture; provider/model names drive meta.cost through modelMeta. */
function row(provider: string, model: string, weight: number, effort?: string): Row {
  return { provider, model, weight, ...effort === undefined ? {} : { effort } }
}

/** Project rows to "provider/model@effort" for compact order assertions. */
function ids(rows: Row[]): string[] {
  return rows.map(r => `${r.provider}/${r.model}${r.effort === undefined ? '' : '@' + r.effort}`)
}

/** A JSON string for an otherwise-valid plan, with one field changed. */
function planJson(patch: Record<string, unknown>): string {
  return JSON.stringify({ tier: 'standard', estimate: 1200, ...patch })
}

/** A bare JSON object with a valid review shape, overridable per test. */
function reviewJson(patch: Record<string, unknown>): string {
  return JSON.stringify({
    run: 'run-1',
    actual: 1500,
    behavior: 'tool-loop',
    detail: 'retried 4 times before the deadline',
    reviewed: true,
    attribution: 'child',
    ...patch,
  })
}

describe('parsePlan (strict JSON)', () => {
  it('accepts the minimal plan and omits initial when absent', () => {
    const plan = parsePlan('  {"tier":"standard","estimate":1200}  ')
    expect(plan).toEqual({ tier: 'standard', estimate: 1200 })
    expect(plan && 'initial' in plan).toBe(false)
  })

  it('accepts every tier and a positive safe-integer estimate', () => {
    for (const tier of ['trivial', 'light', 'standard', 'complex'] as const) {
      expect(parsePlan(planJson({ tier }))?.tier).toBe(tier)
    }
    expect(parsePlan(planJson({ estimate: 1 }))?.estimate).toBe(1)
    expect(parsePlan(planJson({ estimate: Number.MAX_SAFE_INTEGER }))?.estimate).toBe(Number.MAX_SAFE_INTEGER)
  })

  it('accepts and normalizes bounded rows, including weight 0 and 100', () => {
    const plan = parsePlan(planJson({
      initial: [
        { provider: ' p ', model: ' m ', weight: 0 },
        { provider: 'q', model: 'strong', weight: 100, effort: ' high ' },
      ],
    }))
    expect(plan?.initial).toEqual([
      { provider: 'p', model: 'm', weight: 0 },
      { provider: 'q', model: 'strong', weight: 100, effort: 'high' },
    ])
  })

  it('accepts an explicitly empty initial list', () => {
    expect(parsePlan(planJson({ initial: [] }))).toEqual({ tier: 'standard', estimate: 1200, initial: [] })
  })

  it(`accepts ${MAX_PLAN_ROWS} rows and rejects one more`, () => {
    const rows = Array.from({ length: MAX_PLAN_ROWS }, (_, i) => ({ provider: 'p', model: `m${i}`, weight: i % 101 }))
    expect(parsePlan(planJson({ initial: rows }))?.initial).toHaveLength(MAX_PLAN_ROWS)
    expect(parsePlan(planJson({ initial: [...rows, { provider: 'p', model: 'extra', weight: 1 }] }))).toBeUndefined()
  })

  it.each([
    ['not JSON', 'tier: standard'],
    ['code fence', '```json\n{"tier":"light","estimate":1}\n```'],
    ['trailing text', '{"tier":"light","estimate":1} done'],
    ['array', '[]'],
    ['null', 'null'],
    ['string', '"plan"'],
    ['missing tier', JSON.stringify({ estimate: 1 })],
    ['missing estimate', JSON.stringify({ tier: 'light' })],
    ['unknown tier', planJson({ tier: 'huge' })],
    ['estimate 0', planJson({ estimate: 0 })],
    ['negative estimate', planJson({ estimate: -1 })],
    ['fractional estimate', planJson({ estimate: 1.5 })],
    ['estimate above safe integer', planJson({ estimate: Number.MAX_SAFE_INTEGER + 1 })],
    ['estimate as string', planJson({ estimate: '1200' })],
    ['unknown top-level key', planJson({ extra: true })],
    ['initial null', planJson({ initial: null })],
    ['initial not an array', planJson({ initial: {} })],
  ])('rejects %s', (_label, raw) => {
    expect(parsePlan(raw)).toBeUndefined()
  })

  it.each([
    ['row missing weight', { provider: 'p', model: 'm' }],
    ['row weight negative', { provider: 'p', model: 'm', weight: -1 }],
    ['row weight fractional', { provider: 'p', model: 'm', weight: 1.5 }],
    ['row weight above 100', { provider: 'p', model: 'm', weight: 101 }],
    ['row weight as string', { provider: 'p', model: 'm', weight: '5' }],
    ['empty provider', { provider: ' ', model: 'm', weight: 5 }],
    ['empty model', { provider: 'p', model: '', weight: 5 }],
    ['provider with control char', { provider: 'p\u0000', model: 'm', weight: 5 }],
    ['unknown row key', { provider: 'p', model: 'm', weight: 5, note: 'x' }],
    ['empty effort', { provider: 'p', model: 'm', weight: 5, effort: ' ' }],
    ['non-string effort', { provider: 'p', model: 'm', weight: 5, effort: 2 }],
    ['row not an object', 7],
  ])('rejects %s in initial', (_label, entry) => {
    expect(parsePlan(planJson({ initial: [entry] }))).toBeUndefined()
  })
})

describe('rankWeights (targets, complex gate, near ties)', () => {
  it('drops non-positive, non-finite, and missing weights', () => {
    const input = [
      row('p', 'zero', 0),
      row('p', 'neg', -3),
      row('p', 'nan', Number.NaN),
      row('p', 'inf', Number.POSITIVE_INFINITY),
      row('p', 'ok', 12),
    ]
    expect(ids(rankWeights(input, 'light'))).toEqual(['p/ok'])
  })

  it('returns [] for an empty input and never mutates the input', () => {
    expect(rankWeights([], 'standard')).toEqual([])
    const input = [row('p', 'cheap-flash', 70), row('q', 'pricey-pro', 66)]
    const snapshot = JSON.stringify(input)
    const copy = input.map(r => ({ ...r }))
    rankWeights(input, 'standard')
    expect(JSON.stringify(input)).toBe(snapshot)
    expect(input).toEqual(copy)
  })

  it('trivial: closest weight at or above 25 first, then the rest strongest-first', () => {
    const ranked = rankWeights([
      row('p', 'a-pro', 100),
      row('p', 'b', 30),
      row('p', 'c', 25),
      row('p', 'd', 10),
    ], 'trivial')
    // 25 and 30 are both met and within 5 -> cost order (b is mid, c is mid) keeps input.
    expect(ids(ranked)).toEqual(['p/c', 'p/b', 'p/a-pro', 'p/d'])
  })

  it('trivial: when nothing reaches the target, the strongest comes first', () => {
    expect(ids(rankWeights([row('p', 'a', 20), row('p', 'b', 15), row('p', 'c', 1)], 'trivial')))
      .toEqual(['p/a', 'p/b', 'p/c'])
  })

  it('light: target is 45', () => {
    const ranked = rankWeights([row('p', 'a', 100), row('p', 'b', 70), row('p', 'c', 45), row('p', 'd', 44)], 'light')
    expect(ids(ranked)).toEqual(['p/c', 'p/b', 'p/a', 'p/d'])
  })

  it('standard: target is 65', () => {
    const ranked = rankWeights([row('p', 'a', 100), row('p', 'b', 66), row('p', 'c', 65), row('p', 'd', 64)], 'standard')
    expect(ids(ranked)).toEqual(['p/c', 'p/b', 'p/a', 'p/d'])
  })

  it('complex: only weights at or above 75 are eligible, highest first', () => {
    const ranked = rankWeights([
      row('p', 'a', 100),
      row('p', 'b', 90),
      row('p', 'c', 80),
      row('p', 'd', 75),
      row('p', 'e', 74),
    ], 'complex')
    expect(ids(ranked)).toEqual(['p/a', 'p/b', 'p/c', 'p/d'])
    expect(COMPLEX_MIN_WEIGHT).toBe(75)
  })

  it('complex: an empty result is allowed when nothing clears the gate', () => {
    expect(rankWeights([row('p', 'a', 74), row('p', 'b', 1)], 'complex')).toEqual([])
  })

  it('complex: a light-named model is not hard-excluded — only the weight gate applies', () => {
    expect(ids(rankWeights([row('p', 'tiny-flash', 80)], 'complex'))).toEqual(['p/tiny-flash'])
  })

  it('near tie within 5 points prefers the cheaper route', () => {
    // standard target 65: 65 (high cost) and 68 (low cost) are a near tie.
    const ranked = rankWeights([row('p', 'pricey-pro', 65), row('q', 'cheap-flash', 68)], 'standard')
    expect(ids(ranked)).toEqual(['q/cheap-flash', 'p/pricey-pro'])
    expect(CLOSE_WEIGHT).toBe(5)
  })

  it('a 6-point gap is not a near tie', () => {
    const ranked = rankWeights([row('p', 'pricey-pro', 65), row('q', 'cheap-flash', 71)], 'standard')
    expect(ids(ranked)).toEqual(['p/pricey-pro', 'q/cheap-flash'])
  })

  it('near tie after cost prefers the lower effort', () => {
    const ranked = rankWeights([
      row('p', 'balanced-a', 65, 'high'),
      row('q', 'balanced-b', 68, 'low'),
    ], 'standard')
    expect(ids(ranked)).toEqual(['q/balanced-b@low', 'p/balanced-a@high'])
  })

  it('near tie after cost and effort keeps input order', () => {
    const ranked = rankWeights([
      row('p', 'balanced-a', 70),
      row('q', 'balanced-b', 70),
    ], 'standard')
    expect(ids(ranked)).toEqual(['p/balanced-a', 'q/balanced-b'])
  })

  it('complex near ties also prefer the cheaper route', () => {
    const ranked = rankWeights([row('p', 'pricey-pro', 100), row('q', 'cheap-flash', 96)], 'complex')
    expect(ids(ranked)).toEqual(['q/cheap-flash', 'p/pricey-pro'])
  })

  it('exact ties outside a cluster stay in weight order', () => {
    const ranked = rankWeights([row('p', 'a', 50), row('q', 'b', 44)], 'standard')
    expect(ids(ranked)).toEqual(['p/a', 'q/b'])
  })
})

describe('parseReview (evidence-gated, bounded demotion)', () => {
  it('accepts a valid child-overrun review and computes the demotion', () => {
    const review = parseReview(reviewJson({}), 1000)
    expect(review).toEqual({
      run: 'run-1',
      actual: 1500,
      behavior: 'tool-loop',
      detail: 'retried 4 times before the deadline',
      amount: 5,
    })
  })

  it('trims the run id and detail', () => {
    const review = parseReview(reviewJson({ run: ' run-9 ', detail: ' 3 retries after timeout ' }), 1000)
    expect(review?.run).toBe('run-9')
    expect(review?.detail).toBe('3 retries after timeout')
  })

  it('accepts every behavior in the enum and rejects fallback', () => {
    for (const behavior of REVIEW_BEHAVIORS) {
      expect(parseReview(reviewJson({ behavior }), 1000)?.behavior).toBe(behavior)
    }
    expect(REVIEW_BEHAVIORS).toContain('invalid-proof')
    expect(REVIEW_BEHAVIORS).not.toContain('fallback')
    expect(parseReview(reviewJson({ behavior: 'fallback' }), 1000)).toBeUndefined()
  })

  it('accepts numbers, quoted artifacts, and paths as evidence', () => {
    expect(parseReview(reviewJson({ detail: 'stopped after 12 calls' }), 1000)).toBeDefined()
    expect(parseReview(reviewJson({ detail: 'reran `npm test` twice' }), 1000)).toBeDefined()
    expect(parseReview(reviewJson({ detail: 'failed in src/run.ts at step 3' }), 1000)).toBeDefined()
  })

  it.each([
    ['not JSON', 'review: ok'],
    ['code fence', '```json\n' + reviewJson({}) + '\n```'],
    ['trailing text', reviewJson({}) + ' extra'],
    ['array', '[]'],
    ['unknown key', reviewJson({ extra: true })],
    ['missing run', reviewJson({ run: undefined })],
    ['empty run', reviewJson({ run: '   ' })],
    ['control char in run', reviewJson({ run: 'r\u0000' })],
    ['actual equal to estimate', reviewJson({ actual: 1000 })],
    ['actual below estimate', reviewJson({ actual: 999 })],
    ['fractional actual', reviewJson({ actual: 1000.5 })],
    ['actual above safe integer', reviewJson({ actual: Number.MAX_SAFE_INTEGER + 1 })],
    ['reviewed false', reviewJson({ reviewed: false })],
    ['reviewed as string', reviewJson({ reviewed: 'true' })],
    ['attribution parent', reviewJson({ attribution: 'parent' })],
    ['attribution missing', reviewJson({ attribution: undefined })],
    ['unknown behavior', reviewJson({ behavior: 'slow' })],
    ['short detail', reviewJson({ detail: 'oops' })],
    ['detail without evidence', reviewJson({ detail: 'the child just took too long overall' })],
    ['non-string detail', reviewJson({ detail: 42 })],
  ])('rejects %s', (_label, raw) => {
    expect(parseReview(raw, 1000)).toBeUndefined()
  })

  it.each([
    ['estimate 0', 0],
    ['negative estimate', -100],
    ['fractional estimate', 1000.5],
    ['estimate above safe integer', Number.MAX_SAFE_INTEGER + 1],
    ['non-finite estimate', Number.POSITIVE_INFINITY],
  ])('rejects %s', (_label, estimate) => {
    expect(parseReview(reviewJson({}), estimate)).toBeUndefined()
  })

  it('clamps the demotion to the bounded range and stays monotonic', () => {
    expect(parseReview(reviewJson({ actual: 1001 }), 1000)?.amount).toBe(MIN_DEMOTION)
    expect(parseReview(reviewJson({ actual: 1100 }), 1000)?.amount).toBe(1)
    expect(parseReview(reviewJson({ actual: 1600 }), 1000)?.amount).toBe(6)
    expect(parseReview(reviewJson({ actual: 3100 }), 1000)?.amount).toBe(MAX_DEMOTION)
    expect(parseReview(reviewJson({ actual: 1_000_000 }), 1000)?.amount).toBe(MAX_DEMOTION)
    expect(MAX_DEMOTION).toBe(20)
  })
})
