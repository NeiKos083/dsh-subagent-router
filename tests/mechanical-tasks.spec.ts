import { expect, it } from 'vitest'
import { taskProfile } from '../src/assignments.ts'

it.each(['按清单核对仓库中的绝对路径', '公开文档脱敏，替换指定标识'])('routes bounded maintenance cheaply: %s', task => {
  expect(taskProfile(task).costTier).toBe('trivial')
})
it('does not downgrade irreversible maintenance', () => {
  expect(taskProfile('按清单核对不可逆迁移').costTier).toBe('complex')
})
