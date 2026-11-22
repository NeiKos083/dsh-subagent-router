import type { EffortTier } from './capability.ts'

export const TASK_TYPES = ['retrieval', 'rewrite', 'coding', 'debugging', 'architecture', 'math'] as const
export type TaskType = typeof TASK_TYPES[number]

export interface AssignmentCandidate {
  provider?: string
  model: string
  effort?: string
}

export type TaskAssignments = Partial<Record<TaskType, AssignmentCandidate[]>>

const tiers: Record<TaskType, EffortTier> = {
  retrieval: 'light', rewrite: 'light', coding: 'standard',
  debugging: 'complex', architecture: 'complex', math: 'complex',
}

export function taskTier(type: TaskType): EffortTier {
  return tiers[type]
}

// Match the action at the head of a request. Broad verbs like "write" and
// "design" also need a suitable object before they can select a specialist.
const rules: ReadonlyArray<readonly [TaskType, RegExp]> = [
  ['retrieval', /^(?:summari[sz]e|look up|search for|retrieve|locate|find (?:where |(?:the |all )?(?:files?|docs?|definition|references?|sources?|locations?|usages?|documentation))|search (?:the |this |for ))\b/i],
  ['retrieval', /^(?:(?:(?:把|将).{1,48}?)?(?:概括|总结)|检索|查找|查阅|搜索|查询|列出.{0,20}(?:文件|位置|出处|引用))/],
  ['rewrite', /^(?:rewrite|rephrase|paraphrase|polish|translate)\b/i],
  ['rewrite', /^(?:(?:把|将).{1,48}?)?(?:改写|润色|翻译|压缩成)/],
  ['coding', /^(?:implement|refactor|write (?:.{0,32} )?(?:functions?|scripts?|code|tests?|classes?|parser|program)|(?:build|create|add) (?:.{0,32} )?(?:function|script|module|parser|tests?|endpoint|cli))\b/i],
  ['coding', /^(?:实现|重构|(?:编写|写|新增|添加|创建).{0,32}(?:函数|程序|代码|脚本|测试|模块|接口|组件))/],
  ['debugging', /^(?:debug|troubleshoot|diagnose|(?:fix|investigate|trace|find) .{0,48}\b(?:bug|error|failure|crash|regression|root cause|failing test)s?)\b/i],
  ['debugging', /^(?:调试|排查|诊断|(?:修复|定位|分析).{0,40}(?:故障|错误|报错|失败|异常|崩溃|根因|bug))/i],
  ['architecture', /^(?:architect|(?:design|propose|plan|compare) .{0,48}\b(?:architecture|system|service boundaries|migration strateg(?:y|ies)|data model)s?)\b/i],
  ['architecture', /^(?:设计|规划|提出|比较|评估).{0,40}(?:架构|系统|模块边界|迁移方案|技术选型)/],
  ['math', /^(?:calculate|compute|derive|prove|solve (?:.{0,24} )?(?:equation|integral|inequality|for x))\b/i],
  ['math', /^(?:计算|证明|推导|求解|解方程|求.{0,24}(?:概率|积分|导数|极限|面积))/],
]

export function detectTaskType(text: string): TaskType | undefined {
  // Quoted examples and pasted payloads following a colon are data. Preserve
  // their place so removing a quote cannot turn its suffix into an imperative.
  const request = text.normalize('NFKC').replace(/```[\s\S]*?(?:```|$)|`[^`]*`|“[^”]*”|"[^"]*"|‘[^’]*’|(?<!\w)'[^'\n]*'|「[^」]*」/g, '…')
    .replace(/^(?:task|goal|任务|目标)\s*:\s*/i, '').split(':', 1)[0] ?? ''
  const hits = new Set<TaskType>()
  for (const part of request.split(/[。；;，,\n]|\.\s+|\band (?:then )?|\bthen |然后|并且|并(?=实现|改写|总结|修复|设计|计算)|再(?=实现|改写|总结|修复|设计|计算)/i)) {
    const goal = part.trim().replace(/^(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:help me\s+)?/i, '')
      .replace(/^(?:麻烦|请)?(?:帮我|帮忙)?(?:先)?\s*/, '')
    // Finding a root cause requests diagnosis, even though it starts with "find".
    if (/^find (?:the )?root cause\b/i.test(goal)) hits.add('debugging')
    else for (const [type, rule] of rules) if (rule.test(goal)) hits.add(type)
  }
  return hits.size === 1 ? hits.values().next().value : undefined
}
