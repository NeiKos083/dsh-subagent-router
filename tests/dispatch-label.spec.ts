import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SubagentActivationSpec } from '@deepseek-ai/dsh-subagent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { resolveConfig } from '../src/index.ts'
import { registerModelPickerTools } from '../src/tools.ts'

const flash = 'fixture-label-flash'
const standard = 'fixture-label-standard'
const route = { provider: 'first', model: flash, reasoningEffort: 'high' }
let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'router-label-'))
  vi.stubEnv('DSH_HOME', home)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

async function dispatch(args: Record<string, unknown>, parentOptions: Record<string, string> = {},
  header?: Record<string, string>, failure?: 'transient' | 'quota') {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeExecutor)
  const specs: SubagentActivationSpec[] = []
  ctx.provide('subagents', {
    async startActivation(spec: SubagentActivationSpec) {
      specs.push(spec)
      const failed = failure && specs.length === 1
      return {
        childId: 'child-' + specs.length, name: 'agent-' + specs.length,
        result: Promise.resolve(failed
          ? { output: [], stopReason: 'error', diagnostic: failure === 'quota' ? '402 insufficient quota' : 'temporary failure' }
          : { output: [], stopReason: 'completed' }),
        dispose: async () => {},
      }
    },
  } as never)
  ctx.provide('llm', {
    listProviders: () => ['first', 'backup'].map(id => ({ id, name: id })),
    listModels: async (provider: string) => (provider === 'first' ? [flash, standard] : ['backup-model'])
      .map(id => ({ provider, id, name: id })),
    resolveCallConfig: async (config: unknown) => config,
    resolveModelInfo: async (_provider: string, model: string) => ({ reasoning: {
      efforts: (model === flash ? ['low'] : model === standard ? ['high'] : []).map(id => ({ id, name: id })),
    } }),
  } as never)
  const dispose = registerModelPickerTools(ctx, () => resolveConfig({ weightedRouting: false }))
  try {
    const { results } = await ctx.tools.execute({
      signal: new AbortController().signal,
      agent: { id: 'parent', options: parentOptions, session: { requestHeader: () => header && { config: header } } } as never,
      calls: [{ type: 'tool-call', id: ToolCallId('dispatch'), name: 'subagent_model',
        arguments: JSON.stringify({ description: 'say hi', prompt: 'hi', ...args }) }],
    })
    expect(results[0]?.result.isError, JSON.stringify(results[0]?.result.content)).toBe(false)
    for (const spec of specs) expect(spec.prompt).toEqual([{ type: 'text', text: 'hi' }])
    return specs
  } finally { dispose() }
}

it('labels the default background child from the live parent request, without pinning overrides', async () => {
  const [spec] = await dispatch({}, { model: 'old', reasoningEffort: 'low' }, route)
  expect(spec.delivery).toBe('parent')
  expect(spec.label).toBe('say hi（fixture-label-flash · high）')
  expect(spec.agentOptions).toEqual({})
})

it('does not revive a creation-time effort when the latest request has none', async () => {
  const [spec] = await dispatch({}, route, { provider: 'first', model: flash })
  expect(spec.label).toBe('say hi（fixture-label-flash · 默认）')
})

it.each([{ model: standard }, { provider: 'backup' }])('uses model default on a foreground route change: %o', async change => {
  const [spec] = await dispatch({ ...change, run_in_background: false }, route)
  expect(spec.delivery).toBe('caller')
  expect(spec.label).toBe('say hi（' + (change.model ?? flash) + ' · 默认）')
  expect(spec.agentOptions).toEqual(change)
})

it('labels unspecified model and effort without inventing overrides', async () => {
  const [spec] = await dispatch({})
  expect(spec.label).toBe('say hi（默认模型 · 默认）')
  expect(spec.agentOptions).toEqual({})
})

it.each([
  ['transient', 'say hi（fixture-label-standard · high）'],
  ['quota', 'say hi（backup-model · 默认）'],
] as const)('labels each %s recovery attempt independently', async (failure, expected) => {
  const specs = await dispatch({ model: 'auto', run_in_background: false }, route, undefined, failure)
  expect(specs.map(spec => spec.label)).toEqual(['say hi（fixture-label-flash · low）', expected])
})
