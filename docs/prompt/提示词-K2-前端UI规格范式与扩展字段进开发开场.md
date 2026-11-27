# K2-前端UI规格范式与扩展字段进开发开场

## 目标

把前端 UI 规格「通用层定五项范式 → 项目层两级填充 → 单卡按 Schema 校验并同时交给开发与评审」的最后一环打通：

1. **开发与评审对称透传 `cardSchema` 扩展字段**：把开工已快照固定的 `tasks[0]` 扩展字段（含 `file` 类型原文快照）同步写入 Pi 开发窗口开场文件 `opening-*.md`，消除 K1 第一期「只有独立评审看得到、开发开场看不到」的错位。
2. **沉淀前端 UI 五项规格范式与项目模板样板**：在通用写法文档补齐「配色、字体、版式、动效、每块文案」两级填充规则，并在项目模板提供可直接复制的 `profiles.json.示例`（含常规 `前端` 与 `视觉页` 两档）。

体量预计：`src/` 净增不超过 10 行（复用现有 `extensionMaterial`），其余为文档、模板与测试。

## 已拍板

1. **开场注入扩展字段（`src/hosts/launch.ts`）**：
   - `openWindow` 组装 `opening-${start.n}.md` 时，复用 `src/core/review-call.ts` 导出的 `extensionMaterial(t)`，将结果放在 `prompt`、`acceptance` 之后、`## 适用知识（按需读取）` 之前。
   - **兼容规则**：未填 `profile`，或 `extensions.fields` 为空对象 `{}` 时，`extensionMaterial(t)` 返回空数组，开场文件中不出现 `## 卡扩展字段` 标题，现有老卡行为不变。
   - **快照与恢复不变性**：开场白只读开工账本里固定的 `t.extensions`（含 `files[].text`），不回读主仓库或 worktree 里的原文件；断线重开或上下文超限换新会话重开窗口时，仍使用同一份开工快照。
   - **不扩大透传范围**：扩展字段不进入测试环境变量、测试命令参数或部署脚本参数。

2. **前端 UI 五项规格范式与两级填充（`docs/写法-需求提示词与验收标准.md`「三之二、界面卡」）**：
   - 保留现有「版式草图、开工前本人认可、对照草图 `[人工]` 验收、交付附截图、项目规矩不写进通用写法」全部要求不删改。
   - 增补**「五项前端 UI 规格范式与两级填充」**小节，明确通用范式的 5 个维度（① 配色、② 字体、③ 版式、④ 动效、⑤ 每块文案原文）在项目层分两级填充，而不是每张卡把 5 项重抄一遍：
     - **第 1 级（项目底座一次性填好）**：配色、字体、默认动效（含遵循系统减少动态效果）落入项目代码 Design Tokens（如 `tokens.css`）并用 Linter 硬拦裸色值/行内样式；跨页骨架、列表、操作与文案规矩落入 `<项目>/docs/knowledge/rules/`；需要开工防漏校验的卡类输入声明在 `<项目>/docs/knowledge/profiles.json` 的 `cardSchema`。
     - **第 2 级（单卡增量填，按场景分两档）**：
       - **常规业务迭代页（已有设计令牌）**：继承项目底座，不重复抄配色/字体，单卡只定清「版式草图 + 每块区域文案原文（标题、字段、操作、空态、出错态） + 交付截图」；仅在页面有特例动效或主题变化时写覆盖项。
       - **全新视觉页 / 品牌页 / 独立落地页 / 换主题（无现成令牌或突破默认视觉）**：开工前一次性定清全部 5 项（配色、字体、版式草图、动效参数或明确无动效、每块区域文案原文），经本人拍板后再开工；可用项目 `profiles.json` 的 `视觉页` profile 通过 `cardSchema` 强制校验必填，开发开场与独立评审自动读取同一份开工快照。

3. **项目模板样板（`docs/项目模板/项目根/docs/knowledge/profiles.json.示例` 与 `docs/项目模板/README.md`）**：
   - 新增 `docs/项目模板/项目根/docs/knowledge/profiles.json.示例`，提供两档可直接套用的合法 Profile：
     - `"前端"`：`knowledge: ["界面"]`，`cardSchema` 提供可选字段 `文案补充`（`file`）与 `视觉覆盖`（`object`，含可选 `动效`、`主题说明` 字符串），面向已有视觉令牌的常规迭代项目；
     - `"视觉页"`：`knowledge: ["界面"]`，`cardSchema` 声明必填对象 `视觉规格`（`required: true`），属性包含 `配色与字体`（`string`, `required: true`）、`动效`（`string`, `required: true`）、`每块文案`（`file`, `required: true`），与内核 `tasks[].版式`（草图 + 必交截图）组合覆盖全部 5 项且不与内核字段重名。
   - 样板不得包含第一期未实现的预留键（`deliverChecks`、`deploy`、`acceptance`），且可直接被 `src/core/card.ts` 的 `parseDevelopmentCard` 解析通过。
   - 在 `docs/项目模板/README.md` 目录表中登记该示例文件并简述两档用途。

4. **运行文档同步**：
   - 更新 `docs/参考-运行细节.md`「卡类 Profile 与渐进知识」一节：将「扩展原文只进入独立评审，不加到 Pi 开场、测试或部署参数」改为「扩展原文同时进入 Pi 开场与独立评审，不加到测试或部署参数」。
   - 若 `README.md` 涉及该口径，保持一致。

## 边界

- 只改开发卡 `scope` 内文件：`src/**`、`test/**`、`docs/写法-需求提示词与验收标准.md`、`docs/参考-运行细节.md`、`docs/项目模板/**`、`README.md`。
- 不改 `knowledge/**`、`AGENTS.md`、`config/**`、`tools/**`、`bin/**`、任何外部项目或用户全局配置。
- 保持 `src/` 单向分层依赖和零第三方依赖（`src/hosts/launch.ts` 已引用 `../core/review-call.ts`，不破坏分层）。
- 开发自测只跑改动相关测试文件（如 `test/knowledge.test.ts`、`test/dependencies.test.ts`）；全套自检交复测执行。

相关入口：`src/hosts/launch.ts`（`openWindow`）、`src/core/review-call.ts`（`extensionMaterial`）、`src/core/card.ts`（`readProfile`、`readExtensions`）、`test/knowledge.test.ts`、`docs/写法-需求提示词与验收标准.md`（三之二、界面卡）、`docs/参考-运行细节.md`（卡类 Profile 与渐进知识）、`docs/项目模板/README.md`。

## 验收标准

A1. 操作：在临时项目配置 `profiles.json`（含 `string` 与 `object` 内嵌套 `file` 扩展字段），启动带该 `profile` 和扩展值的开发卡，依次执行开窗、交付、复测与评审。
    预期：`opening-*.md` 与 `review-input-r1.md` 均原样包含同一段 `## 卡扩展字段`（含文件快照正文），位置在开场提示词/验收之后、知识索引之前；复测命令参数与环境不带扩展字段。
A2. 操作：延续 A1，在开工后修改主仓库中的扩展 `file` 源文件，再模拟上下文超限新开会话重开窗口。
    预期：新生成的 `opening-*.md` 仍包含开工时的旧文件快照正文，不出现修改后的内容（重启前后）。
A3. 操作：分别对 ① 无 `profile` 的老卡、② 有 `profile` 但 `cardSchema` 为空 `{}` 的卡执行开窗。
    预期：两种情况的 `opening-*.md` 均不出现 `## 卡扩展字段` 标题，其余开场与评审行为不变（旧数据）。
A4. 操作：把 `docs/项目模板/项目根/docs/knowledge/profiles.json.示例` 原样复制为临时项目的 `docs/knowledge/profiles.json`，用 `"视觉页"` profile 构造开发卡：① 缺少必填项 `视觉规格.每块文案` 时调 `bin/loop 启动`；② 补齐 `视觉规格`（含 `每块文案.md`）与 `版式` 后原样重试启动并开窗、交付触发评审。
    预期：第 ① 次同步报错拒绝且不写账本；第 ② 次启动成功，开场白与评审输入均原样附带 `配色与字体`、`动效` 与 `每块文案.md` 正文快照（失败以后重来）。
A5. 操作：核对 `docs/写法-需求提示词与验收标准.md`、`docs/项目模板/README.md`、`docs/参考-运行细节.md` 与 `README.md`。
    预期：五项前端 UI 规格范式与两级填充规则清晰落位，且关于扩展字段同时进入 Pi 开场与独立评审的说明全文一致、无前后矛盾。
A6. 操作：运行全套 `node --test test/*.test.ts` 与 `node tools/coordinate.ts 门禁 --project .`。
    预期：全部测试在 2 分钟内通过，依赖方向与零依赖硬检查通过，知识门禁返回 `ok: true` 且无错误。

## 完成后需要提供

- 改动文件清单及每处一句话说明。
- A1–A6 各自对应的测试名、运行命令和结果；未验证项单列。
- 改动后 `src/` 非空白字符数与参考行数（软观测输出），以及全套自检耗时与测试条数。
