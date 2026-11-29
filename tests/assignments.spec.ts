import { describe, expect, it } from 'vitest'
import { detectTaskType, taskProfile, taskTier, TASK_TYPES } from '../src/assignments.ts'
import type { TaskType } from '../src/assignments.ts'

describe('detectTaskType', () => {
  it.each<[TaskType, string, string]>([
    ['retrieval', 'Please locate the architecture document', '查找调试工具的文档'],
    ['retrieval', 'Summarize the debugging guide', '请把这份架构文档总结成三点'],
    ['retrieval', 'Summarise the proposed design', '概括改写规范'],
    ['rewrite', 'Rewrite this bug report for customers', '请把架构说明翻译成英文'],
    ['coding', 'Implement a function to solve equations', '写一个计算积分的函数'],
    ['debugging', 'Find the root cause of this crash', '排查求解器里的异常'],
    ['architecture', 'Design a system for document retrieval', '设计一个用于代码检索的系统架构'],
    ['math', 'Prove that the sequence converges', '推导模型的期望误差'],
  ])('%s: the requested action wins over its subject matter', (type, en, zh) => {
    expect(detectTaskType(en)).toBe(type)
    expect(detectTaskType(zh)).toBe(type)
  })

  it.each(['', 'architecture debugging math', '这篇文章介绍了如何调试程序',
    'Do not implement the parser', '“设计一个系统”', 'Implement this and then debug the service',
    'Summarize the plan and implement it', '先总结思路再实现函数',
    'This is an example: Summarize the report', '示例：“概括文章，再实现函数”',
    '查找相关文档，然后实现函数', 'What do you think?'])('abstains: %j', text => {
    expect(detectTaskType(text)).toBeUndefined()
  })

  it('ignores sample instructions in a payload', () => {
    expect(detectTaskType("Rewrite 'first search, then summarize the results'")).toBe('rewrite')
    expect(detectTaskType('润色“查找资料，然后总结成三点”')).toBe('rewrite')
    expect(detectTaskType('Translate the following: “Implement a parser”')).toBe('rewrite')
  })
})

it.each([
  ['用一句话总结这段话', 'trivial'],
  ['Summarize this in one sentence: irreversible database migration', 'trivial'],
  ['证明这个结论。只回复四个字。', 'complex'],
  ['实现接口，返工代价很高', 'complex'],
  ['总结这篇文章', undefined],
  ['总结“四个字概括”这条规则', undefined],
] as const)('classifies the requested work, not its payload: %s', (prompt, tier) => {
  expect(taskProfile(prompt).costTier).toBe(tier)
})

it.each([
  ['Prove an exceptionally difficult tight lower bound', true],
  ['证明这个极难的问题，需要形式化证明', true],
  ['证明紧下界', false], ['证明极难的问题', false], ['实现不可逆的迁移，返工成本很高', false],
  ['证明这个问题并非极难，给出紧下界', false],
  ['Implement a parser: an extremely hard formal proof', false],
  ['证明这个结论，参考“极难的形式化证明”', false], ['翻译极难的形式化证明', false],
] as const)('requires affirmative exceptional difficulty and concrete work: %s', (task, allowed) => {
  expect(Boolean(taskProfile(task).allowMax)).toBe(allowed)
})

it('uses higher effort for error-prone tasks', () => {
  expect(Object.fromEntries(TASK_TYPES.map(type => [type, taskTier(type)]))).toEqual({
    retrieval: 'light', rewrite: 'light', coding: 'standard', debugging: 'complex', architecture: 'complex', math: 'complex',
  })
})
