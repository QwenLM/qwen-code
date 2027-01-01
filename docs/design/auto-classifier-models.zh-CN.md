# Auto 模式分阶段审批模型与配置诊断

[English](auto-classifier-models.md) | [简体中文](auto-classifier-models.zh-CN.md)

## 问题与现状

目前 Auto 模式分类器的 Stage 1（快速仅输出 `shouldBlock` 的门控阶段）与 Stage 2（输出完整 `{ thinking, shouldBlock, reason }` 的复核阶段）均固定复用会话共享的 side-query 模型（`config.getFastModel() ?? config.getModel()`）。运维或用户无法将极速低成本的 Stage 1 模型与更强的 Stage 2 复核模型组合使用，也无法独立于用于标题、摘要和建议的通用 `fastModel` 将审批流量隔离到专用 provider 或本地自托管端点。

此外，Auto 模式的配置分布在 `permissions.autoMode`（`classifier`、`hints`、`environment`、`classifyAllShell`、`mcp`）、`fastModel`、主会话模型以及 `modelProviders` 之中。空白或格式非法的模型覆盖、未注册的跨 provider 选择器、低于 1000 ms 下限或过高的超时配置、Stage 1 解析到主会话模型（导致超时无主模型备用复核）以及 `classifyAllShell` / `hints` 冲突等误配，目前容易静默退化或在运行时表现为频繁手动回退。同时，用户缺乏一个结构化摘要来明确掌握各审批阶段实际会将投影后的工具调用发送到哪个模型、provider、`authType` 和 `baseUrl`。

## 目标

- 在 `permissions.autoMode.classifier` 下支持可选的分阶段模型覆盖：`stage1Model` 与 `stage2Model`。
- 两者均未配置时，100% 保持既有行为（`fastModel ?? mainModel`，且不向 `runSideQuery` 传入显式 `model` 覆盖）。
- Stage 1 按 `stage1Model ?? fastModel ?? mainModel` 解析，Stage 2 按 `stage2Model ?? fastModel ?? mainModel` 解析。
- Stage 1 超时后，仅在解析出的 Stage 1 模型路由与主会话模型路由不同时触发主模型复核。
- 确保 S1 `AutoApprovalSnapshot`（`stage.model`）与 `ClassifierResult.model` 准确反映各阶段实际解析的模型，并与 S4 `Config.getClassifierHealth()` 的自动作用域隔离保持一致。
- 提供纯 core 配置诊断函数 `diagnoseAutoModeConfig(config)`，报告各阶段生效模型与来源、脱敏后的 `provider`/`baseUrl`/`authType` 数据流向摘要，以及可操作的配置告警。

## 范围边界

包含：

- `packages/core/src/config/approval-mode.ts` 中 `AutoModeSettings['classifier']` 类型扩展。
- `packages/settings/src/config/settingsSchema.ts` 设置 Schema 定义，以及同步生成的 `packages/vscode-ide-companion/schemas/settings.schema.json`（并验证 baseline 与 schema 测试）。
- `packages/core/src/permissions/classifier.ts` 中的阶段模型解析、按阶段传入 `runSideQuery`、S1 快照与结果中的 `model` 标记，以及超时主模型回退比较。
- 新建纯 core 配置诊断模块 `packages/core/src/permissions/classifier-diagnostics.ts` 与单元测试 `packages/core/src/permissions/classifier-diagnostics.test.ts`。
- 用户文档 `docs/users/features/auto-mode.md` 以及本双语设计文档。

不包含：

- 任何 UI 改动（CLI 斜杠命令、Ink/OpenTUI 卡片、Web Shell 界面或 i18n 文案）。
- 分类器 transcript 内容构造（`classifier-transcript.ts`）、系统提示词正文或权限 fast-path/shell 规则的修改。
- 在 `diagnoseAutoModeConfig` 中发起网络探测、线上健康检查或远端凭据校验。
- 修改 S4 `Config.getClassifierHealth()` 实现（其作用域键已包含 `this.getAutoModeSettings().classifier`）。

## 方案设计

### 配置 Schema

在 `permissions.autoMode.classifier` 下新增两个可选字符串配置项：

```json
{
  "permissions": {
    "autoMode": {
      "classifier": {
        "stage1Model": "qwen-turbo",
        "stage2Model": "openai:gpt-4o-mini",
        "timeouts": {
          "stage1Ms": 10000,
          "stage2Ms": 30000
        },
        "thinking": {
          "stage2Enabled": false
        }
      }
    }
  }
}
```

两项默认值均为 `undefined`，`requiresRestart: true`（与同级分类器设置一致），支持裸模型 ID（如 `"qwen-flash"`）、`authType:modelId` 选择器（如 `"anthropic:claude-haiku-4-5"`），以及标准模型关键字 `"fast"` 与 `"inherit"`。

### 分阶段模型解析与回退契约

分类器与诊断共用 `packages/core/src/permissions/classifier.ts` 中的阶段模型选择逻辑。客户端选定生成器后报告实际路由。

| 阶段配置值                                                          | 运行时解析结果                            | 传入 `runSideQuery` 的 `options.model`                |
| ------------------------------------------------------------------- | ----------------------------------------- | ----------------------------------------------------- |
| 未配置（`undefined`）                                               | `fastModel ?? mainModel`                  | `undefined`（保持 `sideQuery` 既有默认路径）          |
| 空白字符串 / 非字符串                                               | 打印告警并回退至 `fastModel ?? mainModel` | `undefined`                                           |
| 语法非法选择器（如 `"openai:"`、控制字符、超过 256 字符、原型键名） | 打印告警并回退至 `fastModel ?? mainModel` | `undefined`                                           |
| `"inherit"`                                                         | 主会话模型                                | 主会话模型（绕过 `fastModel`）                        |
| `"fast"`                                                            | `fastModel ?? mainModel`                  | 配置了 `fastModel` 时传 `fastModel`，否则 `undefined` |
| 合法模型 ID / `authType:modelId`（可含 `\0baseUrl` 端点锚定）       | 该选择器                                  | 去除首尾空白后的完整选择器                            |

Stage 1 超时触发主会话模型复核的条件为同时满足：

1. `stage1Deadline.aborted` 为真（用户取消与非超时错误依然不触发回退）；
2. 主会话模型 `mainModel` 存在；
3. Stage 1 使用了不同于主会话的路由。若跨供应商模型或指定端点初始化失败，客户端已切换到主会话模型，超时后直接转人工审批。

### S1 快照与 S4 健康状态对齐

- `AutoApprovalReview.begin` 接收当前进入阶段的解析模型（`fast` → Stage 1 模型、`thinking` → Stage 2 模型、`main` → `mainModel`），展示前剥离内部 `\0<baseUrl>` 端点后缀以保证输出安全。
- `BaseLlmClient.generateJson` 在发送请求前报告请求模型及是否使用主会话路由。超时或响应校验失败时，`ClassifierResult.model` 和 `stage.model` 均保留最后一次报告的模型。路由解析前，两者使用已剥离端点后缀的阶段模型。
- `Config.getClassifierHealth()` 的 JSON 作用域键已包含 `this.getAutoModeSettings().classifier`；修改 `stage1Model` 或 `stage2Model` 会自动隔离并重置熔断退避状态，无需改动 `config.ts`。

### 纯 core 配置诊断（`diagnoseAutoModeConfig`）

`diagnoseAutoModeConfig(config: Config): AutoModeConfigDiagnostics` 为同步纯函数，无 I/O、无副作用、不修改 `config`，返回以下结构：

1. **`stages`**：
   - `stage1` 与 `stage2`：`ClassifierModelRouteSummary`，包含 `configuredModel`、`effectiveModel`、`modelId`、`source`（`'stage1Model' | 'stage2Model' | 'fastModel' | 'mainModel' | 'unknown'`）、`authType`、`provider`、脱敏后的 `baseUrl`、`usesMainRoute` 与 `registered`。
   - `mainFallback`：`enabled`、可选 `disabledReason`（`'same_as_stage1' | 'falls_back_to_main' | 'no_main_model'`）、`route` 与生效 `timeoutMs`（复用 Stage 2 超时）；与 Stage 1 超时分支共用实际路由判定，因此已回退到主会话模型的未注册/异构选择器也会禁用重复的主模型复核。
2. **`timeouts`**：生效的 `stage1Ms` / `stage2Ms` 及各自来源（`'configured'` 或 `'default'`）。
3. **`stage2ThinkingEnabled`**：生效布尔开关。
4. **`dataFlow`**：
   - `endpoints`：按 `(authType, baseUrl)` 聚合去重后的 `{ stages, authType, provider, baseUrl, models }` 列表（仅当 `mainFallback.enabled` 时计入主模型回退阶段）；`provider` 仅作展示标签，不参与端点身份判定。
   - `usesDistinctClassifierEndpoint`：当 Stage 1 或 Stage 2 路由到与主会话不同的 `(authType, baseUrl)` 时为 `true`。
   - `forwardsMcpArguments` 与 `classifyAllShell`：生效的数据暴露与审查范围标记。
5. **`findings`**：可操作诊断条目（`code`、`severity`、`path`、`message`、`suggestion`），覆盖：
   - `blank_model_override`（`warning`）：`stage1Model`/`stage2Model` 为空白字符串或非字符串。
   - `invalid_model_override`（`error`）：选择器格式非法（控制字符、超过 256 字符、`authType:` 后缺少模型 ID、原型键名）。
   - `incompatible_model_override`（`error`）：解析出的模型标记为 `voiceOnly`、`imageOnly`、`videoOnly` 或 `realtimeOnly`（与运行时 content generator 黑名单一致；具备文本能力的 `visionOnly` VL 模型仍允许）。
   - `unregistered_model_override`（`warning`）：显式覆盖的模型（不同于主模型或指定其他 `authType`）在非空已配置模型注册表中未找到。
   - `timeout_below_floor`（`warning`）：配置超时 `< 1000` ms 或非有限数字（运行时回退默认）。
   - `timeout_too_high`（`warning`）：`stage1Ms > 60000` ms 或 `stage2Ms > 120000` ms。
   - `stage2_timeout_shorter_than_stage1`（`warning`）：生效 `stage2Ms < stage1Ms`。
   - `stage2_thinking_enabled_tight_timeout`（`warning`）：开启 `thinking.stage2Enabled` 且生效 `stage2Ms < 15000` ms。
   - `stage1_same_as_main_no_fallback`（`warning`）：Stage 1 解析路由与主会话模型相同，超时时无备用主模型复核。
   - `classify_all_shell_allow_conflict`（存在 shell `permissions.allow` 规则时为 `warning`，仅宽泛 `hints.allow` 措辞时为 `info`）：`classifyAllShell: true` 与 shell 规则或宽泛放行只读/全部 shell 命令的 `hints.allow` 提示同时出现；宽泛提示只作建议，因为这里刻意不推断自由文本的否定极性。
   - `conflicting_hints`（`warning`）：规范化后同时出现在 `hints.allow` 与 `hints.hardDeny` / `hints.softDeny` / `hints.deny` 中的重复条目。
   - `deprecated_deny_hints`（`info`）：使用了已废弃的 `hints.deny`。
   - `hint_length_exceeded`（`warning`）：存在超过 `MAX_USER_HINT_LENGTH`（200 字符）的 hint 或 environment 条目。
   - `hint_count_exceeded`（`warning`）：`hints.allow`、`hints.hardDeny`、合并后的 `hints.softDeny + hints.deny` 或 `environment` 超过 `MAX_USER_HINTS_PER_SECTION`（50 条）。
   - `mcp_arguments_not_forwarded`（`info`）：`mcp.forwardArguments === false`。
   - `cross_provider_data_flow`（`info`）：分类器路由到与主会话不同的 `(authType, baseUrl)` 端点。

### 隐私与脱敏约束

- `baseUrl` 脱敏采用 fail-closed：可解析的 HTTP(S)/带 host URL 返回 `origin` 加白名单版本路径（`/v1`、`/api/v1`，可带 alpha/beta 后缀），其他路径则丢弃路径但保留 origin（因此 `/compatible-mode/v1` 等第一方预置仍以不同 origin 命名）；pathname 含 `@` 时 fail-closed 为 `undefined`。解析器拒绝的 URL 直接省略；opaque URL 仅保留数字 `host:port` 加白名单安全路径（其余路径段丢弃，保持 `localhost:8000/v1` 与 `localhost:9000/v1` 区分），遇 query/hash 或 `@` 则省略。model 半段在匹配严格选择器字符语法时保留（包括 `qwen2.5-coder/32b` 等带点模型 ID）；首段呈 host 形态（`localhost`、IPv4、字母 TLD 域名、全数字点分 host 或非 authType 的 `host:port`）时改走 baseUrl 脱敏，因此 `host/path` 类端点形态会 fail-closed，而 `provider/model-name` 与 `meta-llama/Llama-3` 保留；形似 URL 的 model 文本同样走该脱敏，否则 fail-closed 为空。端点身份在内部由规范化后的未脱敏 URL（保留 scheme/host/port/path，去除凭据/query/hash）跟踪，而公开 `baseUrl` 仍保持脱敏展示，因此同主机不同路径的端点保持区分；`endpointMatchesMain` 比较该身份，并将任一侧未定义身份视为未知而非相同。透明度提示的端点标签按使用该端点的所有阶段（`(stage1)`、`(stage2)` 或 `(stage1, stage2)`）标注，不使用任何路径指纹，并按 `(endpointIdentity, authType, provider)` 分组、累积共享同一三元组的所有阶段，从而避免把某 provider/authType 错归给使用其他配置的阶段，也不发布可离线还原路径的 oracle；未定义身份在摘要中也按阶段分组而非塌缩到同一条目。findings 消息插入的模型/超时标签均先脱敏，空值时回退为非空 `unknown`。
- 诊断绝不读取或输出 API Key、环境变量值、会话对话内容或原始用户 hint 正文（仅报告配置路径、计数与受控类别）。

## 设计决策与理由

- **在 `classifier.ts` 中维护唯一共享解析器**：运行时分类与 `diagnoseAutoModeConfig` 复用同一解析实现，避免行为与诊断漂移。主路由判定在分类器边界归一化端点 pin 的尾斜杠后再委托 `BaseLlmClient` 的 `isMainRouteSelector`，使分类器、超时回退与诊断在端点身份上保持一致，同时保持 `isMainRouteSelector` 的字面比较语义不变。`classifierStageFallsBackToMainModel` 进一步把未注册异构 `authType`、主端点外 pin 等实际已回退主模型的选择器纳入同一判定，Stage 1 超时分支与 `mainFallback` 诊断共用该谓词。
- **未配置显式覆盖时省略 `options.model`**：与 `runSideQuery` 既有默认路径保持 100% 兼容，不破坏既有调用契约与测试。
- **空白或语法非法覆盖采取告警并安全回退**：延续 `classifier.ts` 中 `resolveTimeoutMs` 的容错模式，避免单条拼写错误瘫痪全部 Auto 模式审批，同时由 `diagnoseAutoModeConfig` 明确暴露问题。
- **运行时不拒绝未注册的裸模型 ID**：使用自定义 OpenAI 兼容端点且未配 `modelProviders` 的用户依赖 `BaseLlmClient` 透传到当前 generator；当注册表非空时由诊断给出 `unregistered_model_override` 告警。
- **保持 `diagnoseAutoModeConfig` 纯粹且无 UI 耦合**：便于后续 CLI、Web Shell 或 daemon 统一消费诊断结果而不污染 core 权限层。

## 涉及文件

- `packages/core/src/config/approval-mode.ts` — 在 `AutoModeSettings['classifier']` 中新增可选 `stage1Model` 和 `stage2Model`。
- `packages/settings/src/config/settingsSchema.ts` — 新增 `permissions.autoMode.classifier.stage1Model` 与 `stage2Model` 的 Schema 定义。
- `packages/vscode-ide-companion/schemas/settings.schema.json` — 通过 `npm run generate:settings-schema` 重新生成。
- `packages/cli/src/config/settingsSchema.test.ts` — 验证新增分类器模型配置项的 Schema 定义。
- `packages/core/src/permissions/classifier.ts` — 分阶段模型解析、`runSideQuery` 模型覆盖传递、S1 快照与结果的 `model` 标记，以及解析路由级的主模型回退比较。
- `packages/core/src/permissions/classifier.test.ts` — `stage1Model` / `stage2Model`、S1 快照 `stage.model` 与主模型超时回退的定向单元测试。
- `packages/core/src/permissions/classifier-diagnostics.ts` — 纯函数 `diagnoseAutoModeConfig(config)` 及导出的诊断类型与阈值常量。
- `packages/core/src/permissions/classifier-diagnostics.test.ts` — 覆盖路由解析、provider/baseUrl 脱敏、各类告警以及 S4 `Config.getClassifierHealth()` 作用域隔离的单元测试。
- `docs/users/features/auto-mode.md` — 补充独立分类器模型配置、超时回退语义与数据流向说明。
- `docs/design/auto-classifier-models.md` 与 `docs/design/auto-classifier-models.zh-CN.md` — 双语设计文档。

## 约束与风险

- **未注册的跨供应商或跨端点选择器**。诊断保留针对原选择器的 `unregistered_model_override` 告警，将主会话模型报告为实际路由。若发生在 Stage 1，则禁用重复的主模型复核。
- **注册表同名条目歧义**。即使只填写模型 ID，也会先解析协议。指定端点只在该协议下按 `ModelRegistry.getModel` 的优先级匹配。同名模型要使用其他协议时，需显式填写 `authType:modelId`。
- **不做在线连通性探测**：因为 `diagnoseAutoModeConfig` 保持纯函数与离线执行，无法感知远端 API 故障、凭据过期或服务端模型下线。

## 验证计划

- 运行 `npm run generate:settings-schema` 并执行 `.github/scripts/check-settings-schema.sh` 确认 Schema 产物同步。
- 运行 `npm run build` 与 `npm run typecheck`。
- 在 `packages/core`、`packages/settings` 与 `packages/cli` 中运行定向单测，覆盖 `settingsSchema.test.ts`、`settings-baseline.test.ts`、`classifier.test.ts`、`classifier-main-model-fallback.test.ts`、`classifier-health.test.ts`、`classifier-diagnostics.test.ts`、`autoMode.test.ts` 与 `config.test.ts`。
- 对全部改动文件运行 Prettier、Oxlint 与 ESLint。
- 对完整 diff 完成两轮连续无问题的自审。

## 验收标准

- `permissions.autoMode.classifier.stage1Model` 与 `stage2Model` 在 `AutoModeSettings`、`settingsSchema.ts` 与 `settings.schema.json` 中就位且默认值为 `undefined`。
- 未配置两项时，`classifyAction` 100% 保持既有行为（`options.model === undefined`，沿用 `fastModel ?? mainModel`）。
- Stage 1 使用 `stage1Model ?? fastModel ?? mainModel`，Stage 2 使用 `stage2Model ?? fastModel ?? mainModel`。
- Stage 1 超时仅在解析出的 Stage 1 路由与主会话模型路由不同时触发主模型复核。
- S1 `AutoApprovalSnapshot.stages[].model` 与 `ClassifierResult.model` 准确反映各阶段实际解析的模型；变更 `stage1Model` 或 `stage2Model` 时 `Config.getClassifierHealth()` 自动作用域隔离。
- `diagnoseAutoModeConfig(config)` 准确报告各阶段模型/来源、脱敏后的 provider/baseUrl/authType 数据流向及全部覆盖场景的可操作告警，且不泄漏密钥、不修改配置。
- 构建、类型检查、Schema 一致性检查、Lint/格式化与全部定向单测通过。

## 未决问题

本切片无未决问题。将 `diagnoseAutoModeConfig` 接入 CLI 命令、`/approval-mode` 或 Web Shell 设置界面归属后续 UI 切片。
