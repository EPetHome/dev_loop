# K1-知识沉淀与卡类Schema

## 目标

按 [需求-知识沉淀与卡类Schema](../需求-知识沉淀与卡类Schema.md) 和 [体量检查改为软观测](../../issues/【req】体量检查改为软观测，取消字符数硬上限阻断.md)，用一张卡分 **段 0 → 段 1 → 段 2** 顺序落地第一期闭环：

- **段 0（前置）**：把 `src/` 体量检查从字符数硬上限阻断改为软观测，保留分层依赖方向与零依赖硬检查，保证后续两段复测不被旧字符上限卡住。
- **段 1（核心）**：落地开卡顶层 `profile` 与项目 `docs/knowledge/profiles.json` 扩展 Schema（`cardSchema` + `knowledge`）、通用/项目两层渐进知识存储与门禁脚本、读侧兜底（开场薄 L0、Pi 路径 `globs` Hook 按会话文件去重推 1 次、评审按起点只读快照硬贴排序 + L0 自查 + 细粒度两行回执容错）。
- **段 2（协调工具）**：落地 `tools/` 从执行目录现算 `rule-events`、5 类客观线索初筛入 `.dev-loop-coord/gaps.md`、替换 `signals.ts` 候选来源为「`gaps.md` + 只读模型语义提炼」并接入既有 `coordinate.ts` 预览/`planId`/决定文件/`--apply` 落盘保护、`coordinate.ts 开工` 阈值提示及误报/僵尸探针。

## 已拍板

### 段 0：体量检查改为软观测

1. 修改 `test/dependencies.test.ts`：移除 `SOURCE_CHAR_LIMIT` 硬上限断言，改为软观测函数，照常统计并诊断输出 `src/` 下所有 `.ts` 和 `.md` 的非空白字符数与参考行数，不因超出字符数失败；保留「合并行不改变非空白字符数」验证，并覆盖超过原 163,000 字符样本时仅报告不失败。
2. 保留 `test/dependencies.test.ts` 中分层依赖方向硬检查、零第三方依赖硬检查和 `launchd` 定时项测试不变。同步更新 `README.md`「自检」一节。

### 段 1：开卡 Profile/Schema、两层渐进知识与读侧兜底

3. **配置（CF1）**：在 `config/defaults.json` 新增 `knowledge` 配置段（并在 `src/infra/config.ts` 合并校验，支持项目 `.autoreview.json` 同名覆盖，开工时快照固定）：
   - `maxAutoInjectRules: 2`、`indexMaxLines: 80`、`cardMaxLines: 60`、`maxActiveRulesPerType: 15`
   - `distillMinGaps: 5`、`distillMaxDays: 7`、`overturnedThreshold: 2`、`overturnedRatio: 0.3`、`zombieZeroHitBatches: 8`、`observeOnlyDays: 30`
   - `distillModel: "openai-codex/gpt-6.2-sol"`、`distillThinking: "xhigh"`、`distillCmd: ""`
4. **开卡顶层 `profile` 与扩展 Schema（`src/core/card.ts`、`src/cli/start.ts`、`src/core/inputs.ts`）**：
   - 开发卡顶层新增可选字符串 `profile`；未写 `profile` 时走原兼容路径，现有老卡不受影响。
   - 写了 `profile` 时，读取项目 `<repo>/docs/knowledge/profiles.json` 中 `profiles[profile]`；文件或条目不存在时同步报错拒绝，不写账本。
   - Profile 支持键：`knowledge`（字符串数组，适用知识类别）、`cardSchema`（定义 `tasks[]` 自定义扩展字段），并预留 `deliverChecks`、`deploy`、`acceptance` 三个键——**第一期若所选 Profile 定义了任一预留键，启动直接报 `UnsupportedError`（「暂未实现」），不静默忽略**。
   - `cardSchema` 声明扩展字段类型（`string` / `file` / `string[]` / `object` 含子属性）和 `required`。**严禁与 `tasks[]` 内核字段重名**（`name`、`prompt`、`scope`、`test`、`limits`、`e2e`、`proofs`、`版式`），重名直接启动报错。未在内核或当前 `cardSchema` 声明的未知字段照旧报错拦截。
   - 合法扩展字段落在 `tasks[0]`（与 `版式` 同级），开工快照固定到账本（`file` 类型按仓库内 ≤200KB 文本校验并读快照）；**第一期透传的唯一落点是将扩展字段原文附进独立评审材料**（`## 卡扩展字段`），并将扩展字段及通用知识快照摘要并入 `binding()` 检查键。
5. **通用/项目两层渐进存储与门禁**：
   - 通用层固定在 `dev-loop` 仓库 `knowledge/`（本批建立 `knowledge/index.md` 及 `rules/`、`practice/` 初始骨架）；开工时把通用层快照固定进执行目录，中途修改仓库 `knowledge/` 不影响已在跑的卡。
   - 项目层在 `<项目>/docs/knowledge/`（`index.md`、`rules/`、`practice/`、`profiles.json`），评审与开发 Hook 一律从 `baseCommit` 导出只读快照读取，不读 worktree 里的修改。
   - L1 卡片格式：顶部 `---` frontmatter 含 `id`、`cardTypes`（数组）、`globs`（可选相对路径通配符数组）、`status`（`🟡待验证` / `🟢生效` / `⚫已废弃`）、`updatedAt`；正文须含五个非空二级标题：`## 触发场景`、`## 反模式`、`## 正确做法与豁免边界`、`## 核对方式`、`## 出处与验证记录`。
   - 提供轻量门禁检查（供 `node tools/coordinate.ts 门禁 --project <项目>` 与 `--apply` 落盘前调用）：检查 `index.md` 行数 ≤ `indexMaxLines`、单张 L1 行数 ≤ `cardMaxLines`、单类活跃 `🟢` 规则数 ≤ `maxActiveRulesPerType`、frontmatter 与五段正文完整、相对链接无坏链；同时报告 `globs` 在当前仓库匹配 0 文件的僵尸告警及 `REVIEW.md` 并存告警。
6. **开场注入与 Pi 路径推送 Hook（`src/hosts/launch.ts`、`src/hosts/pi.ts`）**：
   - 开窗口时按卡的 `profile` 过滤通用层与起点项目层 `index.md`，仅把适用类别的薄 L0 索引写入开场文件，不塞 L1 全文。
   - `src/hosts/pi.ts` 监听 `tool_result`（针对文件读/写/改工具触及的仓库相对路径），与开工通用快照 + 起点项目快照的适用卡片（`🟢` 与 `🟡`，排除 `⚫`）的 `globs` 匹配。
   - **按会话文件（`sessionFile`）去重**：同一 `sessionFile` 内首次命中某张卡片的 `globs` 时，在 `tool_result` 中附带 1 条短提醒（`id` + 一句话要点 + 只读卡片路径），并在执行目录 `ledger.jsonl` 追加 `规则推送` 事实（含 `channel: "dev-hook"`、`file: sessionFile`、`value: { ruleId, ruleHash, triggerPath }`）。同一 `sessionFile` 再次触及或断线续用**原会话文件**重开后再触及，查账本已有记录即不再推；上下文超限/损坏**新开会话文件**后首次触及可再推 1 次。
   - 核心绝不读写 `.dev-loop-coord/`。
7. **评审渐进加载、并存规则与细粒度回执（`src/core/review-call.ts`、`src/core/review-parse.ts`、`src/core/review-prompt.md`、`src/core/checks.ts`）**：
   - **与根目录 `REVIEW.md` 并存规则**：仅有根目录 `REVIEW.md` 时照旧读取；同时存在根目录 `REVIEW.md` 与 `docs/knowledge/index.md` 时，**仅按 `docs/knowledge/` 加载**，不再平铺注入根目录 `REVIEW.md`，并在评审材料顶部显式写明提示。
   - **选卡排序与无 `globs` 归属**：从适用当前 `profile`（或 `通用`）的 `🟢` 规则中，无 `globs` 的只留 L0 索引供 Astra 按需 `read`，不占硬贴槽；有 `globs` 且命中本轮 diff 的，按 **① 命中 diff 文件数降序 → ② `id` 字典序升序** 取前 `maxAutoInjectRules`（默认 2）张直接贴入评审材料，其余命中的在 L0 标 `[本轮命中]`，并附只读快照目录供 Astra 用 `read` 按需翻阅。命中的 `🟡` 卡片标明仅供参考，提示词约束不得凭 `🟡` 列必修（不新增程序拒绝点）。将本次硬贴的规则记入执行目录账本（`channel: "review-auto"`）。
   - **细粒度回执与容错**：在 `src/core/review-prompt.md` 输出格式末尾增加 `## 规则回执`（`- 命中规则：必修第 N 条 ← [[规则ID]]` 或 `无`；`- 规则缺口：无` 或一句话描述）。`review-parse.ts` 解析回执并附在评审记录里（存入执行目录账本）；**回执缺失、格式不对或引用了未知 `[[规则ID]]` 时，绝不影响评审结论、不触发重排重试、不扣轮数**，仅记录原文与异常标签（`回执缺失` / `回执格式异常` / `未知规则ID`）。

### 段 2：协调层现算、`.dev-loop-coord/gaps.md` 收集、语义提炼与复用 `--apply`

8. **纯账本现算 `rule-events`（`tools/coordination/`）**：
   - 从项目各执行目录的 `ledger.jsonl` 与评审原文现算 `injected`（`dev-hook` / `review-auto`）、`cited`（来自 `必修第 N 条 ← [[ID]]`）、`overturned`（**第一期只认结构化事实**：第 `r` 轮 `必修第 N 条 ← [[ID]]` 在第 `r+1` 轮 `## 上轮必修复查` 中对应「第 N 条：接受异议」）、`penetrated`（新建 `issues/【bug】*` 归因明确提及该规则 ID）。核心不写 `.dev-loop-coord/`。
9. **5 类客观线索初筛入 `<项目>/.dev-loop-coord/gaps.md`**：
   - 新增协调子命令 `node tools/coordinate.ts 收集 --project <项目>`：扫描新增执行与问题单，仅对 5 类客观事件向 `.dev-loop-coord/gaps.md` 去重追加索引行（时间、一句话线索、类别、状态、原件路径）：① 评审回执非空 `规则缺口`；② 单批返修 ≥2 轮的同类必修或反复复测失败；③ 新建漏网 `issues/【bug】*`；④ 窗口本人纠正原话 / 正式答复（排除 `继续`/`合入`/`部署`/`推送` 等流程口令）；⑤ 规则异常探针信号（误报：`overturned >= overturnedThreshold` 或 `overturned / cited > overturnedRatio`；僵尸：`globs` 匹配 0 文件或连续 `zombieZeroHitBatches` 批同类卡零命中；穿透：`penetrated >= 1`）。
   - 顺利一次通过、无缺口的普通卡写 **0 行**；收集只写 `.dev-loop-coord/gaps.md`，绝不修改代码仓库、`rules/` 或 `practice/`。
   - 新接入项目在 `observeOnlyDays`（默认 30 天）内只记录观测与线索，不产出自动淘汰建议。
10. **挂回 `coordinate.ts 开工`、语义提炼与复用 `--apply <planId>`**：
    - 保持 `coordinate.ts 开工` 默认只读不写文件：同时读取 `.dev-loop-coord/gaps.md`（及未落盘新线索）计算待处理条数和距上次沉淀天数；当 `待处理 >= distillMinGaps` 或 `距上次 >= distillMaxDays 且待处理 >= 1` 时，在报告中标明 `distillReady: true`、原因和完整提炼命令 `node tools/coordinate.ts 提炼 --project <项目>`。未达标时不提示、不调模型。
    - 新增 `node tools/coordinate.ts 提炼 --project <项目> [--cross-project <其他项目>…] [--decision <文件>] [--apply <planId>]`：
      - 默认只读当前项目，不读取其他项目 `.dev-loop-coord/`；仅当显式传入 `--cross-project` 时，只传递脱敏的一句话线索与出处路径给提炼模型。
      - 提炼模型调用入口：优先 `config.knowledge.distillCmd`（测试用替身脚本），否则调用只读 `pi -p --no-session --no-tools --no-extensions --no-mcp --no-skills --no-context-files`（模型/档位取 `distillModel`/`distillThinking`）。
      - 模型输出结构化提案，经 `coordinate.ts` 转换为预览 `Plan` 并生成唯一 `planId`（即 `proposalId`）；落盘严格复用 `tools/coordination/write-plan.ts` 既有的「预览得 `planId` → 写入 `本人决定/*.json` → `--apply <planId>`」路径（锁内重算、保留原件、冲突检测、多 Agent 重复执行幂等识别），并在落盘前强制跑第 5 条门禁校验（不通过拒绝落盘）。
11. **不做的事**：不装 `launchd` 知识巡检定时项；不改 PA；不改 `registry.json`；不改 `work-wiki`；不改用户全局「开工」技能；不实现第 3 步正反 diff 回归评测 `eval_run`；不做「返修按错误关键词附 L1」。

## 边界

- 只改开发卡 `scope` 内的文件（`src/**`、`config/**`、`knowledge/**`、`tools/**`、`test/**`、`README.md`、`docs/参考-运行细节.md`）。不改 `docs/需求-*.md`、`docs/写法-*.md`、`AGENTS.md`、`issues/`、`bin/`、PA 或全局配置。
- 保持零第三方 npm 依赖和 `src/` 单向分层依赖；保持全套自检在 2 分钟内通过，测试用临时仓库与替身窗口/模型。
- 开发自测只跑与本次改动相关的测试文件；全套自检交复测执行。

相关入口：体量检查在 `test/dependencies.test.ts`；配置在 `config/defaults.json` 和 `src/infra/config.ts`；开卡解析在 `src/core/card.ts` 和 `src/cli/start.ts`；检查绑定在 `src/core/inputs.ts`；开窗和 Pi 扩展在 `src/hosts/launch.ts`、`src/hosts/pi.ts`（现有测试 `test/pi.test.ts`）；评审拼装和解析在 `src/core/review-call.ts`、`src/core/review-parse.ts`、`src/core/review-prompt.md`、`src/core/checks.ts`（现有测试 `test/review-material.test.ts`、`test/ledger-flow.test.ts`）；协调工具在 `tools/coordinate.ts`、`tools/coordination/signals.ts`、`tools/coordination/write-plan.ts`（现有测试 `test/coordinate.test.ts`）。

## 验收标准

A1. [段 0] 操作：在临时目录构造 `src/` 超过 163,000 非空白字符的样本并运行体量观测及 `node --test test/dependencies.test.ts`。
    预期：输出精确非空白字符数与参考行数并全部通过（不阻断）；分层依赖方向与零依赖仍保持硬检查。
A2. [段 1] 操作：在项目 `docs/knowledge/profiles.json` 中为顶层 `profile: "后端"` 声明 `tasks[]` 扩展字段 `迁移说明`。先用含未声明字段 `未知项` 的卡调 `bin/loop 启动`，再改用合法 `tasks[0].迁移说明` 原样重试并触发评审。
    预期：第一次同步报错拒绝且不写账本；第二次启动成功，且独立评审材料中原样附带 `迁移说明`（失败以后重来）。
A3. [段 1] 操作：① 用无 `profile` 的老卡在仅有根目录 `REVIEW.md` 的项目走完启动、交付、复测、评审；② 在同时存在根目录 `REVIEW.md` 与 `docs/knowledge/index.md` 的项目触发评审。
    预期：① 全程通过并读起点根目录 `REVIEW.md`；② 仅按 `docs/knowledge/` 加载（不重复平铺根目录 `REVIEW.md`），且评审材料与门禁明确提示旧 `REVIEW.md` 未再加载（旧数据）。
A4. [段 1] 操作：启动带 `profile` 卡，让 Pi 在同一会话文件内连续 3 次读写匹配某规则 `globs` 的文件；断线后用**原会话文件**重开再读写同一文件；上下文超限**新开会话文件**后再读写同一文件。
    预期：首次触及推 1 条短提醒并在执行账本记 1 条推送事实；第 2、3 次与原会话重开后均不重推；新会话文件首次触及时再推 1 次并记录（重复、重启前后）。
A5. [段 1] 操作：开发卡开工后，修改项目 `profiles.json`、通用层 `dev-loop/knowledge/`，并在 worktree 中修改 `docs/knowledge/rules/` 后交付触发评审。
    预期：本执行仍按开工快照的 Profile/通用知识与起点 commit 的项目只读知识快照评审，不受运行中改动影响。
A6. [段 1] 操作：配置 3 张 `globs` 命中不同 diff 文件数的 `🟢` 卡、1 张无 `globs` 同类 `🟢` 卡和 1 张命中 `🟡` 卡，用替身评审分别输出：① 含 `必修第 1 条 ← [[ID]]` 与非空 `规则缺口`；② 缺失回执或引用不存在的 ID。
    预期：材料按「命中文件数降序 → ID 字典序」硬贴前 2 张 `🟢` 卡，无 `globs` 卡留 L0 不占硬贴槽，`🟡` 标明仅参考；回执原文记入执行目录；缺回执或未知 ID 时照常登记结论、不重试、不扣轮，仅记异常观测。
A7. [段 1] 操作：对 `index.md` 超 80 行、单张卡片超 60 行、单类活跃 `🟢` 超 15 张、或卡片缺正反例/含坏链的样本运行 `node tools/coordinate.ts 门禁 --project <项目>`。
    预期：每种违规均被门禁明确报错拦截，合规样本通过。
A8. [段 2] 操作：分别跑通 1 张无缺口一次过的普通卡和 1 张带评审缺口及漏网 bug 单的卡，运行 `node tools/coordinate.ts 收集 --project <项目>` 并检查工作区与 `.dev-loop-coord/`。
    预期：普通卡写入 0 行；异常卡仅向 `.dev-loop-coord/gaps.md` 追加索引行（仓库工作区及 `rules/`、`practice/` 无改动），且 `rule-events` 由 `tools/` 从执行目录现算得出，核心未写协调目录。
A9. [段 2] 操作：使 `.dev-loop-coord/gaps.md` 待处理线索达到配置阈值（默认 5 条），运行 `coordinate.ts 开工`；随后运行 `coordinate.ts 提炼`（用替身 `distillCmd`）预览得 `planId`，由模拟 Agent A 写决定文件并执行 `--apply <planId>`；再由模拟 Agent B 用同一 `planId` 执行 `--apply`。
    预期：`开工` 输出标明已达阈值并给出完整提炼命令；Agent A 过门禁落盘并归档；Agent B 执行时识别为已处理，不重复写入（重复）。
A10. [段 2] 操作：① 构造某 `🟢` 规则被 `必修第 1 条 ← [[ID]]` 引用并在下轮复查「接受异议」累计 2 次；② 删除仓库中某规则 `globs` 指向的目录。运行 `tools/` 统计与探针。
     预期：现算出该规则 `overturned=2` 与误报率并向 `.dev-loop-coord/gaps.md` 追加「疑似误报」线索；检出锚点匹配 0 文件并追加「僵尸/锚点失效」线索；首月观测期内不触发自动淘汰（移除以后的残留）。

## 完成后需要提供

- 段 0、段 1、段 2 各自改动的文件与一句话说明。
- A1–A10 与下方测试清单 T1–T5 各自对应的测试名、运行命令和结果；未验证项单列。
- 改动后 `src/` 非空白字符数与参考行数（软观测输出），以及自检耗时与测试条数。

| # | 段 | 测试清单（同批交付） | 预期 |
|---|---|---|---|
| T1 | 段 1 | `profiles.json` 声明与内核字段（如 `版式`、`test`）重名的扩展字段 | 启动同步报错拒绝，不写账本 |
| T2 | 段 1 | `profiles.json` 声明第一期预留键 `deliverChecks`、`deploy` 或 `acceptance` | 启动同步报错「暂未实现」，不静默忽略 |
| T3 | 段 1 | 一轮 3 条必修仅第 2 条引用 `[[R2]]`，下轮复查仅第 2 条为「接受异议」 | 仅 `R2` 记 1 次 `overturned`，未引用规则不误算 |
| T4 | 段 2 | `gaps.md` 未达阈值（如 2 条且距上次 <7 天）时运行 `coordinate.ts 开工` | `distillReady: false`，不提示提炼、不调模型 |
| T5 | 段 2 | 默认提炼不跨项目读其他项目 `.dev-loop-coord/`；显式传 `--cross-project` 时仅传脱敏线索与出处路径 | 默认项目隔离；跨项目不泄露私有原文 |
