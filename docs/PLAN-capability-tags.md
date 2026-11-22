# PLAN: 模型能力标签持久化与固定任务指派

状态：阶段 C 仓库验收通过（229 项测试及挂载检查），已在桌面验证同一调试任务的推荐与实际委派均命中手工名单和指定 effort；未发布 npm 版本。下文保留最初方案供对照。当前实现缓存的是模型能力，授权和目录可见性仍实时核对；设置页编辑按任务排序的模型及可选 effort，由此生成配置标签，不另存一份可能冲突的标签表。没有人工名单时按命名信号推断，不把它当作实测质量。关联 ROADMAP：1c（目录元数据）、1d（auto 参数化）、2a（推荐）、2b（反馈闭环）。
目标仓库：仅推到 origin（https://github.com/NeiKos083/dsh-subagent-router），不向任何上游发 PR。

## 需求（你的原话转述）
1. 持久化检查已有模型——不每次都检查，减少 token 用量。
2. 给每个模型、每种思考强度贴标签，固定指派适合的任务。
3. 目的（已澄清）：**选能一次把问题做对、不易返工的模型**——这才是省钱的核心。不是偏向最便宜档，而是在「能胜任且不返工」的前提下分配最合适的模型。返工一次的代价远大于首次用稍强模型。
4. 打磨完成后推到 origin。

## 现状与差距（已读代码核实）
- 持久化：`ScopeStore`、推荐 LRU 缓存只在会话内存里（src/recommend.ts:168 起、:108 起），`llm/adapters-updated` 时失效；`src/tools.ts` 多处每次调用实时 `llm.listModels()`（:602 :655 :867 :1420）。→ 缺跨会话磁盘缓存。
- 标签：src/meta.ts 只按模型名正则推 cost/speed/strength/specialty，无思考强度维度、无持久标签表。
- 指派：`model:"auto"` 按 trivial/standard/complex 分档，倾向锚定父模型（src/tools.ts:1230 起）；无「任务类型→固定模型」映射表。

## 已核实的关键事实
- 委派层 `agentOptions = { provider, model, maxTokens }`（src/tools.ts:1228），host `startActivation`（:1296）接收并由 `resolveChildAgentOptions` 与父路由合并。
- 宿主 `subagent` 工具签名含 `reasoning_effort`，即委派通道可带思考强度字段；但 `list_subagent_models` 显示当前模型「no advertised reasoning efforts」——**effort 由 provider 决定，不是所有模型都有**，实现必须优雅降级（无 effort 则退化到模型维度）。

## 决策（本轮已定）
- 思考强度落点：做成 `(provider, model, effort?)`，effort 为可选维度。三类模型分别处理：
  - **可外部设置 effort**（provider 广告了 reasoning efforts）：effort 作为独立候选维度，可指派。
  - **自带动态思考强度、不能外部设置**：标记 `dynamicEffort: true`，**绝不外部传 effort 字段**（传了无效甚至报错），按模型维度打标签，依赖其自身动态调节。
  - **无思考强度概念**：按模型维度处理。
  - 判定来源：`list_subagent_models`/宿主 effort 广告为准；动手阶段核实如何区分「可设置」与「动态」。
- 持久化失效：provider 指纹变化 ∪ `llm/adapters-updated` ∪ TTL（默认 7 天，可配）∪ 手动刷新。授权过滤每次实时做，不缓存授权结果。
- 任务类型闭集：检索/摘要、简单改写、代码实现、调试、架构/设计分析、数学推理（6 类）。
- 指派默认：内置「胜任优先、避免返工」默认表（简单任务配够用的模型，复杂/易错任务配更稳的强模型，而非一味最便宜）；任务类型先用确定性规则判，判不出才调一次分类器并缓存。标签与指派表都能在设置页改。

## 实施阶段
### 阶段 A：目录持久化（src/store.ts 新建）
- JSON 落盘于插件数据目录（路径取宿主数据目录服务，动手时核实具体 API）。
- 结构：{ version, fingerprint(provider 列表), providers:[{ id, models:[{ id, efforts[], tags, checkedAt }] }], ttlMs }。
- tools.ts 的 listModels 读点改为「先查缓存，失效才拉取并回写」。
- 验收：store 读/写/失效单测 + verify 全绿后停下给你看。

### 阶段 B：三元组标签
- 标签优先级：用户手动覆盖 > 已知映射表 > meta.ts 命名启发式。
- effort 维度：同模型 low/medium/high 视作不同候选，各带成本/强度档；无 effort 则单候选。

### 阶段 C：任务类型固定指派
- 配置 `taskAssignments: { [taskType]: [{ provider?, model, effort? }...] }`，按序选第一个健康且已授权的候选。
- auto 与 recommend 优先查指派表，命中即跳过 LLM 分类。
- 设置页（src/client.tsx）增标签表与指派表编辑。

### 阶段 D：收尾
- 测试补齐 + `npm run verify` 全绿；README/README.en/DEVELOPMENT/ROADMAP 同步。
- 顺手修正 README（见下），推到 origin。

## README 修正（你指出有误）
- README.md 顶部链接与 badge 指向 NinjaSln-labs，实际 origin 是 NeiKos083/dsh-subagent-router。动手阶段确认后更正仓库链接/badge。

## 开放问题（动手阶段核实，不阻塞规划）
- 插件数据目录的宿主 API（存 store.json 的确切路径）。
- host 是否真的把 `agentOptions.reasoningEffort` 透传给子代理（真机试一次）。
