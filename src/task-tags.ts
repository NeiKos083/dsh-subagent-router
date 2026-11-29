import { TASK_TYPES, taskTier, type TaskAssignments, type TaskType } from './assignments.ts'
import { effortForTier } from './capability.ts'
import { modelMeta, type ModelMeta } from './meta.ts'
import type { CapabilityRecord } from './store.ts'

export type TaskTag = { taskType: TaskType; effort?: string; source: 'configured' | 'inferred' }

// No naming signal is not evidence of a fit. Easy tasks favor lightweight
// models; complex tasks need at least a non-light model and a relevant signal.
function fit(taskType: TaskType, { strength, specialty }: ModelMeta): number {
  const strong = strength === 'strong'
  const light = strength === 'light'
  const code = specialty.includes('code')
  const reason = specialty.includes('reasoning')
  switch (taskType) {
    case 'retrieval': case 'rewrite': return light ? 1 : 0
    case 'coding': return code ? (strong ? 3 : light ? 1 : 2) : 0
    case 'debugging': return !light && code ? (strong ? 3 : 2) : !light && reason ? 1 : 0
    case 'architecture': return !light && reason ? (strong ? 3 : 2) : strong ? 1 : 0
    case 'math': return !light && specialty.includes('math') ? (strong ? 4 : 3) : !light && reason ? (strong ? 2 : 1) : 0
  }
}

/** Pure ranking of a caller-filtered catalog. Equal fits retain provider preference / input order. */
export function rankInferredRoutes<T extends { provider: string; model: string }>(
  taskType: TaskType, candidates: readonly T[], costTier?: 'trivial' | 'complex',
): T[] {
  return candidates.map(route => {
    const meta = modelMeta(route.model)
    const specialtyFit = fit(taskType, meta)
    // For bounded output, even a strong-only catalog is usable at its lowest
    // advertised effort. For costly rework prioritize strength, then specialty.
    const score = costTier === 'trivial' ? ({ light: 3, mid: 2, strong: 1 })[meta.strength]
      : costTier === 'complex' ? ({ strong: 10, mid: 5, light: 0 })[meta.strength] + specialtyFit
      : specialtyFit
    return { route, score }
  })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .map(({ route }) => route)
}

/** Read-only catalog projection: an explicitly assigned task is never guessed, even on a cache miss. */
export function taskTags(provider: string, model: string, record: CapabilityRecord | undefined, assignments: TaskAssignments): TaskTag[] {
  const meta = modelMeta(model)
  const tags: TaskTag[] = []
  for (const taskType of TASK_TYPES) {
    const candidates = assignments[taskType]
    const tierEffort = effortForTier(record, taskTier(taskType))
    if (candidates?.length) {
      const seen = new Set<string | undefined>()
      for (const candidate of candidates) {
        if (candidate.model !== model || (candidate.provider !== undefined && candidate.provider !== provider)) continue
        if (candidate.effort !== undefined && (!record || record.dynamicEffort || !record.efforts.includes(candidate.effort))) continue
        const effort = candidate.effort ?? tierEffort
        if (seen.has(effort)) continue
        seen.add(effort)
        tags.push({ taskType, source: 'configured', ...(effort !== undefined ? { effort } : {}) })
      }
    } else if (fit(taskType, meta) > 0) {
      tags.push({ taskType, source: 'inferred', ...(tierEffort !== undefined ? { effort: tierEffort } : {}) })
    }
  }
  return tags
}
