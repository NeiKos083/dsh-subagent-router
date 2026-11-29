/**
 * dsh-subagent-router — Session model-selection authorization.
 *
 * The host (`@deepseek-ai/dsh-tool-subagent`) records, per Session, which child
 * LLM routes a delegation may use and exposes it through the
 * `subagentModelSelectionPolicy` projection. Its helpers live under `src/*.ts`
 * only, which cannot be imported at runtime (Node refuses to strip types under
 * `node_modules`), so this plugin mirrors the contract in
 * `src/authorization.ts`. These tests pin that mirror down:
 *
 * - a Session with no recorded policy authorizes the parent's own route only;
 * - a recorded policy authorizes exactly those (provider, model) pairs;
 * - the model id alone never authorizes anything (pairs, not names);
 * - a harness without the `subagentModelSelection` service enforces nothing.
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  POLICY_PROJECTION_KEY,
  allowedSummary,
  filterAllowedModels,
  isProviderAllowed,
  isRouteAllowed,
  notAllowedMessage,
  routeKey,
  routeScope,
} from '../src/authorization.ts'
import type { ModelRoute } from '../src/authorization.ts'

const session = { id: 'session-1' } as never

/**
 * Build a Context that looks like the host: the settings service that records
 * the policy is present, and `sessionProjections.stateOf` returns whatever the
 * Session's projection holds (including a throw, to prove it is tolerated).
 */
function context(options: {
  policyOwner?: boolean
  state?: unknown
  throwOnRead?: boolean
  noProjections?: boolean
} = {}): Context {
  const ctx = new Context()
  if (options.policyOwner !== false) ctx.provide('subagentModelSelection' as never, {} as never)
  if (options.noProjections !== true) {
    ctx.provide('sessionProjections' as never, {
      stateOf: (_session: unknown, key: string) => {
        expect(key).toBe(POLICY_PROJECTION_KEY)
        if (options.throwOnRead === true) throw new Error('projection not registered')
        return options.state
      },
    } as never)
  }
  return ctx
}

const parent: ModelRoute = { provider: 'workbuddy', model: 'fixture-parent-lite' }

describe('routeKey', () => {
  it('identifies a route by the pair, not the model id', () => {
    expect(routeKey({ provider: 'a', model: 'm' })).not.toBe(routeKey({ provider: 'b', model: 'm' }))
    expect(routeKey({ provider: 'a', model: 'm' })).toBe(routeKey({ provider: 'a', model: 'm' }))
  })
})

describe('routeScope', () => {
  it('stays unenforced when the host has no policy owner', () => {
    const scope = routeScope(context({ policyOwner: false }), session, parent)
    expect(scope.enforced).toBe(false)
    expect(isRouteAllowed(scope, { provider: 'fixture-west', model: 'fixture-ember-pro' })).toBe(true)
    expect(isProviderAllowed(scope, 'fixture-west')).toBe(true)
  })

  it('stays unenforced when the caller has no Session', () => {
    const scope = routeScope(context(), undefined, parent)
    expect(scope.enforced).toBe(false)
  })

  it('enforces once the host policy owner is present', () => {
    expect(routeScope(context({ state: null }), session, parent).enforced).toBe(true)
  })

  it('treats a throwing projection as "no policy recorded"', () => {
    const scope = routeScope(context({ throwOnRead: true }), session, parent)
    expect(scope.enforced).toBe(true)
    expect(scope.routes).toBeUndefined()
  })

  it('treats a missing sessionProjections service as "no policy recorded"', () => {
    const scope = routeScope(context({ noProjections: true }), session, parent)
    expect(scope.enforced).toBe(true)
    expect(scope.routes).toBeUndefined()
  })

  it('reads the recorded routes', () => {
    const scope = routeScope(context({ state: [{ provider: 'fixture-east', model: 'fixture-reed-lite' }] }), session, parent)
    expect(scope.routes).toEqual([{ provider: 'fixture-east', model: 'fixture-reed-lite' }])
  })

  it('rejects a malformed recorded policy instead of trusting it', () => {
    for (const state of [[{ provider: 'fixture-east' }], [{ model: 'x' }], [{ provider: '', model: 'x' }], [null], [{}]]) {
      const scope = routeScope(context({ state }), session, parent)
      expect(scope.routes, JSON.stringify(state)).toBeUndefined()
    }
  })

  it('treats an empty recorded policy array as "no policy recorded"', () => {
    expect(routeScope(context({ state: [] }), session, parent).routes).toBeUndefined()
  })
})

describe('no policy recorded → parent route only', () => {
  const scope = routeScope(context({ state: null }), session, parent)

  it('allows the parent route', () => {
    expect(isRouteAllowed(scope, parent)).toBe(true)
    expect(isProviderAllowed(scope, parent.provider)).toBe(true)
  })

  it('refuses another provider', () => {
    expect(isRouteAllowed(scope, { provider: 'fixture-west', model: 'fixture-ember-pro' })).toBe(false)
    expect(isProviderAllowed(scope, 'fixture-west')).toBe(false)
  })

  it('refuses another model on the parent provider', () => {
    expect(isRouteAllowed(scope, { provider: parent.provider, model: 'hy4flash' })).toBe(false)
  })

  it('refuses the same model id on another provider (pairs, not names)', () => {
    expect(isRouteAllowed(scope, { provider: 'fixture-account', model: parent.model })).toBe(false)
  })

  it('refuses everything when the parent route is unknown', () => {
    const orphan = routeScope(context({ state: null }), session, undefined)
    expect(isRouteAllowed(orphan, parent)).toBe(false)
    expect(isProviderAllowed(orphan, parent.provider)).toBe(false)
    expect(allowedSummary(orphan)).toBe('(none)')
  })

  it('filters the catalog down to the parent route', () => {
    const models = [{ id: parent.model }, { id: 'hy4flash' }, { id: 'fixture-spare-pro' }]
    expect(filterAllowedModels(scope, parent.provider, models)).toEqual([{ id: parent.model }])
  })
})

describe('recorded policy → exactly those pairs', () => {
  const routes: ModelRoute[] = [
    { provider: 'fixture-east', model: 'fixture-orbit-pro' },
    { provider: 'fixture-east', model: 'fixture-reed-lite' },
    { provider: 'workbuddy', model: 'fixture-parent-lite' },
  ]
  const scope = routeScope(context({ state: routes }), session, parent)

  it('allows every recorded pair', () => {
    for (const route of routes) expect(isRouteAllowed(scope, route)).toBe(true)
  })

  it('allows a provider that hosts at least one recorded pair', () => {
    expect(isProviderAllowed(scope, 'fixture-east')).toBe(true)
    expect(isProviderAllowed(scope, 'fixture-west')).toBe(false)
  })

  it('refuses an unrecorded model on an allowed provider', () => {
    expect(isRouteAllowed(scope, { provider: 'fixture-east', model: 'fixture-denied-max' })).toBe(false)
  })

  it('refuses a recorded model id on an unrecorded provider', () => {
    expect(isRouteAllowed(scope, { provider: 'fixture-west', model: 'fixture-reed-lite' })).toBe(false)
  })

  it('filters a provider catalog down to the recorded pairs on that provider', () => {
    const models = [{ id: 'fixture-orbit-pro' }, { id: 'fixture-reed-lite' }, { id: 'fixture-denied-max' }]
    expect(filterAllowedModels(scope, 'fixture-east', models)).toEqual([{ id: 'fixture-orbit-pro' }, { id: 'fixture-reed-lite' }])
  })

  it('filters a wholly unauthorized provider down to nothing', () => {
    expect(filterAllowedModels(scope, 'fixture-west', [{ id: 'fixture-ember-pro' }])).toEqual([])
  })

  it('keeps the catalog order of the allowed entries', () => {
    const models = [{ id: 'fixture-spare-pro' }, { id: 'hy4flash-free' }, { id: 'hy4flash' }]
    const scopeOnWorkbuddy = routeScope(
      context({ state: [{ provider: 'workbuddy', model: 'hy4flash' }, { provider: 'workbuddy', model: 'hy4flash-free' }] }),
      session,
      parent,
    )
    expect(filterAllowedModels(scopeOnWorkbuddy, 'workbuddy', models)).toEqual([
      { id: 'hy4flash-free' },
      { id: 'hy4flash' },
    ])
  })

  it('copies the catalog instead of aliasing it when unenforced', () => {
    const open = routeScope(context({ policyOwner: false }), session, parent)
    const models = [{ id: 'a' }]
    const filtered = filterAllowedModels(open, 'fixture-east', models)
    expect(filtered).toEqual(models)
    expect(filtered).not.toBe(models)
  })
})

describe('refusal messages', () => {
  it('explains the parent-only fallback when no policy is recorded', () => {
    const scope = routeScope(context({ state: null }), session, parent)
    const message = notAllowedMessage('subagent_model', { provider: 'fixture-west', model: 'fixture-ember-pro' }, scope)
    expect(message).toContain('child LLM route "fixture-west/fixture-ember-pro" is not allowed for this Session')
    expect(message).toContain('no model-selection policy is recorded')
    expect(message).toContain('limited to this agent\'s own route')
  })

  it('omits the parent-only hint when a policy exists', () => {
    const scope = routeScope(context({ state: [{ provider: 'fixture-east', model: 'fixture-reed-lite' }] }), session, parent)
    const message = notAllowedMessage('subagent_model', { provider: 'fixture-east', model: 'nope' }, scope)
    expect(message).toBe('subagent_model: child LLM route "fixture-east/nope" is not allowed for this Session')
  })

  it('summarizes what is authorized', () => {
    expect(allowedSummary(routeScope(context({ state: null }), session, parent)))
      .toBe('workbuddy/fixture-parent-lite (no policy recorded)')
    expect(allowedSummary(routeScope(context({ state: [{ provider: 'fixture-east', model: 'fixture-reed-lite' }] }), session, parent)))
      .toBe('fixture-east/fixture-reed-lite')
    expect(allowedSummary(routeScope(context({ policyOwner: false }), session, parent))).toBe('(not enforced)')
  })
})
