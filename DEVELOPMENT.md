# dsh-subagent-router 开发流程（敏捷迭代版）

宿主兼容：`engines.dsh` 保留下限、不设上限；先检查 `continuable`，缺省才回退到 `prepareContinuable()`。新版 PTC 的根注册表只列出 `run_code`，不能据此判断路由工具是否已注册。

> 原则：**短迭代、增量交付、持续反馈、复盘沉淀**。插件开发不是一次性的瀑布工程，而是一连串小迭代——每个功能就是一个迭代，每个迭代结束都要交付可用的版本、收集反馈、复盘沉淀。
> 本仓库是 `dsh-subagent-router` 的**独立单库**（2026-09 从 dsh-plugins monorepo 迁出），仓库根即插件目录。

## 核心循环（一个迭代 = 一个功能）

```
Backlog ──Sprint 计划──▶ 设计决策 ──▶ 实现 ──▶ DoD 验证 ──▶ 交付试用 ──▶ 回顾
   ▲                                                                        │
   └────────────────── 反馈/新坑 进 Backlog 与速查表 ◀───────────────────────┘
```

- **迭代长度**：一个功能一个迭代（动态插件场景下通常就是一次会话/一个版本）；多个小功能可合并一个迭代
- **每迭代只做 1-2 条 Backlog**，做完并验证才进下一个——防止"半成品堆叠"

## 1. Backlog（产品待办，用户故事格式）

所有条目用用户故事写，**体验导向**：

```
作为 <用户>，我想要 <能力>，以便 <收益>
```

三类条目统一进 Backlog，按价值排序：
- **功能**：新能力（如"作为用户，我想要子代理按任务复杂度自动升级模型，以便不用手动指定"）
- **缺陷**：从用户反馈来的（如"402 配额耗尽没触发换路"）
- **技术债**：从回顾来的（如"client half 缺失"）——不还债 = 后面更慢

## 2. Sprint 计划（迭代开始，轻量）

- 从 Backlog 顶部取 1-2 条
- **只做必要的设计决策**（不是全套设计文档）：
  - 平台与边界：host/client 各自做什么（**两个 half 都要写**）
  - 契约预检：`cordis_inspect_query` 查清用到的 Service/Event/Builtin/Slot 精确签名（动态插件尤其重要——格式错误运行时才发现 = 一个迭代白做）
  - 数据流与生命周期：状态放哪、谁写谁读、停止/更新时清理什么
  - 边界条件：空输入 / 并发 / 超时 / 取消 / 重启恢复

## 任务路由验收

默认 weightedRouting 开启。用临时 DSH_HOME 验证初次扫描、同 ID 换显示版本、新档位、推荐与真实 activation 的 reasoningEffort 一致、无合格项不启动、前后台超支复查与审计去重。旧策略验收显式关闭开关。不要使用真实插件数据做测试。

变更 `taskAssignments` 时，使用同一会话授权和任务分别调用 `subagent_recommend` 和 `subagent_model(model: "auto")`。对比首选 provider、model 和 effort，并在测试中记录分类器调用次数。覆盖首选未授权、不健康、强度未广告和模型动态调节四种情况。目录查询只使用现有能力记录。 成本路由另测四字概括在「轻量可用」与「唯一授权强模型」两种目录中的实发 `agentOptions.reasoningEffort`、原样保留的 `maxTokens`，以及不可逆任务与显式策略的对照。普通自动任务含高返工成本最多 `high`，只在明确极难且有具体难点时放行广告的 `max`。覆盖缺 `high`、只有超限档、手动 `xhigh/max` 和重试换模型；同时核对推荐值、激活参数和成功重试的审计值。

## 3. 实现

编码规范（动态 Cordis 插件）：

- 纯 JS，无 TS/JSX/import/require
- **沙箱禁用全局**：`setTimeout/setInterval/setImmediate/clearTimeout/clearInterval`（用 `ctx.timeout/ctx.interval`，`inject: ['timer']`）、`fetch`（用 `ctx.web`）、`process/Buffer`（用 btoa/atob/TextEncoder）、`require`（用服务）
- 服务访问：`ctx.get(name)` + undefined 检查；硬依赖才 `inject`
- 动态工具：`harness.defineTool()` 包装后再 `harness.registerTool(ctx, tool)`；`parameters` 根省略 `additionalProperties`
- **每次 define 显式提供 `code.host` 和 `code.client`**（省略 client = UI 消失）
- append 事件格式：先查系统同类事件再写（source/id/surfaceOp 对齐）

## 4. DoD（Definition of Done）——每迭代必须全部满足

> 没有验证 = 没有做完。以下清单逐项打勾，全绿才算迭代完成。

### 功能 DoD
- [ ] 用户故事描述的行为可复现（手动走一遍）
- [ ] 端到端验收任务跑通（如：`subagent_model` 传 `model: "auto"` → 子代理按档选型并带 `[auto]` 理由返回）
- [ ] 边界条件处理明确（空/并发/超时/取消/重启）

### 质量 DoD（AI 风险检查）
- [ ] `cordis_inspect_self`：state=running，**hasHostHalf 与 hasClientHalf 均为 true**
- [ ] 无沙箱禁用全局（grep setTimeout/fetch/require/process/Buffer）
- [ ] 所有 ctx 服务访问有契约依据（无猜的 API）
- [ ] 生命周期可逆（stop 后无残留进程/定时器/订阅）
- [ ] 持久化/写入路径确定（基目录明确）
- [ ] 通知/消息格式对照系统事件
- [ ] 客户端无 `client-render` 诊断；工具注册确认
- [ ] 会话日志无 command/done error；状态文件按预期生成

### 文档 DoD
- [ ] README（双语）更新（决策、接口、已知坑）
- [ ] PUBLISHING.md 版本历史一行记录（做了什么 + 为什么）
- [ ] 新坑已进速查表（若无则不勾）

### 端到端验收任务模板

```
委托一个子代理，prompt 为「分别总结 Git 的 fast-forward、rebase、squash 三种合并策略，再综合成一段对比」，model 用 auto
```
验收点：auto 选型给出理由 → 子代理运行 → 结果带 `[auto]` 行与 `tier` → 失败时能观测到分类与换路。

## 5. 交付与反馈

- 交付 = 一个可运行的版本 + 一句话变更说明（用户看得懂）
- **让用户立即试用**：给一条可直接复制的命令
- 用户的每个反馈都登记：满意点 / 不满意点 / 建议——不满意点优先转成 Backlog 缺陷条目

## 6. 回顾（Retrospective，每迭代 5 分钟）

三个问题，答案必须落盘（写进 PUBLISHING.md 或速查表）：

1. **这次什么顺利？**（保留的做法）
2. **这次踩了什么坑？**（新坑 → 立即进速查表）
3. **同类坑是否重复出现 ≥2 次？**（是 = 流程缺陷，先补流程再继续）

## 看板状态流

```
Backlog → In Progress → Verify(DoD) → Done
              ↑              │
              └── 未过 DoD：打回 ──┘
```

## 发布包验收

从[本仓库 Releases](https://github.com/NeiKos083/dsh-subagent-router/releases) 下载对应版本的插件 tgz，按 [README 的安装步骤](README.md#安装与首次配置) 加入独立的测试 profile。重载插件后新建顶层会话，检查三个工具可见，并用虚构任务比较推荐与派发结果。宿主挂载验证与模拟测试应分别记录，不公开本机配置或日志。

## 附录：高频坑速查表（回顾沉淀）

| 坑 | 症状 | 拦截环节 |
|---|---|---|
| 省略 client half | 看板/UI 消失 | 实现规范 + 质量 DoD |
| setTimeout 等全局定时器 | 运行时 throw | 实现规范 + 质量 DoD |
| defineTool 未包装 / parameters 违规 | host-half-failed | Sprint 计划契约预检 |
| user/message source/id/surfaceOp 格式错 | 静默被拒，状态误存 | Sprint 计划契约预检 |
| workspaceRoot 与会话 cwd 不一致 | 文件落错目录 | Sprint 计划数据流 |
| persist 防抖吞最后一次更新 | 状态丢失 | Sprint 计划边界条件 |
| 子代理提前结束（只声明意图） | 产出残缺 | 功能 DoD 验收任务 |
| 依赖任务拿不到上游产出 | 下游瞎找 | Sprint 计划数据流 |
| subagent-settled 通知默认折叠渲染 | 用户看不到汇报（收起时仅一行 summary） | Sprint 计划数据流（summary 要承载核心信息） |
| 宿主升级导致 peer API break | 插件启动即炸（如 dsh-settings API 变更） | 发版前对照宿主版本验证；peerDependencies 如实声明 |
| 宿主 subagent 派遣 API 迁移（0.2.2-rc.5） | 静态 `import { settleRun }` 报 `does not provide an export named 'settleRun'`，ESM 注册前即失败；`ctx.subagents.start()` / `startContinuable()` 已不存在 | 只用 `ctx.subagents.startActivation(spec)`：后台 `delivery:'parent'` 拿 `activation.name`（`send_message` 续聊），前台 `delivery:'caller'` 等 `activation.result` 并用 `childId` 当 runId；jobs 分支删除（宿主不再提供 one-shot 后台 job 通道） |
| 会话模型授权被绕过 | 子代理派发到未授权 provider/model，或跨 provider 同名模型越权 | 读 `subagentModelSelectionPolicy` 投影，在**所有**候选处按完整 `(provider, model)` 对过滤（显式路由 / auto / 升级 / 换路 / 目录 / 推荐器及缓存键），派发前 `llm.resolveCallConfig` 预检；无策略记录时只允许父路由 |
| 运行时 import 宿主 `src/*.ts` | `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`（Node 拒绝 node_modules 下的类型剥离） | 授权语义在本仓 `src/authorization.ts` 自实现，不 import 宿主源码；只能用 `import type` 拿类型 |
| 中文任务被系统性低估 | 一般中文 prompt 总落 `standard` 档，选不到强/弱模型 | verb-tier 动词中英双语字典 + 四档细分（trivial/light/standard/complex） |
| 402 配额耗尽未触发换路 | 子代理失败却只记瞬态 `other`，5 分钟后恢复重试同 provider | 从 `SubagentResult.diagnostic` 提取失败证据分类为 `quota`，触发 autoReroute |

## 维护

- 速查表 = 回顾的沉淀物，新坑先补表再修码
- 流程本身也要迭代：回顾中发现"清单没拦住"的坑 → 改清单
