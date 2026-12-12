import type { Context } from '@deepseek-ai/cordis'
import type { ResolvedModelPickerConfig } from './index.ts'
import { blocked, type ModelRoute } from './authorization.ts'

// The host snapshots exact pairs on new sessions. Never modify session events.
export async function syncHost(ctx: Context, config: () => ResolvedModelPickerConfig) {
  const settings = ctx.get('settings')
  const llm = ctx.get('llm')
  if (!config().syncHostModels || !settings?.writable || !llm) return
  const ns = 'subagent-model-selection-settings'
  const form = settings.describe({ redactSecrets: true }).find(f => f.ns === ns)
  if (!form) return
  const current = form.value as { enabled: boolean; allowedModels: ModelRoute[] }
  const routes = new Map<string, ModelRoute>()
  const add = (r: ModelRoute) => routes.set(JSON.stringify([r.provider, r.model]), r)
  for (const { id } of llm.listProviders()) {
    try {
      for (const model of await llm.listModels(id)) add({ provider: id, model: model.id })
    } catch {
      // A temporary catalog failure must not revoke an existing provider.
      for (const r of current.allowedModels) if (r.provider === id) add(r)
    }
  }
  const { syncHostModels, blacklist } = config()
  if (!syncHostModels || !routes.size) return
  const allowedModels = [...routes.values()].filter(r => !blocked(blacklist, r.provider, r.model))
  const enabled = allowedModels.length > 0
  if (current.enabled === enabled && JSON.stringify(current.allowedModels) === JSON.stringify(allowedModels)) return
  await settings.update(ns, { enabled, allowedModels }, form.revision)
}
