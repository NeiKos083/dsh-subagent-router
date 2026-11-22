import { describe, expect, it } from 'vitest'
import type { CapabilityRecord } from '../src/store.ts'
import { rankInferredRoutes, taskTags } from '../src/task-tags.ts'

const fixed: CapabilityRecord = { efforts: ['off', 'low', 'medium', 'high'], dynamicEffort: false, checkedAt: 0 }
const dynamic: CapabilityRecord = { efforts: [], dynamicEffort: true, checkedAt: 0 }

describe('taskTags', () => {
  it('uses task tiers for advertised specialties and light tasks, without guessing for unknown ids', () => {
    expect(taskTags('a', 'opaque-id', fixed, {})).toEqual([])
    expect(taskTags('a', 'example-coder', fixed, {})).toEqual([
      { taskType: 'coding', effort: 'medium', source: 'inferred' },
      { taskType: 'debugging', effort: 'high', source: 'inferred' },
    ])
    expect(taskTags('a', 'example-mini', fixed, { retrieval: [] })).toEqual([
      { taskType: 'retrieval', effort: 'low', source: 'inferred' },
      { taskType: 'rewrite', effort: 'low', source: 'inferred' },
    ])
  })

  it('reserves each configured type for matching routes and distinct supported efforts', () => {
    expect(taskTags('a', 'example-coder', fixed, {
      debugging: [{ provider: 'b', model: 'example-coder' }],
      coding: [{ model: 'example-coder', effort: 'low' }, { provider: 'a', model: 'example-coder', effort: 'low' },
        { model: 'other' }, { model: 'example-coder' }],
      math: [{ model: 'example-coder' }],
    })).toEqual([
      { taskType: 'coding', effort: 'low', source: 'configured' },
      { taskType: 'coding', effort: 'medium', source: 'configured' },
      { taskType: 'math', effort: 'high', source: 'configured' },
    ])
  })

  it.each([undefined, dynamic, fixed])('does not claim an unverified explicit effort or fall back to inference', record => {
    const tags = taskTags('a', 'example-coder', record, { coding: [{ model: 'example-coder', effort: 'ultra' }] })
    expect(tags.some(tag => tag.taskType === 'coding')).toBe(false)
  })

  it.each([undefined, dynamic])('omits effort entirely without selectable cached efforts', record => {
    const tags = taskTags('a', 'example-coder', record, { coding: [{ model: 'example-coder' }] })
    expect(tags).toStrictEqual([
      { taskType: 'coding', source: 'configured' }, { taskType: 'debugging', source: 'inferred' },
    ])
    expect(JSON.parse(JSON.stringify(tags))).toStrictEqual(tags)
  })
})

describe('rankInferredRoutes', () => {
  it('ranks by specialty then strength, preserves preference on ties and excludes nonmatches', () => {
    const route = (provider: string, model: string) => ({ provider, model })
    const routes = Object.freeze([route('a', 'other-pro'), route('b', 'r1'), route('c', 'math'),
      route('a', 'math-pro'), route('z', 'math-pro')])
    expect(rankInferredRoutes('math', routes)).toEqual([routes[3], routes[4], routes[2], routes[1]])
    expect(rankInferredRoutes('coding', routes)).toEqual([])
    expect(rankInferredRoutes('architecture', routes)[0]).toBe(routes[1])
  })
})
