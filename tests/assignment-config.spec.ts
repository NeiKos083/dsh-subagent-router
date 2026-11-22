import { expect, it } from 'vitest'
import { resolveConfig, type ModelPickerConfig } from '../src/index.ts'
import type { AssignmentCandidate } from '../src/assignments.ts'

it('preserves candidate order and reads the latest settings on each call', () => {
  let rows: AssignmentCandidate[] | undefined
  // The loader wraps each editable field in a live cell; direct callers pass plain values.
  const config = { taskAssignments: { debugging: { get: () => rows } } } as unknown as ModelPickerConfig
  expect(resolveConfig(config).taskAssignments).toEqual({})
  rows = [{ provider: 'first', model: 'shared', effort: 'high' }, { provider: 'second', model: 'shared' }]
  expect(resolveConfig(config).taskAssignments.debugging).toEqual(rows)
  rows = [rows[1]!, rows[0]!]
  expect(resolveConfig(config).taskAssignments.debugging?.map(row => row.provider)).toEqual(['second', 'first'])
  rows = undefined
  expect(resolveConfig(config).taskAssignments).toEqual({})
})
