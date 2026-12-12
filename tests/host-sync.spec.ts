import { expect, it, vi } from 'vitest'
import { resolveConfig } from '../src/index.ts'
import { syncHost } from '../src/host-sync.ts'

it('expands host authorization only with consent, filters exact models, retains effort-only routes', async () => {
  const ns = 'subagent-model-selection-settings'
  const update = vi.fn()
  const services = {
    settings: { writable: true, describe: () => [{ ns, revision: 7, value: { enabled: true, allowedModels: [{ provider: 'p', model: 'old' }] } }], update },
    llm: { listProviders: () => [{ id: 'p' }], listModels: async () => [{ id: 'a' }, { id: 'b' }] },
  }
  const ctx = { get: (key: keyof typeof services) => services[key] } as never
  await syncHost(ctx, () => resolveConfig({}))
  expect(update).not.toHaveBeenCalled()
  await syncHost(ctx, () => resolveConfig({ syncHostModels: true, blacklist: ['["p","a"]', '["p","b","high"]'] }))
  expect(update).toHaveBeenCalledWith(ns, { enabled: true, allowedModels: [{ provider: 'p', model: 'b' }] }, 7)
  await syncHost(ctx, () => resolveConfig({ syncHostModels: true, blacklist: ['["p"]'] }))
  expect(update).toHaveBeenLastCalledWith(ns, { enabled: false, allowedModels: [] }, 7)
})
