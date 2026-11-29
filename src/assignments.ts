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
  ['retrieval', /^(?:(?:(?:把|将).{1,48}?)?(?:(?:用|以)?(?:[一二两三四五六七八九十1-9]个?字|[一1]句话))?(?:概括|总结)|检索|查找|查阅|搜索|查询|列出.{0,20}(?:文件|位置|出处|引用))/],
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

function requestHead(text: string): string {
  // Quoted examples and pasted payloads following a colon are data. Preserve
  // their place so removing a quote cannot turn its suffix into an imperative.
  return text.normalize('NFKC').replace(/```[\s\S]*?(?:```|$)|`[^`]*`|“[^”]*”|"[^"]*"|‘[^’]*’|(?<!\w)'[^'\n]*'|「[^」]*」/g, '…')
    .replace(/^(?:task|goal|任务|目标)\s*:\s*/i, '').split(':', 1)[0] ?? ''
}

function taskTypeFromHead(request: string): TaskType | undefined {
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

export function detectTaskType(text: string): TaskType | undefined {
  return taskTypeFromHead(requestHead(text))
}

/** Cost signals describe requested work, not quoted input or the display label. */
export function taskProfile(text: string): { type?: TaskType; costTier?: 'trivial' | 'complex'; allowMax?: true } {
  const head = requestHead(text)
  const type = taskTypeFromHead(head)
  // Independent of model ranking: cost/risk alone does not make reasoning exceptional.
  const demandingWork = type === 'math' || type === 'architecture' || type === 'debugging' || type === 'coding'
  const extreme = /极难|极其困难|难度极高|\b(?:exceptionally|extremely) (?:hard|difficult)\b/i
  const concrete = /形式化(?:证明|验证)|紧(?:致)?下界|并发交错|\b(?:formal (?:proof|verification)|tight lower bound|concurrent interleavings)\b/i
  const denied = /(?:并非|不是|不算|并不).{0,8}(?:极难|极其困难|难度极高)|\bnot (?:an? )?(?:exceptionally|extremely)\b/i
  const allowMax = demandingWork && extreme.test(head) && concrete.test(head) && !denied.test(head)
  const expensiveRework = /(?:返工(?:成本|代价)?(?:很|较|极)?(?:高|大|昂贵)|不可逆|难以回滚|\b(?:irreversible|expensive rework|costly to redo)\b)/i.test(head)
  if (expensiveRework || (type && taskTier(type) === 'complex')) return { type, costTier: 'complex', ...(allowMax && { allowMax: true }) }
  // Mechanical edits and checklist scans need neither specialist reasoning nor a strong parent.
  if (!demandingWork) {
    if (/文档脱敏|文档.{0,12}(?:匿名化|脱敏)|(?:删除|移除|替换).{0,12}(?:个人提供方|机器路径|个人路径)/.test(head)) return { type: 'rewrite', costTier: 'trivial' }
    if (/按清单.{0,12}(?:扫描|核查|核对)|(?:扫描|检查).{0,20}(?:绝对路径|私有标识)|移除.{0,16}真实配置标识/.test(head)) return { type: 'retrieval', costTier: 'trivial' }
  }
  const boundedSummary = /(?:[一二两三四五六七八九十1-9]个?字|[一1]句话)(?:概括|总结)|(?:概括|总结|压缩)(?:成|为)?(?:[一二两三四五六七八九十1-9]个?字|[一1]句话)|(?:用|以|仅回复)(?:[一二两三四五六七八九十1-9]个?字|[一1]句话)|\b(?:one|four|[1-9])[- ](?:character|word|sentence)s?\b/i.test(head)
  if ((type === 'rewrite' || type === 'retrieval') && boundedSummary) {
    return { type, costTier: 'trivial' }
  }
  return { type, ...(allowMax && { allowMax: true }) }
}
