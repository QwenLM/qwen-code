# Loop 灰度开关与信号

[English](2026-11-12-loop-rollout-switches.md) | [简体中文](2026-11-12-loop-rollout-switches.zh-CN.md)

- **状态**：切片 1（nightly 组）已合入（#17050）；切片 2（按入口默认值）已合入（#17055），其中移除 schema 默认值的一步随 headless 默认值翻转完成；切片 3 已合入（#17256）；切片 4 已由 #17172 交付。#17045 的 K 块随后删除了两个开关、其按入口默认值以及切片 3 的 loop 可见性：headless、ACP、两个 TUI 和 AgentCore 运行在内核上，speculation 和 Hosted Harness 通过共享 loop 发送模型轮。
- **跟踪**：#17045 的 B 块。阶梯、灰度规则与能力台账属于统一 loop 设计（`2026-10-23-unified-agent-loop.md`）、事件总线设计（`2026-11-11-event-bus-agent-loop.md`）和 #17045 的 A 块；本文档只设计 B 块负责的开关机制与信号。
- **核对提交**：upstream `acc07c2eb0`（2026-11-12）。

## 问题

共享 agent loop 及其事件总线内核由两个实验性设置承载，但灰度机制无法一次一个入口地放开它们：

1. **一个布尔值管所有入口。** `experimental.unifiedAgentLoop` 同时覆盖 headless、ACP、两个 TUI 和 AgentCore；`experimental.eventBusAgentLoop` 覆盖 headless。今天改一次默认值，所有入口一起动。
2. **环境变量只能强制开启。** `QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP === '1'` 时 `Config.isUnifiedAgentLoopEnabled()` 返回 `true`，否则返回设置值（`packages/core/src/config/config.ts:10833`）；事件总线 getter 同形（`:10838`）。没有办法从环境变量把某个入口强制关回去，而灰度规则要求环境变量作为切回手段。
3. **没有按入口解析。** 所有调用方读同一个无参 getter：headless（`packages/cli/src/nonInteractiveCli.ts:2742`）、ACP（`packages/cli/src/acp-integration/session/Session.ts:7559`）、Ink（`packages/cli/src/ui/hooks/use-llm-stream.ts:5063`）、OpenTUI（`packages/cli/src/ui/opentui/live-session.ts:1087`）、AgentCore（`packages/core/src/agents/runtime/agent-core.ts:1101`，经由 `runtimeContext`）。
4. **nightly 信号不完整。** Linux E2E 矩阵在 schedule/dispatch 时跑 `unified` 组（`.github/workflows/e2e.yml:270`）；OpenTUI 任务（`:617`）没有 agent-loop 矩阵，也没有任何一组开着事件总线内核。OpenTUI 的 14 晚计数和每个内核默认值都在等这些组。
5. **两个对拍 off 臂没有被强制。** ACP 对拍的 off 臂删除环境变量（`integration-tests/cli/acp-agent-loop-parity.test.ts:331`），TUI 对拍的 off 臂只是不设置它（`integration-tests/interactive/tui-agent-loop-parity.test.ts:500`）。默认值一旦开启，这两个 off 臂都会跑新路径，对比就悄悄变成了同一条路径自己比自己。headless 对拍已经用显式的按臂设置强制了两臂（`integration-tests/cli/agent-loop-parity.test.ts:243`）。
6. **会话不说自己走了哪条 loop。** 内核有 `[EVENT_BUS]` debug 标记（`packages/core/src/event-bus/adapter.ts:23`）；共享过程式路径和旧路径没有对等标记，`/about` 和 `/bug` 也没有 loop 行。

## 切片

除注明外，每个切片一个 PR。期限取自 #17045。

| 切片 | 内容                                                                     | 期限  |
| ---- | ------------------------------------------------------------------------ | ----- |
| 1    | nightly 组：OpenTUI 开共享 loop；Linux 与 OpenTUI 两个开关都开           | 11-16 |
| 2    | 两个开关的按入口默认值、环境变量强制开/关、对拍两臂强制                  | 11-19 |
| 3    | loop 可见性：每个入口的 debug 标记，`/about` 与 `/bug` 里的一行          | 11-19 |
| 4    | 修复 #16710；#16505、#16787、#16947、#17131 分类后关闭——已由 #17172 交付 | 11-19 |

切片 2 与切片 3 在 diff 仍可评审时可以合成一个 PR；切片 4 已由 #17172 交付。

## 切片 1：nightly 组

Linux 矩阵增加第三个 `agent-loop` 值 `kernel`，OpenTUI 任务加上它从未有过的同款矩阵。push 仍保持每个沙箱一组、OpenTUI 一组，push 的池与 hosted 负载不变；schedule 与 dispatch 跑全集。

**Linux（`e2e-test-linux`）。**

- 矩阵：`agent-loop` 在 push 时解析为 `["current"]`，其他事件解析为 `["current","unified","kernel"]`（今天是 `["current","unified"]`）。
- 排除：`sandbox:docker` 同时排除 `unified` 和 `kernel`（今天只排除 `unified`）；开关组与既有 unified 组一样无沙箱运行。
- `Run E2E tests` 步骤的环境变量：
  - `QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP`：`matrix.agent-loop != 'current'` 时为 `'1'`，否则 `'0'`。
  - `QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP`：`matrix.agent-loop == 'kernel'` 时为 `'1'`，否则 `'0'`。

  切片 1 给其他组导出的是 `''`；#17048 把它改成 `'0'`，所以入口的默认值翻转之后，不属于共享 loop 的组仍留在现有 loop 上。

- 任务名后缀：`unified` 为 ` - unified agent loop`（不变），`kernel` 为 ` - event-bus kernel`。

**OpenTUI（`e2e-interactive-opentui`）。**

- 同款 `agent-loop` 矩阵表达式、`fail-fast: false`，以及 `Run interactive E2E tests (OpenTUI)` 步骤上的同两个环境变量。
- 任务名加同款后缀。
- 渲染器仍由运行命令里既有的 `QWEN_E2E_RENDERER=opentui` 钉在 `opentui` 上；矩阵加的是 loop 臂，不是渲染器臂。

**内核组今天实际跑什么。** 内核开关已到达 headless、ACP、Ink、OpenTUI 与 AgentCore。Linux 内核组让 headless 及其子代理跑事件总线路径，OpenTUI 内核组让 OpenTUI 跑事件总线路径。这些组累积 nightly 计数，并随着每个入口的第 3 步落地验证接线。

**隔离的交互套件能收到开关。** 约一半交互套件从零构建子进程环境（`inheritEnv: false`）以排除操作者环境，因此各组导出的开关到不了它们，它们会在每个臂上都跑默认 loop。`InteractiveSession.start` 只把这两个 loop 变量转发进隔离环境（测试自己的 `options.env` 仍可覆盖），于是开关组让整个交互套件都跑到共享 loop。一个真实 spawn 用例钉住开关到达、操作者变量不泄漏、且测试自己的 `env` 值优先于转发值；`scripts/tests/interactive-session-start.test.ts` 的 PR 门禁字节形状 pin 守住转发块与合并顺序。

**元测试。** `scripts/tests/e2e-workflow.test.js` 新增一个 describe 块，像并发 pin 求值自己的表达式那样，对 `push`、`schedule`、`workflow_dispatch` 求值真实的矩阵与环境变量表达式：push 在两个任务上都只产生 `current`；schedule/dispatch 产生全部三个值；docker 排除两个开关组；每个矩阵值在两个任务上映射到期望的一对环境变量值。既有的任务结构 pin（install 重试清单、artifact 时限、单一 build）不变，因为没有增删任务。

**headless 对拍的内核维度也被强制。** headless 对拍把两个 loop 变量都 stub 掉，并用按臂设置强制各臂——unified 开关关/开，以及每个场景里内核开关关/开。stub 是为了不让 nightly 组的环境变量覆盖这些按臂设置：内核组里环境里的内核变量是 `1`，不 stub 的话会把每一臂都强推到内核上、让对比塌掉。ACP 对拍跑三个臂（current/shared/kernel），按臂用整值强制两个 loop 变量——unified 开关 current 臂 `0`、shared/kernel 臂 `1`，内核开关仅 kernel 臂 `1`（切片 2 强制关）。TUI 对拍用 `inheritEnv: false`，但 `InteractiveSession` 现在会把两个 loop 开关转发进这个隔离环境（好让 nightly 组到达其他交互套件）；因此 TUI 对拍通过 `options.env` 显式钉住每一臂——unified 开关控制臂 `0`、共享臂 `1`，这两臂的内核开关都是 `0`，OpenTUI 另加第三臂把内核开关设为 `1`、须与共享臂一致——覆盖转发值，其对比不受影响。

**体积棘轮。** `e2e.yml` 当前 45412 字节，基线 45412，容差 4096 字节；新增的矩阵、env 行与后缀必须留在容差内，否则在同一 PR 里更新 `.github/workflows/.size-baseline` 并说明原因。

## 切片 2：按入口默认值与强制的对拍两臂

**解析顺序。** 对每个入口、每个开关，第一条能回答的规则生效：

1. 环境变量，当它指向该入口时；
2. 显式设置（`experimental.unifiedAgentLoop` / `experimental.eventBusAgentLoop`），当它被设置时；
3. 该入口的内置默认值——共享 loop 在所有入口（包括 Hosted Harness）默认为 `true`。内核在 headless、ACP、两个 TUI 和 AgentCore 默认为 `true`。每个开关在其余入口默认为 `false`。每个灰度 PR 只翻转一个入口的默认值。

**入口标识符。** `headless`、`acp`、`ink`、`opentui`、`agent-core`、`speculation`、`hosted`。它们命名的是 loop 入口，不是包：Ink TUI 是 `ink`，OpenTUI 渲染器是 `opentui`，跑在 AgentCore 上的子代理是 `agent-core`，Hosted Harness 是 `hosted`——它只开启模型轮，其 journal 化工具派发仍留在 `hosted-harness-model.ts`。

**环境变量文法。** `QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP` 与 `QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP` 都接受：

- `1`——强制所有入口开启（今天唯一的行为，不变）；
- `0`——强制所有入口关闭（新增；切回手段）；
- 逗号分隔的 token 列表，每个 token 是 `<surface>`（强制开）或 `<surface>=0` / `<surface>=1`（强制关/开）；列表没有点名的入口落到规则 2–3。例：`headless,acp=0` 强制 headless 开、ACP 关，其余交给设置与默认值。

token 去除首尾空白；空 token 忽略；未知入口名忽略并记 debug 日志，这样为新版 CLI 写的列表不会弄坏旧版 CLI。畸形 token（`surface=2`）同样忽略，而不是在启动时抛错。

**getter 形状。** `Config.isUnifiedAgentLoopEnabled(surface)` 与 `Config.isEventBusAgentLoopEnabled(surface)` 接收入口标识符；每个调用点写明自己的入口。AgentCore 的 `runtimeContext` 钩子传 `agent-core`。#17029（已合入）的 speculation 读取点传 `speculation`。共享 loop 关闭时内核开关仍然无效——解析按开关各自进行，内核只作用于 `runAgentLoop` 内部。

**设置在运行时变为三态。** CLI 不再把未设置塌缩成 `false`（本切片之前 `packages/cli/src/config/config.ts` 是 `?? false`）；core 参数变为 `boolean | undefined`。合并后的设置对未设置的键本来就保持 undefined——加载器不会物化 schema 默认值（`packages/cli/src/config/settings.test.ts:4679` 钉住了这一点）——所以运行时不需要任何 schema 改动就能区分「未设置」和「显式关闭」。Headless 内核默认开启时，移除了 `experimental.eventBusAgentLoop` 的 schema 默认值 `false`，并新增 `unsetToggleValue: true`。缺少这个覆盖值时，`nextBooleanSettingValue`（`packages/cli/src/config/settingsUtils.ts:693`）会在首次切换未设置的开关时写入 `false`。有了覆盖值，两个设置对话框和 `/config` 首次切换仍写入 `true`。Web Shell 设置面板读取生效的设置值。

**对拍两臂强制。** 同一 PR 内：ACP 对拍的 off 臂把环境变量设为 `'0'` 而不是删除；TUI off 臂已在切片 1 钉住 `'0'`，切片 2 让 `'0'` 表示强制关闭。headless 对拍保留显式的按臂设置。有了切片 2 的强制关闭语义，`'0'` 无论默认值如何都钉住 off 臂；在切片 2 落地前，`'0'` 是惰性的（只读 `'1'`），所以 ACP 对拍改动可以与机制同 PR 安全落地。

**与 PR 17048 的分工。** 双向强制关闭与 PR 17048（「feat(core): let the loop switches be forced off, not only on」，已合入）重叠。两者按范围分工而非重复实现：本切片负责按入口解析、整值 `1`/`0` 与逗号列表文法、以及项目级 `.env` 排除；PR 17048 负责整值 `true`/`false` 拼写与 nightly `current` 腿钉住（参考腿导出 `0` 而非空值）。因此本切片今天只接受 `1`/`0` 作为整值，`true`/`false` 值在 17048 落地前回退到设置。后落地方负责协调共享站点——Config getter、四份设置副本与 `e2e.yml`。有两条约束贯穿分工：`true`/`false` 拼写必须保持仅整值（列表内的裸 `false`，如 `headless,false`，不得强制所有入口关闭——解析模块单测已对 `1`/`0` 钉住同一规则）；`current` 腿钉住必须在第一个入口默认值翻转之前落地。在那次翻转之前，参考腿的空值解析到全 `false` 默认值，所以该钉住对本切片不承重——本切片不翻转任何默认值。

## 切片 3：loop 可见性

- 每个入口在 loop 入口处记一条 debug 标记，写明入口与解析出的路径（`legacy`、`shared`、`kernel`），走内核 `[EVENT_BUS]` 标记所用的同一个 `debugLogger` 通道，让每个入口的运行路径都能从 debug 日志证明，而不是靠假设。
- `/about` 增加一行，写明当前入口解析到的 loop；`/bug` 在它构建的报告里包含同一行。这一行由入口所用的同一个解析函数导出，不是规则的第二份副本。

## 切片 4：CI 失败 issue —— 已由 #17172 交付

五个对拍 CI issue 均被分类为测试 harness 竞态而非 loop 回归，并由 #17172（2026-11-13 合入）关闭：

- **#16710**（headless 对拍，`parallel read-only batch`）：`QWEN_RUNTIME_DIR` 移到了工作区外，但 `QWEN_HOME` 仍留在 `<workspace>/.qwen-home`；后台 OpenAI 日志 housekeeping 与 `getFolderStructure` 竞态写入 `.openai-logs-cleanup-<hash>`，把其中一臂的启动目录列表推到 20 项截断上限。#17172 把 `QWEN_HOME` 指向 scratch 运行时目录、用夹具初始 home 文件做种子，并钉住运行期间 `.qwen-home` 列表不变。
- **#16505 / #16787 / #16947 / #17131**（TUI 对拍）：#16881 修稳连续审批等待后，剩余失败是三类 harness 时序竞态——`/goal` 在 Ink 异步 `CommandService` 注册它之前就被提交、`turnEnds` 的静默输出检查在该轮请求到达前恒真、`Ctrl+Y` 重试在 `Press Ctrl+Y to retry` 提示出现前就发出。#17172 先探测并清空 `/`、要求达到预期请求数再收尾、并等待重试提示。

## 设计决定

| 决定                                    | 理由                                                                                                                                                            |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 矩阵值 `kernel`，该组两个环境变量都置 1 | 该组的契约是「两个开关都开」，与今天哪些入口读内核开关无关；任何入口的第 3 步落地时无需返工                                                                     |
| push 只保留 `current`                   | unified 组已经确立开关组是定时信号；给每次 push 再加两组会成倍增加池与 hosted 负载，而没有任何默认值修改会在白天读这个信号                                      |
| 环境变量列表文法带 `surface=0/1` token  | 灰度规则需要按入口强制关（切回）和按入口强制开（对拍臂、定向金丝雀）；裸 `1`/`0` 让所有既有脚本继续工作                                                         |
| 未知 env token 忽略而非报错             | 前向兼容：点名了旧版 CLI 没有的入口的列表，不能弄坏那个 CLI 的启动                                                                                              |
| 一个布尔设置仍是一个布尔                | 统一 loop 设计规定「设置被设置时用设置，否则用入口默认值」；按入口的设置会让 schema 副本（Web Shell、VS Code）成倍增加，换来的粒度环境变量列表已经提供          |
| schema 默认值保留到第一个入口翻转       | 运行时三态不需要 schema 改动（合并设置对未设置键保持 undefined）；更早移除 `default: false` 会经由 `nextBooleanSettingValue` 把对话框的第一次切换从开启翻成关闭 |
| 对拍 off 臂与强制关闭同 PR 切换到 `'0'` | 更早落地 `'0'` 是惰性的但有误导性；只落强制关闭而不修对拍，会让 off 臂在默认值翻转的那一刻开始泄漏                                                              |

## 约束与风险

- loop 契约（`AgentLoopHost`、`runAgentLoop` 选项）同一时间只有一个负责人（#17045 C 块）；切片 2 改的是 Config getter，不是契约，但 getter 签名与 #17029（speculation）共享——协调落地顺序。
- 与 PR 17048 的强制关闭分工对顺序敏感：其 `current` 腿钉住必须在第一个入口默认值翻转之前落地，其 `true`/`false` 拼写在 rebase 到按入口 resolver 时必须保持仅整值。本切片不翻转任何默认值、整值只接受 `1`/`0`，因此两种落地顺序下都安全。
- 内核组每晚跑内核路径；K 块的取消与有界收尾已经合入（#17145）。headless、ACP、两个 TUI 和 AgentCore 默认运行在内核上，因此它们任一在内核组（Linux 组或 OpenTUI 组）上的失败就是其默认路径的回归，按回归处理。这个组把内核变量对所有入口都设为 `1`，所以它是它所运行的四个入口默认路径的替身，而不是实际发布的组合；headless 可见性测试在两个开关都未设置时运行，只检查 headless 走内核。对内核仍默认关闭的入口，内核路径失败不是其默认路径的回归：它让该入口在内核默认开启之前的晚数重新计算，除非失败的测试与 loop 无关、且在 main 上关闭开关时也以同样方式失败。无论哪种情况，都不得阻塞其他组（`fail-fast: false` 已经保证）。
- schema 默认值保留到第一个入口默认值翻转：更早移除会改变设置对话框的第一次切换行为（`nextBooleanSettingValue`），超出切片 2 的范围。headless 默认值翻转时连同对话框的处理一起移除它。
- workflow 体积棘轮：`e2e.yml` 增长超过 4096 字节容差需要同 PR 更新基线。

## 验证计划

- **切片 1**：`npm run test:scripts:unit`（e2e-workflow 元测试，含新增的表达式求值 pin）、`actionlint .github/workflows/e2e.yml`、Prettier、workflow 体积门；然后在 PR 分支上 `workflow_dispatch` 跑一次 E2E workflow，证明三个新组启动并在开关接线下通过。
- **切片 2**：解析矩阵的单测（env × 设置 × 默认值 × 入口，两个开关，畸形与未知 token）、CLI config 接线测试、三个对拍套件本地关重试跑、`npm run build && npm run typecheck`。
- **切片 3**：`/about` 与 `/bug` 行及标记的单测；每个入口一次 debug 日志 E2E 检查。
- **切片 4**：从失败运行的 artifact 复现 #16710；三个 flake 分类的 nightly 证据。

## 验收标准

#17045 中 B 块的六个勾全部打上，每一个由已合入的 PR 或已记录的分类支撑：

1. OpenTUI + 共享 loop、Linux/OpenTUI + 两个开关的 nightly 组存在并按 schedule 运行（已合入 #17050）；
2. 共享 loop 按入口解析，环境变量可强制开/关；
3. 内核以同样方式解析；
4. 每个对拍臂都被显式强制；
5. 每个入口的 loop 在 debug 日志、`/about` 与 `/bug` 中可见；
6. #16710 已修复，其余 issue 已分类关闭（已由 #17172 交付）。

## 待解问题

- ~~设置加载器是否会把 schema 默认值注入合并后的设置对象？~~ 准备切片 1 时已解决：不会——合并后的设置对未设置的键保持 undefined（`packages/cli/src/config/settings.test.ts:4679` 对 `goals.modelProposed` 钉住了这一点），所以运行时三态只需要 CLI 不再把未设置塌缩成 `false`。schema 保留 `default: false` 直到第一个入口默认值翻转：更早移除会经由 `nextBooleanSettingValue`（`packages/cli/src/config/settingsUtils.ts:693`）把两个设置对话框的第一次切换从开启翻成关闭，因此 schema 默认值的移除推迟到那次翻转，不属于三态本身。headless 的翻转移除了它，并设置 `unsetToggleValue: true`，让第一次切换仍是开启。
- ~~环境变量列表文法是否接受列表内的裸 `0`/`1` token（如 `1,acp=0`）？~~ 已定：不接受——整值 `1`/`0` 才表示「所有入口」，列表内的裸 `1`/`0` 无入口名会被丢弃；此行为已在用户可见文本中写明，并被解析模块单测钉住。
- ~~#17029 的 speculation 读取点：切片 2 在它之前还是之后落地？~~ 已解决：#17029 已合入，其读取点传 `speculation`；保留本切片的必选 surface 签名并适配了调用点。
