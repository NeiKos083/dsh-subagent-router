/**
 * dsh-subagent-router — Session model-selection authorization.
 *
 * The harness records, per Session, the set of child LLM routes the delegation
 * tools may use (`subagent/model-selection-policy`, projected under the key
 * `subagentModelSelectionPolicy`). The hosting `dsh-tool-subagent` package owns
 * that projection and its helpers live under `src/*.ts` only, which cannot be
 * imported at runtime (Node refuses to strip types under `node_modules`), so
 * this module mirrors the same small contract:
 *
 * - a Session with no recorded policy authorizes only the parent's own route;
 * - a Session with a policy authorizes exactly the recorded (provider, model)
 *   pairs, matched as a pair — the same model id on another provider is a
 *   different route and stays unauthorized;
 * - the model catalog is advisory, so authorization is always checked against
 *   the route handed to the backend, never against the catalog.
 *
 * Authorization is only meaningful where the host actually enforces it: the
 * `subagentModelSelection` settings service is what records the policy. When
 * that service is absent (bare test harness, embedding host without the
 * subagent settings bundle) there is no Session policy to honor and the scope
 * stays unenforced rather than refusing every non-parent route.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'

/** One child LLM route: the pair a policy authorizes. */
export interface ModelRoute {
  readonly provider: string
  readonly model: string
}

/** Projection key owned by the host's subagent model-selection settings. */
export const POLICY_PROJECTION_KEY = 'subagentModelSelectionPolicy'

/** The host settings service that records the Session policy. */
const POLICY_OWNER_SERVICE = 'subagentModelSelection'

/** Stable identity of a route: the pair, never the model id alone. */
export function routeKey(route: ModelRoute): string {
  return `${route.provider}\u0000${route.model}`
}

/** The route set one delegation may select from. */
export function blocked(list: readonly string[] | undefined, provider: string, model?: string, effort?: string): boolean {
  if (!list?.length) return false
  const parts = [provider, model, effort]
  return parts.some((part, i) => part !== undefined && list.includes(JSON.stringify(parts.slice(0, i + 1))))
}

export interface RouteScope {
  blacklist?: string[]
  /** False when this harness has no Session policy to enforce. */
  readonly enforced: boolean
  /** `undefined` (while enforced) means "no policy recorded" → parent only. */
  readonly routes: readonly ModelRoute[] | undefined
  /** The parent's own route; always authorized when no policy is recorded. */
  readonly parent: ModelRoute | undefined
}

/** The scope for a harness that records no policy: everything is authorized. */
export const OPEN_SCOPE: RouteScope = { enforced: false, routes: undefined, parent: undefined }

/**
 * Stable signature of what a scope authorizes, for cache keys.
 *
 * A recommendation cache entry is only reusable inside the authorization range
 * it was computed under: a Session whose policy changes (or a sibling Session
 * with a different policy) must not be served candidates picked for another
 * range.
 */
export function scopeSignature(scope: RouteScope): string {
  if (scope.blacklist?.length) return JSON.stringify([scope.blacklist, scopeSignature({ ...scope, blacklist: [] })])
  if (!scope.enforced) return '*'
  const parent = scope.parent === undefined ? '' : routeKey(scope.parent)
  const routes = scope.routes === undefined
    ? '=parent'
    : scope.routes.map(routeKey).sort().join(',')
  return `${parent}|${routes}`
}

/** Read the Session's recorded policy, tolerating a missing/foreign projection. */
function recordedPolicy(ctx: Context, session: Session): readonly ModelRoute[] | undefined {
  const projections = ctx.get('sessionProjections') as
    | { stateOf?: (session: Session, key: string) => unknown }
    | undefined
  if (projections === undefined || typeof projections.stateOf !== 'function') return undefined
  let state: unknown
  try {
    state = projections.stateOf(session, POLICY_PROJECTION_KEY)
  } catch {
    return undefined
  }
  if (!Array.isArray(state)) return undefined
  const routes: ModelRoute[] = []
  for (const entry of state) {
    if (typeof entry !== 'object' || entry === null) return undefined
    const { provider, model } = entry as { provider?: unknown; model?: unknown }
    if (typeof provider !== 'string' || provider.length === 0) return undefined
    if (typeof model !== 'string' || model.length === 0) return undefined
    routes.push({ provider, model })
  }
  return routes.length === 0 ? undefined : routes
}

/** Build the selection scope for one delegation from the calling agent. */
export function routeScope(ctx: Context, session: Session | undefined, parent: ModelRoute | undefined): RouteScope {
  const enforced = ctx.get(POLICY_OWNER_SERVICE as never) !== undefined
  if (!enforced || session === undefined) return { enforced: false, routes: undefined, parent }
  return { enforced: true, routes: recordedPolicy(ctx, session), parent }
}

/** Whether the provider may host any selected model under `scope`. */
export function isProviderAllowed(scope: RouteScope, provider: string): boolean {
  if (blocked(scope.blacklist, provider)) return false
  if (!scope.enforced) return true
  if (scope.routes === undefined) return scope.parent?.provider === provider
  return scope.routes.some(route => route.provider === provider)
}

/** Whether the exact (provider, model) pair may be selected under `scope`. */
export function isRouteAllowed(scope: RouteScope, route: ModelRoute): boolean {
  if (blocked(scope.blacklist, route.provider, route.model)) return false
  if (!scope.enforced) return true
  if (scope.routes === undefined) {
    return scope.parent !== undefined
      && scope.parent.provider === route.provider
      && scope.parent.model === route.model
  }
  const key = routeKey(route)
  return scope.routes.some(candidate => routeKey(candidate) === key)
}

/** Drop catalog entries the Session does not authorize on `provider`. */
export function filterAllowedModels<T extends { readonly id: string }>(
  scope: RouteScope,
  provider: string,
  models: readonly T[],
): T[] {
  if (!scope.enforced && !scope.blacklist?.length) return [...models]
  return models.filter(model => isRouteAllowed(scope, { provider, model: model.id }))
}

/** Human-readable refusal for a route the Session does not authorize. */
export function notAllowedMessage(toolName: string, route: ModelRoute, scope: RouteScope): string {
  const target = `child LLM route "${route.provider}/${route.model}"`
  if (scope.routes === undefined) {
    return `${toolName}: ${target} is not allowed for this Session — no model-selection policy is `
      + 'recorded, so delegation is limited to this agent\'s own route'
  }
  return `${toolName}: ${target} is not allowed for this Session`
}

/** One-line summary of what the Session authorizes, for error notes. */
export function allowedSummary(scope: RouteScope): string {
  if (!scope.enforced) return '(not enforced)'
  if (scope.routes === undefined) {
    return scope.parent === undefined ? '(none)' : `${scope.parent.provider}/${scope.parent.model} (no policy recorded)`
  }
  return scope.routes.map(route => `${route.provider}/${route.model}`).join(', ') || '(none)'
}
