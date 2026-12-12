import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeExecutor from '@deepseek-ai/dsh-tool-executor-native'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SubagentActivationSpec } from '@deepseek-ai/dsh-subagent'
import { resolveConfig } from '../src/index.ts'
import { registerModelPickerTools } from '../src/tools.ts'
import { LruCache, recommend, ScopeStore, type RecommendationCore } from '../src/recommend.ts'
import { RouteHealthStore } from '../src/health.ts'

let home: string
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'router-order-')); vi.stubEnv('DSH_HOME', home) })
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }) })

const model = 'shared-flash'
const providers = ['denied', 'unlisted', 'backup', 'empty', 'preferred']
const advertised = (id: string) => [{ provider: id, id: id === 'empty' ? 'not-authorized' : model, name: model }]
const allowed = providers.filter(id => id !== 'denied').map(provider => ({ provider, model }))
const parent = { provider: 'unlisted', model }

async function dispatch(policy: typeof allowed | null, preference: string[], prompt: string, failFirst = false) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt); await ctx.plugin(ToolRuntime); await ctx.plugin(NativeExecutor)
  const specs: SubagentActivationSpec[] = []
  ctx.provide('subagentModelSelection' as never, {} as never)
  ctx.provide('sessionProjections', { stateOf: () => policy } as never)
  ctx.provide('subagents', { async startActivation(spec: SubagentActivationSpec) {
    specs.push(spec)
    return { childId: 'child', name: 'agent', dispose: async () => {}, result: Promise.resolve(failFirst && specs.length === 1
      ? { output: [], stopReason: 'error', diagnostic: '402 insufficient quota' } : { output: [], stopReason: 'completed' }) }
  } } as never)
  ctx.provide('llm', { listProviders: () => providers.map(id => ({ id, name: id })), listModels: async (id: string) => advertised(id),
    resolveModelInfo: async (provider: string, id: string) => ({ provider, id, name: id }), resolveCallConfig: async (config: unknown) => config } as never)
  const dispose = registerModelPickerTools(ctx, () => resolveConfig({ weightedRouting: false, autoProviderOrder: preference }))
  try {
    const { results } = await ctx.tools.execute({ signal: new AbortController().signal,
      agent: { options: parent, session: { requestHeader: () => undefined } } as never,
      calls: [{ type: 'tool-call', name: 'subagent_model', id: ToolCallId('test'), arguments: JSON.stringify({
        description: 'run', prompt, model: 'auto', run_in_background: false }) }] })
    expect(results[0]?.result.isError, JSON.stringify(results[0]?.result.content)).toBe(false)
    return specs.map(s => s.agentOptions)
  } finally { dispose() }
}

it.each(['hi', '用四个字概括：验证输入'])('prefers the configured equally capable provider, not a healthy parent: %s', async prompt => {
  expect(await dispatch(allowed, ['denied', 'preferred'], prompt)).toMatchObject([{ provider: 'preferred', model }])
})
it('with no recorded policy, provider order cannot extend the parent-only route', async () => {
  expect(await dispatch(null, ['denied', 'preferred'], 'hi')).toMatchObject([parent])
})
it('an explicit allowlist need not include parent: retry skips unauthorized and empty catalogs in saved order', async () => {
  expect(await dispatch(allowed.filter(r => r.provider !== parent.provider), ['preferred', 'denied', 'empty', 'backup'], 'hi', true))
    .toMatchObject([{ provider: 'preferred', model }, { provider: 'backup', model }])
})
it('an omitted provider can supply the first eligible model after an empty preferred directory', async () => {
  expect(await dispatch(allowed, ['empty'], 'hi')).toMatchObject([parent])
})
it('rebuilds a family shortlist and cached recommendation on preference and health changes', async () => {
  const health = new RouteHealthStore()
  const scopeStore = new ScopeStore(), cache = new LruCache<string, RecommendationCore>(8)
  let preferred = 'preferred'
  const llm = { listProviders: () => providers.map(id => ({ id, name: id })), listModels: async (id: string) => advertised(id),
    async *stream(options: { provider: string }) {
      yield { type: 'text-delta', index: 0, text: JSON.stringify({ picks: [{ provider: options.provider, model, reason: 'fit' }] }) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  const pick = () => recommend({ get: () => llm } as unknown as Context, { task: 'ordinary request' }, {}, health,
    () => resolveConfig({ autoProviderOrder: [preferred] }), cache, scopeStore, { enforced: true, routes: allowed, parent })
  expect((await pick()).recommended?.provider).toBe('preferred')
  preferred = 'backup'
  expect((await pick()).recommended?.provider).toBe('backup')
  health.record('backup', 'auth')
  expect((await pick()).recommended?.provider).toBe('unlisted')
})
