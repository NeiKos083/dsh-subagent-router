import type { Context } from '@deepseek-ai/cordis'
import type { SubagentActivation } from '@deepseek-ai/dsh-subagent'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ResolvedModelPickerConfig } from './index.ts'
import { blocked, filterAllowedModels, isProviderAllowed, OPEN_SCOPE, type RouteScope } from './authorization.ts'
import { orderedProviders } from './selection.ts'
import { taskProfile, type TaskType } from './assignments.ts'
import { resolveCapability, type EffortTier } from './capability.ts'
import { CapabilityStore } from './store.ts'
import { WeightStore, type Row, type Slot } from './weight-store.ts'
import { parsePlan, parseReview, rankWeights } from './weight-policy.ts'
import type { RouteHealthStore } from './health.ts'

export const routingPrompt =
  ' With weighted routing, inspect subagent_models before delegating. Never claim live knowledge of ability; use records and visible task signals only.'
  + ' The parent must send decision as JSON text to subagent_recommend and subagent_model(auto): {"tier":"complex","estimate":4000,"initial":[{"provider":"p","model":"m","effort":"high","weight":80}]}.'
  + ' Estimate child output tokens before launch, not a cap. Rate every -1 in scope once by public positioning/community reputation as uncertain priors, not benchmarks; integer 0 (avoid) to 100, separately per exact version and effort, copy version exactly if present and omit effort for dynamic. Do not guess unknowns; keep those tasks local.'
  + ' Judge the requested work, not quoted words: trivial checklist (~25), light extraction (~45), standard implementation (~65), complex novel proof, offline contest core derivation or expensive rework (needs 75+). Keep core reasoning local if no suitable route. Never bypass abstention.'
  + ' After settlement inspect work and subagent_models reviews. Only if measured output exceeds estimate AND a concrete child-caused mistake is verified, submit review JSON text via subagent_models. Cite reproducible evidence, no secrets; never penalize difficulty, outages, unclear instructions or budget alone.'

export const decisionParam = {
  type: 'string',
  description: 'Weighted auto JSON text: {tier: trivial|light|standard|complex, estimate: positive output tokens, initial?: [{provider,model,version?,effort?,weight:0..100}]}. Rate -1 only. Invalid JSON falls back to legacy.',
} as const

export const reviewParam = {
  type: 'string',
  description: 'Optional parent review JSON text: {run,behavior,detail,reviewed:true,attribution:"child"}. Use a listed over-budget run, behavior invalid-proof|retry-storm|tool-loop|scope-creep|manual-repair|output-rejected, detail of 8+ characters with a count, backtick quote or path. Actual tokens come from session events.',
} as const

type Receipt = { slot: Slot; estimate: number; actual: number }
type Pick = Slot & { tier: EffortTier; reason: string; taskType?: TaskType }
export function identity(provider: string, model: string, name: string): Slot {
  // A stable adapter alias may hide an upgrade visible only in the display name.
  return { provider, model, ...(name && name !== model ? { version: name } : {}) }
}

export type Weighted = { slot?: Slot; picks: Pick[]; estimate?: number; note?: string }

export class WeightRouter {
  readonly capabilities = new CapabilityStore()
  private readonly registry = new WeightStore()
  private readonly receipts = new Map<string, Map<string, Receipt>>()
  private scan?: Promise<void>

  constructor(private ctx: Context, private config: () => ResolvedModelPickerConfig) {}

  refresh(): void {
    if (!this.config().weightedRouting) return
    this.scan = this.collect(OPEN_SCOPE, undefined, undefined, true).then(async slots => {
      if (!this.config().weightedRouting || !slots.length) return
      this.capabilities.flush()
      await this.registry.sync(slots)
    }).catch(() => { /* a broken adapter must not block mounting */ })
  }

  private async collect(scope: RouteScope, provider?: string, signal?: AbortSignal, refresh = false, health?: RouteHealthStore) {
    const llm = this.ctx.get('llm')
    const slots: Slot[] = []
    if (!llm || !llm.resolveModelInfo) return slots
    const ids = orderedProviders(llm.listProviders().map(p => p.id), this.config().autoProviderOrder)
    for (const id of ids) {
      if ((provider !== undefined && provider !== id) || !isProviderAllowed(scope, id) || health?.isHealthy(id) === false) continue
      try {
        for (const { id: model, name } of filterAllowedModels(scope, id, await llm.listModels(id))) {
          signal?.throwIfAborted()
          const record = await resolveCapability(llm, this.capabilities, id, model, Date.now, signal, refresh)
          if (!record) continue
          const slot = identity(id, model, name)
          if (record.dynamicEffort) slots.push(slot)
          else for (const effort of new Set(record.efforts)) {
            if (!blocked(scope.blacklist, id, model, effort)) slots.push({ ...slot, effort })
          }
        }
      } catch { signal?.throwIfAborted() }
    }
    return slots
  }

  async choose(task: string, fallbackTier: EffortTier, raw: string | undefined, scope: RouteScope,
    provider: string | undefined, health: RouteHealthStore, signal: AbortSignal, session?: Session): Promise<Weighted | undefined> {
    const config = this.config()
    if (!config.weightedRouting) return
    const plan = raw === undefined ? undefined : parsePlan(raw)
    if (raw !== undefined && !plan) return
    const profile = taskProfile(task)
    const coreReasoning = !profile.costTier && /核心推导|算法证明|novel proof|core derivation/i.test(task.split(/[：:]/, 1)[0]!)
    const tier = profile.costTier === 'complex' || coreReasoning ? 'complex' : plan?.tier ?? profile.costTier ?? fallbackTier
    // Keep explicit operator policy ahead of inferred preferences.
    if ((profile.type && config.taskAssignments[profile.type]?.length) || config.autoTierPicks?.[tier]?.length || config.autoTierPolicy?.[tier]) return
    try {
      await this.scan
      const slots = await this.collect(scope, provider, signal, false, health)
      if (!slots.length) return plan ? { picks: [], note: 'Not delegated: no healthy authorized slots discovered.' } : undefined
      const rows = await this.registry.sync(slots, session?.header?.origin === 'subagent' ? undefined : plan?.initial)
      if (!rows) return
      if (rows.some(r => r.weight === -1)) return { picks: [], note: 'Not delegated: inspect subagent_models and supply initial ratings for all -1 slots.' }
      const eligible = rows.filter(row => profile.allowMax || !/^(max|xhigh)$/i.test(row.effort ?? ''))
      const ranked = rankWeights(eligible, tier)
      const picks = ranked.map(({ provider, model, effort, weight }) => ({
        provider, model, ...(effort && { effort }), tier, ...(profile.type && { taskType: profile.type }),
        reason: 'weight=' + weight + ' tier=' + tier + (plan ? ' estimate=' + plan.estimate : ''),
      }))
      return { picks, slot: ranked[0], estimate: plan?.estimate, ...(!picks.length && { note: 'Not delegated: no suitable positive weight. Keep this task local.' }) }
    } catch { signal.throwIfAborted(); return }
  }

  async ready(): Promise<void> { await this.scan }

  async catalog(slots: Slot[]): Promise<Row[] | undefined> {
    return slots.length ? this.registry.sync(slots) : undefined
  }

  track(session: Session | undefined, child: SubagentActivation, slot: Slot, estimate: number): void {
    if (!session?.id || session.header?.origin === 'subagent') return
    void child.result.then(result => {
      if (!this.config().weightedRouting || !['completed', 'max-tokens'].includes(result.stopReason)) return
      const events = this.ctx.get('sessions')?.get(child.childId)?.ownEvents()
      if (!events) return
      let actual = 0
      for (const event of events) {
        if (event.type !== 'assistant/message') continue
        const tokens = event.data.usage?.outputTokens
        if (tokens === undefined || !Number.isSafeInteger(tokens) || tokens < 0) return
        actual += tokens
      }
      if (!Number.isSafeInteger(actual) || actual <= estimate) return
      const runs = this.receipts.get(session.id) ?? new Map<string, Receipt>()
      runs.set(String(child.childId), { slot, estimate, actual })
      if (runs.size > 64) runs.delete(runs.keys().next().value!)
      this.receipts.set(session.id, runs)
      if (this.receipts.size > 128) this.receipts.delete(this.receipts.keys().next().value!)
    }).catch(() => { /* unavailable usage is not evidence */ })
  }

  async feedback(session: Session | undefined, raw?: string) {
    const runs = session && this.receipts.get(session.id)
    if (!session || !runs) return {}
    let applied = false
    if (raw !== undefined) {
      try {
        const input = JSON.parse(raw)
        const receipt = runs.get(input.run)
        if (receipt && !Object.hasOwn(input, 'actual')) {
          const { actual, estimate, slot } = receipt
          const review = parseReview(JSON.stringify({ ...input, actual }), estimate)
          if (review) {
            const { amount, ...proof } = review
            applied = await this.registry.penalize(slot, session.id, { ...proof, estimate }, amount)
            if (applied) runs.delete(review.run)
          }
        }
      } catch { /* ignore malformed feedback */ }
    }
    return { reviews: Array.from(runs, ([run, { actual, estimate }]) => ({ run, actual, estimate })),
      ...(raw !== undefined && { applied }) }
  }
}
