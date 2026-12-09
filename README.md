# dev-loop

开发卡授权范围内，程序按只追加账本推进「开发 → 收货 → 复测 → 独立评审 → 返修或收尾」。正常调度不调用模型；例外写事件，叫醒卡的组长。合入、部署、推送仍须各自核对放行证据。没验证不算通过，技术结论不等于本人验收。

## 快速开始

要求 Node ≥22.19、Git（支持 `merge-tree --write-tree`）、macOS Terminal 和 Pi。Linux 可用 `flock` 跑非窗口工具和测试。不装 npm 依赖。示例中的 `bin/loop` 在其他项目中用绝对路径。

```json
{
  "version": 1, "name": "小改动", "nature": "开发", "target": "dev",
  "flow": ["开发评审", "测试"],
  "tasks": [{"name": "甲", "prompt": "提示词.md", "scope": ["src/**", "test/**"], "test": "node --test test/*.test.ts"}]
}
```

```sh
bin/loop 安装定时                       # 在使用新版的机器上安装一次，测试时不用
bin/loop 启动 docs/batches/小改动/开发卡.json
bin/loop 交付 --说明 '改动和自测'        # 在登记的开发工作区中
bin/loop 查询 --all --brief --json
```

工具或 Pi 插件记完事实即叫醒调度；`bin/loop 安装定时` 在当前用户的 LaunchAgents 安装兜底，按仓库 `config/defaults.json` 的 `tickIntervalSec` 执行 `tick --all`。改间隔或迁移安装路径后重新安装；`bin/loop 卸载定时` 停用并删除该项。没有真实安装权限、或不是 macOS 时，可由现有定时任务运行同一个 `bin/loop tick --all`，也可手工单次运行。切换前确认没有还在办的旧执行。按开工时的配置识别：不含 `lead` 的执行只能查询，`tick` 只刷新投影，不派工或回收旧进程。

### 生产和开发分开

生产副本是专门跑卡的独立克隆，`origin` 指向开发仓库，以 detached HEAD 固定版本。在已含升级工具的生产副本中：

- `node tools/promote.ts 检查`：工作区干净、没有活动执行时，沿 `origin/dev` 的第一父链快进。只越过 `reviewed` 合入和仅改 `docs/`、`issues/` 或根目录 `.md` 的普通提交，遇到不合格提交就停在它之前。
- `node tools/promote.ts 回退`：切回最近一次升级前的提交。不重装刚退掉的版本，有更新的合格版本才继续升级。
- `node tools/promote.ts 安装定时`：为当前 macOS 用户每 300 秒运行一次检查；`node tools/promote.ts 卸载定时` 可停用。

结果为 JSON；日志 `promote.jsonl` 在任务根上一级目录（默认 `~/.dev-loop/promote.jsonl`）。切换中断后，下次检查或回退会核对 HEAD、补记已完成的切换，并隔离未写完的日志尾行。

## 命令

| 命令 | 作用 |
|---|---|
| `启动 <卡> [--派单编号 X] [--指令编号 Y] [--if-start JSON]` | 保留 PA 同步回执；开工后后台准备。可选[开工核对](#pa-指令受理核对)，重复投递返回原执行号 |
| `开工 <卡…> [--依赖 后项=前项] [--话 原话]` | 同一批可传多个卡文件；依赖可重复，项用卡名、路径或从 1 开始的序号 |
| `查询 [<卡或执行编号>\|--all] [--brief] [--json]` | 现算阶段、放行证据异常、等待及组长决定；`--all` 的 message 含组长花费 |
| `tick [--all]` | 每卡补一步，后台工具接力；没有任务目录参数时扫运行目录 |
| `交付 [--说明 文本\|--text-file 文件] [--截图 文件…]` | 开发工作区收货：范围检查后提交、登记；不在这个命令里跑复测评审 |
| `提问 <原话>` | 开发登记疑问并叫醒组长；忙闲均显示「开发中·有疑问」，不是等本人 |
| `答复 <卡或执行编号> (--话 文本\|--text-file 文件) [--if-stop token]` | 原话送开发、叫醒组长；关闭上报或疑问、解除本人中止。带条件时须用执行编号 |
| `续跑 <卡或执行编号> [--话 文本\|--text-file 文件] [--if-stop token]` | 轮数用完加一轮；带话答复；解除环境上报或停止，部署回退失败时重试回退。带条件时须用执行编号 |
| `加轮 <执行编号> <轮数> [--话 原话]` | 按当前耗尽步骤加轮；已有必修不消失，仍须新交付 |
| `停止\|放弃 <执行编号> [--话 原话]` | 停止保留工作区；放弃移除工作区，保留分支与证据 |
| `准备\|开窗口\|复测\|评审 <执行编号> [--commit sha]` | 单步工具；复测、评审仅对登记的收货提交；不替本人增加轮数 |
| `合入 <执行编号或卡路径> [--commit sha] [--接受未验证] [--话 原话] [--推送]` | 本地 dev；显式接受未验证写版本绑定的本人意图；默认不推送 |
| `部署 <执行编号或卡路径> [--commit sha]` | 部署最后收货版本，独立核证，不默认取 dev 上其他版本；本次提交不包含同仓库按成功部署、退回记录算出的线上提交时，拒绝部署 |
| `推送\|释放\|退回\|陪跑 <执行编号>` | 推送已合入版本（只到 origin/dev）、清理干净工作区、回退最新部署、采基线 |
| `对比 <执行编号> [<另一个执行编号>]` | 对比部署快照，只报告差异 |
| `证明 <执行编号>` | 两版隔离跑旧红新绿，只提供防复发证据，不参与放行 |
| `组长 <动作> --json <参数>` | 只接受在运行的那次叫醒；动作须带理由和触发行号。能发话、重跑、取消、复核、收货、加轮、重开会话、稍后、结案、上报、请求收尾；不能写检查结论或扩大授权 |
| `安装定时\|卸载定时` | 管理 macOS 当前用户的 launchd 兜底定时项 |
| `帮助` | 打印命令表 |

成功输出 JSON（`--json` 单行），拒绝/错误 stderr 为 `{error:{category,raw,result?}}`、退出码 1。支持 `--task 名` 核对任务名；有多个活动执行时指定执行号。`LOOP_TASKS_ROOT` 可换执行根目录；开发窗口用 `LOOP_TASK_DIR` 定位。开发入口不接收本人意图或执行附加工具。

## PA 指令受理核对

两个协议分别选用。不带新参数时保留原入口、批次依赖及授权规则；拒收或不支持新参数时，PA 不得去掉条件重发。条件不是授权，不能代替本人放权或复测、评审证据。

### 按核准版本启动：`loop-start-guard/1`

`bin/loop 启动 <card> --派单编号 <dispatchId> --指令编号 <instructionId> --if-start '<下面的 JSON（单个 argv 参数）>' --json`。仅用于单卡，不接收批次或 `--依赖`，两个编号必填。

```json
{
  "protocol": "loop-start-guard/1",
  "repo": "/abs/project",
  "card": "/abs/project/card.json",
  "cardHash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "configHash": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "maxStep": "合入"
}
```

- `repo`、`card` 是核准时的规范绝对路径（`realpath`）；卡参数传该 `card`。`repo` 是卡所在 Git 仓库根。哈希按**原始文件字节**取 SHA-256 小写十六进制（不重排 JSON，不改换行）。`cardHash` 取卡文件，`configHash` 取 `<repo>/.autoreview.json`；读该配置路径确实不存在（`ENOENT`）才传 JSON `null`，空文件不算缺省。示例哈希须替换为实际值。
- `maxStep` 是自动步骤上限，顺序为 `测试`（只做开发、复测和评审）、`合入`、`部署`、`推送`。例如卡含 `部署` 而上限为 `合入`，整单拒收，不截短。上限不补卡未授权的步骤；只推送不部署的批准卡仍须在 `flow` 中省略 `部署`。
- 受理对实际读取的同一份卡与项目配置字节核对并解析（包括 `deploy`）；测试命令、场景等卡字段随该执行固定。哈希不是仓库快照：不绑定 dev-loop 默认配置、Git 分支指针或卡引用的文件内容。Git 起点照旧在准备时选取；提示词、验收文件等按原检查证据规则核对。

接受时退出 0，保留 `{executionId,taskDir,status,state,...}` 的同步回执，另有 `{dispatchId,instructionId,guard,accepted:true}`，`guard` 为核准 JSON 对象。`status.json` 和 `查询 --brief --json` 可用 `dispatchId`、`executionId`、`loop.start={instructionId,guard}` 查回登记。回执丢失可用原指令编号、派单编号、条件和原话重送，即使之后源文件移动也返回原执行；已用编号对应不同输入时不新开。

拒收时退出 1，`error.category` 为 `开工条件拒收`，`error.result` 含 `{dispatchId,instructionId,guard,accepted:false,refused}`（无法解析的字段不回显）。`refused` 为 `invalid_guard`（协议或参数组合不符）、`target_mismatch`（项目或卡路径不符）、`card_changed`、`config_changed`、`step_exceeded`、`instruction_conflict` 或 `invalid_input`（卡/配置不可用等）。不写开工行、不启动对应执行；回执不返回项目配置正文。只有已再次核准的输入才能作为新授权请求。

### 按原停顿续办：`loop-stop-guard/1`

用 `bin/loop 查询 <executionId> --brief --json` 读取执行的 `loop.control={"protocol":"loop-stop-guard/1","token":"…"}`；同一条件也在 `status.json` 的 `loop.control`。只提交查询得到的原 token，不按题面、SHA 或心跳自行计算。

```sh
bin/loop 答复 "$executionId" --if-stop "$token" --text-file answer.txt --json
bin/loop 续跑 "$executionId" --if-stop "$token" --json
```

`需求疑问`（含忙窗当前疑问）、`开发推不动`、Pi 本人中止接收 `答复`；`环境修不好`、`轮数用完`、本执行被 `停止` 接收 `续跑`。轮数用完的续跑仍加一轮；环境修好后，无话续跑也会就这次上报重新叫醒组长。无当前待处置事件、被前置卡停止、已放弃或有未闭合的部署恢复时不发布 `control`。普通已释放执行不发布 `control`；原窗口授权的收尾失败并上报时，才可凭执行编号和当次条件答复或续跑，组长只接办原提交和原意图。未闭合的部署若回退失败，仍用 `续跑 <执行编号>` 重试原回退，不使用 token。旧账本无需迁移；没有本协议的旧投影不可据此发条件命令。

在原命令的卡锁内核对。成功回执含 `{executionId,guard:token,accepted:true,status,...}`。同一等待行的心跳不换 token；忙窗提问的 token 只在原疑问仍有可处置的现场时有效，即使新疑问文字相同也不能用旧 token。拒收退出 1，`error.category` 为 `停顿条件拒收`，`error.result` 为 `{executionId,guard:token,accepted:false,refused}`。`scene_changed` 表示执行不符、停顿已变或已被处理；token 仍匹配但不能做该动作时为 `action_not_allowed`；有效动作的话为空时为 `invalid_input`。拒收不写答复、续跑或加轮。

带条件动作只追加一条含 `stopGuard` 的账本记录。带话续跑保留「答复」类型和原文；需要加轮时同条记录 `level/count`，解除本执行停止时同条记录 `resumeStop`（原停止行号）。写入未到行末 LF，动作不生效，原停顿仍在时可带原条件重送；完整登记后即使丢了回执，也不再受理同一条件。缺少结构化回执时应重查，不得无条件代发。

### 区分复测故障和下游恢复

以 `查询` 返回的 `loop.retest` 和 `ledger.recovery.pendingDeploy` 为准，不从错误原文猜是否该续跑。`retest` 指最后收货版本已登记的最近一次复测结果（已合入优先显示合入绑定的结论）。`ref` 是实际工具的「开始」账本行号；有 E2E 时保留现有 `attempt`。`kind` 是账本故障层，`unit` 是普通检查结论，`result` 是综合结论，`evidence` 提供已有证据路径。工具活跃时还应看 `loop.phase`，前一条结果不代表正在运行的尝试。摘例：

| 查询样本（节选） | 处置依据 |
|---|---|
| `loop.retest={"kind":"重试","ref":7,"result":null,"unit":null,"stale":false,"evidence":[]}` | 调用临时失败，没有普通检查结论；组长处理，只有 `ledger.waiting` 有上报时才需本人处置 |
| `loop.retest={"kind":"产品","ref":18,"result":"失败","unit":"失败","stale":false,"evidence":["…/test.log"]}` | 普通断言失败，按返修/轮数处置，不当成临时故障；即使综合结果是「环境未验证」，`unit:"失败"` 也不是普通检查通过 |
| `loop.phase="部署中"`，`ledger.recovery.pendingDeploy={"commit":"…","ref":12,"evidenceDir":"…"}` | 下游已有未闭合部署尝试，即使复测通过也须等原恢复；回退或部署结论闭合后此字段为 `null`，不等于发布成功 |

没有 `retest` 表示无对应复测记录；`result:null`（无检查结论）、`unit:null`（无普通检查记录，如旧账本）、`stale:true`（不匹配当前证据绑定）、`evidence:[]` 或文件不可读均不能当成通过。旧接口缺少 `pendingDeploy` 字段不等于确认没有待恢复记录。

## 开发卡

卡文件引用相对卡目录，`scope` 相对仓库根。`version: 1`、`nature: "开发"`、`name` 必填；`target` 固定 `dev`，`base` 默认 `dev`（须为已有本地分支，不可为 `main`），`host` 只支持 `pi`。`flow` 以 `开发评审` 开头，按 `开发评审, 测试, 合入, 部署, 推送` 顺序选用；部署、推送须含合入。没有收尾授权就只做检查。批次替代 `next`，每个卡文件仍一个任务。依赖在写任何账本前核对，被依赖的卡必须授权合入；下张卡准备时才取分支起点。

- `tasks[].name`、`prompt`（仓库内文本，≤200 KB）、`scope`（数组或 `{ "allow": [...], "deny": [...] }`，支持目录、`*`、`**`、`?`）。
- `tasks[].test`：项目测试命令；没有可跑的写 `无：原因`，结论显示「没验证」，不满足普通放行。
- `acceptance`：可选验收标准文件，绑定结论。`limits`：覆盖 `测试 / 开发评审 / 部署` 各自的 `maxRepairs`、`timeoutMin`。
- `tasks[].版式`：如 `{ "草图": "页面草图.md", "页面": ["首页", "结果页"] }`。交付附 `首页.png`、`结果页.png` 等截图；页面可写完整截图名。不齐不收货，只发回补图，不扣轮。评审读草图及图像。
- `tasks[].e2e`：场景 `id`、`checks`、可选 `paths`、`dependencies`。从收货版本和 dev 的合并基点选跑（含删除、改名两端）；没设路径则每次跑。`checks` 为名字或 `{ "id": "完成通知数", "expected": 1 }`。[项目报告格式](docs/参考-运行细节.md#e2e-项目报告)。
- `tasks[].proofs`：防复发证明，登记 `issue`、`testFiles`、`test`、`beforeActual`、`expected`、一个 `testName` 或 `scenario` / `checkpoint`。`before` 默认准备时起点，可填本地旧提交。`proofTestDirs` 在项目配置登记。[证明报告](docs/参考-运行细节.md#防复发证明报告)。
- 可选顶层 `profile`（例如 `"后端"`）对应 `docs/knowledge/profiles.json` 的同名项。开工从卡的本地 `base` 分支提交读取，不读工作区版本；只在工作区新增时，填了 `profile` 的卡须先把文件提交到 `base`。未填写走原白名单；填写后，`tasks[0]` 可在内核字段之外填 `cardSchema` 声明的字段。未知字段、内核重名、缺 Profile 或启用第一期预留项会在启动时拒绝。扩展字段及 `file` 原文在开工时固定，进入 Pi 开场与独立评审，不传给测试或部署命令。[Schema 与知识卡格式](docs/参考-运行细节.md#卡类-profile-与渐进知识)。

两类知识告警不阻断执行：未提交的 `docs/knowledge/` 知识变更会列出文件示例，项目快照不含这些改动；仓库已定义 Profile 而卡未填 `profile` 时，会列出可选名称并提示只使用 `通用` 类别。告警在 `启动`、`准备`、`查询 --json`、`summary.md` 和 Pi 开场可见。准备时的记录取代开工记录，后续查询不重扫工作区。

## 配置

`config/defaults.json` → 项目 `.autoreview.json` → 开发卡 `limits`。开工合并固定；机器的 `tickIntervalSec` 除外。要给执行用新配置，请用新的开工输入；旧执行仍用原配置。

- 默认开发 `gpt-6.2-sol/max`、评审 `gpt-6-astra/xhigh`；`newSessionAtContext: 0.5`、`maxParallelCards: 1`、`notifyAutoSummary: true`。默认测试/评审/部署上限为 3/4/2 轮，时限 20/60/20 分钟。部署轮数累计部署失败后组长受理的重试，不因交付换版而清零。
- `lead` 默认 `gpt-6.2-sol/xhigh`（完整模型名见[默认配置](config/defaults.json)），单次 15 分钟，每卡 30 次 / 累计 120 分钟。`extraRounds` 给复测/评审/部署各 3/4/2 轮，每次只加一轮。`retryDelaysMin` 默认 1、5、15、60 分钟，`giveUpHours` 默认 12 小时，只用于组长调用失败；失败不算叫醒次数，实际运行时间仍计入。`lead.cmd` 留空用只读 Pi；替身为仓库相对可执行文件（参数：现场摘要路径、叫醒行号）。旧项目的 `triageModel`、`triageThinking`、`retry`、`cardRetryBudget` 忽略。
- `setup` 环境准备命令、`localFiles` 仓库相对路径清单；原样复制不算越界。`reviewerCmd` 为空用新开只读 Pi；覆盖时是仓库相对可执行评审脚本（参数：轮次、输入路径、会话编号）。
- `snapshot`、`deploy.cmd/check/rollback` 为仓库相对可执行脚本；自动部署须三个均登记。`deploy.env` 为大写环境变量，不用 `LOOP_` 前缀，不写密钥。部署和推送不碰 main、不强推、不 stash/reset 用户改动。
- 部署脚本环境含 `LOOP_DEPLOY_COMMIT`、`LOOP_REPO`、`LOOP_EVIDENCE_DIR`；回退另有 `LOOP_DEPLOY_FAILED`。按复测与评审均通过放行的普通部署，`cmd` 和 `check` 可通过 `LOOP_TEST_PROOF` 读取[复测证明](docs/参考-运行细节.md#合入推送部署释放)；接受未验证及回退不传。
- `knowledge` 可逐键覆盖[默认配置](config/defaults.json)；卡固定开工配置，协调工具读取当前项目配置。开发与评审从两层只读快照加载知识；起点有 `docs/knowledge/index.md` 时不再读根 `REVIEW.md`。[项目评审规则](docs/参考-运行细节.md#项目评审规则)。开发窗口可显式加载[项目验证手册](docs/参考-运行细节.md#pi-开发验证手册)，不替代复测。

## 等本人和证据

只有组长上报、看门狗上报和部署回退失败会显示「等你」（`input_required`）。上报、未答开发提问只拦收尾，不拦正常检查；上报期间在跑的步骤仍写进 message。

| 上报原因 | 如何继续 |
|---|---|
| 需求疑问 | 在原窗口直接回答、用 `答复`，或停止；查询可看要定什么、选项、推荐及账本依据 |
| 轮数用完 | `续跑` 加一轮，或 `加轮`；已有必修仍在。收敛信号在组长现场摘要 |
| 开发推不动 | 在原窗口直接给方向、用 `答复`，或停止；若是看门狗上报，答复后组长获得新预算 |
| 环境修不好 | 修好以后 `续跑`，或停止；部署回退失败由程序直接上报 |
| 本人在 Pi 按 Esc | 不重开、不推通知；本人在窗口再说话或 `答复 --话 继续` 才解除 |

组长或看门狗上报「需求疑问」「开发推不动」时，原 Pi 窗口的第一句普通输入就是正式答复：关闭上报、解除「等你」，评审按「本人答复」读，组长可引用。Pi 已把话送入对话，不再重发；原文仍留在 `窗口原话.jsonl`。收尾命令、Esc 中止时的输入、等续跑或部署回退失败时的输入，以及合入或释放后的输入，都不作为上报答复。没有上述未关上报时（包括答过后再说的话），仍按普通窗口原话处理。合入或释放后的上报仍按[原停顿续办规则](#按原停顿续办loop-stop-guard1)处置。

卡的复测和评审均通过且没在等本人时，可在原 Pi 窗口直接提交以下原话。dev-loop 处理，不需要开发方或本人开终端。去掉首尾空白后必须完全匹配；完成前或等本人时说过的不补执行。

| 窗口原话 | dev-loop 处理 |
|---|---|
| `合入` | 合入本地 dev |
| `部署`、`合入、部署`、`合入并部署`、`合入部署`、`合入和部署` | 未合入先合入，再部署最后收货的版本；未登记齐脚本时提示没部署 |
| `推送`、`合入、推送`、`合入并推送` | 未合入先合入，再推送到 origin/dev |

卡上授权步骤照常自动走。由 `loop 答复` 或组长发话产生的待办都须送达，且同一窗口正常停下。检查完成后的本人答复处理完，不需要为同一提交再交付一次。组长发话后有新交付的，仍按新提交复测、评审；保留原交付的，须在正常停下后成功收货，复用同一提交（`reused`）也算。复测或评审发回的返修仍须新提交。

一旦记下「合入 成功」，就不再复测、评审、发回或重开窗口；评审提示词、配置和 dev 前进不影响这个结论。仍可在同窗追加部署或推送，沿用合入时的放行证据。合入或释放后的正式答复只在仍打开的原窗口原样显示，不启动开发轮；窗口已关则原话留在账本、供组长读取，不挡已授权的收尾。已成功的步骤不重做，同一句原话不重复执行。原窗口显示提交号或失败原因。靠窗口原话合入的卡，要求的步骤全成功、无待办且窗口退出后才释放工作区；卡上授权的收尾成功后仍自动释放。工作区有未提交改动就保留，`loop 查询` 列出文件。

复测跑完失败直接发回，不跑起点对照；工具失败、开发会话异常、停下没交付、轮数用完等例外交组长。新交付作废旧检查并显示提交号。组长回答未关闭的疑问时必须引用开工冻结任务单或正式答复的整句；复核只贴被复核评审所绑定的原文。首次不稳记进评审材料并作废原复测发回；同一测试第二次不稳按产品问题发回。

评审将只因 🟡 待验证知识卡才成立的发现写入「经验提醒」，不算必修。发回及开发开场会显示本次待处理的提醒；开场说明如何在交付说明逐条回复提醒、如何对必修提异议。提醒未回复或核对未过不挡交付；[格式与跟踪方式](docs/参考-运行细节.md#复测与评审输入)。

本人显式 `合入 --接受未验证` 只用于当前复测「没验证」，或当前评审必修且评审发回轮数已用完；须先关闭开发提问和评审阻断。尚有上报时，只能接受全部源于当前交付的「未验证」或「轮数用完」的上报。组长不能接受未验证。

`~/.dev-loop/tasks/<执行编号>/ledger.jsonl` 是唯一推进依据。`status.json` / `checks.jsonl` 为 PA、历史工具用投影，丢失后从账本重写。`tick` 为 `working` 卡刷新 `status.json.updatedAt`，心跳不追加账本、不增加 `seq`。冻结和绑定原文在 `inputs/<哈希>.md`；组长现场、日志和会话在 `lead/`；复核原件在 `review-recheck-<动作行>.md`。`task.json`、`summary.md`、正式答复、窗口原话、检查原稿、截图和部署证据均在执行目录。

`查询 --json` 的 `ledger.lead` 列出事件、决定、引用、花费及预算余量；`summary.md` 的「组长替你定了什么」留存决定、上报及对应答复。两处可见叫醒次数、调用失败次数、累计时长和能从会话读到的 token。`查询 --all` 也在 message 中显示前三项。不直接发送飞书；PA 保持旧接口。

## 协调工具：开工复盘、收单和体检

开工前可用 `node tools/coordinate.ts 开工 --project <项目目录> --card <待开工卡>` 只读预览上一批信号、关单证据及待沉淀条数，达阈值才显示完整提炼命令。指定卡时，`knowledgeWarnings` 按卡的 `base` 检查未提交知识，并提示是否漏填 `profile`。`previous.executions[].rounds` 列上一批每个执行的评审轮数、首轮必修数、复测次数、复测总耗时（毫秒）和结局；只算有正式结论的不同评审轮次，同轮复核不重复计。复测耗时按每次账本「开始」到结论相加，缺记录显示「无记录」，不补零。

`roundIssueChecks` 列近 30 天内开工或出现相关结论、且评审至少 3 轮或当前已停止／已放弃的执行。前置执行停止或放弃时，依赖它的执行记为「已停止」；只有执行自身放弃才记为「已放弃」。前置执行续跑解除停止后，下游结局和提醒随账本重新计算。`issue` 指向正文引用该执行编号的问题单（含 `issues/【history】/`）；找不到时只显示补建提醒，不增加 `blocked`，不改门禁 `ok` 或 `gaps.md`。

`月报 --month YYYY-MM` 默认本机当前月。`month.snapshot` 列本月开工的每个执行及同样的 `rounds`；多仓以 `repo` 区分，填了 `profile` 的卡在各仓内汇总张数、平均评审轮数和平均首轮必修数。平均值不把「无记录」当零。`newActiveRules` 列目前为 `🟢生效`、`updatedAt` 落在该月的知识规则。逐执行读数、profile 汇总及规则名单随预览现算，不另存；原有 `--apply` 月度汇总归档仍保留。`查询`、`体检`、`月报`、`候选决定 --decision <文件>`（已有历史候选）也使用 `--project`。

多仓项目把 `--project` 指向伞项目根，并在该目录的 `.dev-loop-coord.json` 登记独立子仓，例如：

```json
{"repos": ["repos/server", "repos/web"]}
```

协调工具汇总伞根 `issues/` 与已登记子仓的执行记录，线索写到伞根 `.dev-loop-coord/gaps.md`。门禁与项目规则统计按仓校验；多仓提炼的 `path` 和 `from` 使用 `repos/server/docs/knowledge/...` 这样的伞根相对路径，不可跨仓提升。单仓不填 `repos`，继续使用 `docs/knowledge/...`。

知识子命令：`门禁` 校验知识格式并报告告警；相对 `dev`（没有则用 `HEAD`）的未提交知识变更只提示，不影响 `ok`。`rule-events` 从账本与原件现算使用统计，连续多批开发已推送、同次评审仍引用的生效规则记为「失效/表述不清」线索，首月不淘汰。另按卡片统计 `hinted`（提出）、`adopted`（开发声明采纳）、`skipped`（跳过理由核对通过），不自动改变卡片状态。`收集` 在本机 `.dev-loop-coord/gaps.md` 去重追加评审缺口、反复返修、未关闭的漏网问题和规则探针；不再收「本人纠正」，旧行原样保留。问题单单头「状态：」以「已解决」「重复」「不做」开头，或单子已同名移入问题目录的 `【history】/`，下次收集将对应的「漏网问题」旧行记为「已处理」，不新增该单的线索。`提炼` 调只读模型，预览索引、`docs/knowledge/topics/` 主题和知识卡的关联变更。主题只供按需查阅，不是生效规则。只有收到本人批准、登记决定文件后，才能在原参数后加 `--apply <planId>`；成功结算后仍按项目流程本地提交，工具不代提交。`体检` 认可非空的 `docs/knowledge/index.md` 或旧 `REVIEW.md`；问题单用 `知识库` 或 `docs/knowledge` 归因仍须对应的评审规则对照证明才能关单。不改 PA，不代投递或上线。[输入及归档格式](docs/参考-运行细节.md#协调工具的输入和存档)。

## 自检

```sh
node --test test/*.test.ts
bash -n bin/loop bin/pi-dev
node test/replay-history.ts            # 只读比较现有历史执行，不调模型
```

自检软观测 `src/` 下所有 `.ts` 和 `.md` 文件去掉空白字符（JS 正则 `\s`）后的字符总数及参考行数，不设体量上限；分层依赖方向与零第三方依赖仍是硬检查。测试用临时仓库、本地裸仓库、模型 / Pi / 部署替身；不安装 launchd。每个用例用独有目录和继承的归属标记识别进程；收尾只清理本用例的进程，也核对从 `check-worktree` 启动的孤儿 worker。自检最后再次检查，发现本轮残留活进程则失败。重复启动的测试 CLI 复用临时 Node 编译缓存，随自检清理。R1 原有的 `node tools/replay-r1.ts` 另行运行，会调用真实评审、写报告，不属于自检。

- [新版调度需求](docs/需求-调度改为看账本补步骤.md) · [运行细节](docs/参考-运行细节.md) · [项目接入模板](docs/项目模板/README.md) · [写法](docs/写法-需求提示词与验收标准.md)
