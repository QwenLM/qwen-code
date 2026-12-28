# Managed Agent：支持按 Session 禁用 `ask_user_question`

[English](2026-12-28-managed-session-disable-ask-user-question.md) | [简体中文](2026-12-28-managed-session-disable-ask-user-question.zh-CN.md)

状态：已实现（日期：2026-12-28）。关联 Issue：[#22784](https://github.com/QwenLM/qwen-code/issues/22784)。

## 问题与当前状态

Managed Agent 在符合条件的根 Session（以及本地 Workspace 下深度为 1 的内置公开
子 Session）中暴露 `ask_user_question`，使模型可以创建待回答的 `question` Action
并暂停当前 Turn 等待人工回答。当宿主在同一 Workspace 中并行运行无人值守报表和交互式
分析时，目前无法按单个 Session 关闭 `ask_user_question`：

- `CreateSessionRequest` 与 `WebShellCreateRequest` 缺少按 Session 级控制问答工具的字段。
- 仅在前端隐藏问答卡片会导致 Turn 一直卡在待回答 Action 上。
- 更改审批模式或 Workspace 配置会影响同 Workspace 的其他 Session，或误伤命令、文件修改
  及退出 Plan 模式所需的审批流程。

Hosted Harness 已通过 `questionsAdmitted()` 控制 `ask_user_question` 的工具声明和
调用校验，并在 `managed-definition` 中持久化不可变的 Session 属性。

## 目标与范围

### 范围内

- 在创建 Session 时接受可选布尔参数：
  - 公开 API（`POST /v1/agents/sessions`）：`ask_user_question_enabled`
  - Web Shell API（`POST /api/agent/web-shell/v1/sessions/create`）与 Web Shell
    provider 客户端方法：`askUserQuestionEnabled`
- 省略该字段时完全保持当前行为以及现有创建幂等摘要不变。
- 设为 `false` 时，从首个 Turn（包含创建时一同提交的输入）起禁用 `ask_user_question`，
  并在空闲挂起、冷加载、接管与 Harness 重连后继续保持，同时由该 Session 派生的子
  Session 继承该设置。
- 若模型在未声明该工具时仍尝试发起 `ask_user_question` 调用，返回清晰的 `tool_result`
  拒绝信息，不创建待回答 Action、不编造回答、不触发工具 Hook、也不让 Turn 进入等待状态。
- 保持其他工具审批（命令、文件修改、`exit_plan_mode`）不变，且显式传入 `true` 不能在
  不符合条件的 profile 上启用 `ask_user_question`。

### 范围外

- 在 Session 创建后中途动态修改 `ask_user_question` 开关。
- 抑制普通助手文本输出中的提问内容。
- 新增交互式 Web Shell 创建界面控件（仅覆盖 API 与编程客户端接口）。

## 分层设计

| 层次                | 变更                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenAPI 与契约      | 为 `CreateSessionRequest` 增加可选布尔字段 `ask_user_question_enabled`，为 `WebShellCreateRequest` 增加可选布尔字段 `askUserQuestionEnabled`。仅当调用方显式传入时计入创建幂等摘要。                                                                                                                                                                                  |
| SQL 持久化（`V14`） | 通过未标记 `compat_` 的迁移 `V14__session_ask_user_question_enabled.sql` 为 `ma_session` 增加 `is_ask_user_question_enabled TINYINT UNSIGNED NOT NULL DEFAULT 1` 及 `CHECK (is_ask_user_question_enabled >= 0 AND is_ask_user_question_enabled <= 1)`。在 `ChildSessionAdmissions` 中复制该列，使子 Session 继承父 Session 的禁用设置。                               |
| 能力协商            | 在 Hosted Harness 能力列表（`hosted-harness-contract.ts`）中声明 `ask-user-question-control/1`。当 `askUserQuestionEnabled == false` 且 Harness 未声明该能力时，创建返回 `409 unsupported_feature`；在 `QwenHostedHarnessConnector.serves(...)`、`requireAttachable(...)` 以及 `HostedHarnessClient.requireSessionConfigurationCapabilities(...)` 中执行相同门禁。    |
| Harness 线协议      | 仅在禁用时在 `CreateHarnessSession` 与 `LoadHarnessSession` 中传递 `askUserQuestionEnabled: false`（启用时省略以保持完全向后兼容）。在 `managed-definition` 中持久化 `askUserQuestionEnabled: false`，对冲突的创建/加载参数返回 `409 hosted_tool_profile_conflict`，并在冷加载及空闲挂起重连时从 `managed-definition` 恢复该设置。                                    |
| Hosted Turn 执行    | 在实时 Turn 与接管恢复两条路径中都将 `askUserQuestionEnabled` 传入 `HostedWorkspaceToolTurn`。将其接入 `questionsAdmitted()` 与 `questionWaitDefinitionAdmitted()`。更新 Plan 模式提示，在禁用时不提示允许调用 `ask_user_question`。当禁用时允许未声明的 `ask_user_question` 调用进入校验分支，通过 `refuseBatch` 返回清晰的拒绝 `tool_result`，而不是中止整个 Turn。 |
| Web Shell           | 从 OpenAPI 重新生成 `managed-agent-api.ts`，并在 `ManagedAgentProvider` 和 `createJavaManagedAgentProvider` 中透传可选的 `askUserQuestionEnabled`。                                                                                                                                                                                                                   |

## 设计决策与理由

1. **未标记 `compat_` 的迁移 `V14__session_ask_user_question_enabled.sql`。** 根据兼容
   迁移规则，只有当旧版本可以安全忽略新版本写入的数据时才能使用 `compat_` 前缀。若旧版
   Java 服务加载一个已入库且 `is_ask_user_question_enabled = 0` 的新 Session 并在
   Harness 上首次创建时省略 `askUserQuestionEnabled: false`，`managed-definition` 将
   永久丢失该禁用标记。因此 `V14` 不能标记为 `compat_`。
2. **值为 `true` 时线协议省略。** 仅在禁用时发送 `askUserQuestionEnabled: false`，可确保
   默认 Session 的 `CreateHarnessSession`、`LoadHarnessSession` 与 `managed-definition`
   字节级不变，同时天然保证传入 `true` 不会覆盖不符合条件的 profile 限制。
3. **返回清晰的工具拒绝而非中止 Turn。** 默认情况下 `HostedWorkspaceToolTurn` 会对未声明
   的工具调用抛出异常并失败中止 Turn。由于模型在工具列表省略 `ask_user_question` 后仍可能
   幻觉调用它，因此 `prepareRequests` 在 `!this.askUserQuestionEnabled` 时放行
   `ask_user_question` 进入参数校验分支，由 `refuseBatch` 提交 `denied` 错误 `tool_result`
   （`ask_user_question is disabled for this Session. Continue without asking structured user questions.`），不获取 Runtime、不执行 Hook、不创建 Action。受限沙箱（`CONFINED_SHELL`）
   和扩展 `allowedToolNames` 限制仍位于此之前并保持 fail-closed。
4. **子 Session 继承。** `ChildSessionAdmissions` 从父 Session 的 `ma_session` 行复制
   `is_ask_user_question_enabled`，确保禁用问答的无人值守 Session 不会派生出一个仍会
   暂停等待人工回答的深度 1 公开子 Session。

## 约束与风险

- 由于 `V14__session_ask_user_question_enabled.sql` 刻意不带 `compat_` 前缀，该迁移
  一旦执行，本改动之前发布的服务端版本在启动时会拒绝加载该 V14 catalog；跨本版本
  回滚需要恢复升级前的 catalog 备份，并应在发布说明中注明。
- 不支持 `ask-user-question-control/1` 的旧版 Harness 不能承接禁用问答的 Session；
  Harness 池调度和 SDK 能力校验会在附着前 fail-closed 拒绝。
- `packages/managed-agent-server` 中校验最新 schema 版本的测试需要从 `13` 同步更新为
  `14`。
- `AgentSessionAdmissions` 与 `ManagedAgentStore` 受 `class-size-ratchet.properties`
  行数上限约束，修改时不得突破其上限。

## 验证计划

- **Serve 单元与集成测试**：
  - 同一 Workspace 中创建两个其他配置相同的符合条件 Session（A 禁用，B 省略）：验证首个
    模型请求的工具声明仅在 B 中包含 `ask_user_question`。
  - 使用脚本化模型响应在 A 中强行发起合法的 `ask_user_question` 调用：验证返回清晰工具拒绝
    `tool_result`，无待回答 Action、无编造回答、无 Hook 执行、Turn 正常完成；验证 B 正常
    走完问答流程。
  - 空闲挂起与 Harness 冷/热重连后重复验证：确认 A 保持禁用、冲突的加载标记被拒绝、且不
    影响 B 或 Workspace 默认行为。
  - 审批与 Plan 模式：验证禁用 `ask_user_question` 后，需要审批的工具与 `exit_plan_mode`
    仍要求用户确认，且 Plan 模式提示文案不再提及 `ask_user_question`。
  - 不符合条件的 profile（如 `foregroundOnly`、external profiles、无 MCP 的 Hook
    catalog）：验证 `askUserQuestionEnabled: true` 无法启用问答工具。
- **Java SDK 测试**：序列化、`LoadHarnessSession` 副本方法保留以及
  `ask-user-question-control/1` 能力门禁。
- **Managed Agent Server 测试**：公开与 Web Shell 创建接口、省略与显式传值的幂等摘要、
  能力门禁、子 Session 继承、`QwenHostedHarnessConnector` 创建/加载与 `serves(...)`、
  OpenAPI 契约（`ManagedAgentApiContractTest`）、`SurfaceRegistryGateTest`、
  `ModuleArchitectureTest`、`ClassSizeRatchetTest`、schema V14 迁移测试以及 Checkstyle。
- **Web Shell 测试**：生成的 API 类型与 `java-managed-agent-provider` 透传/省略测试。

## 验收标准

1. 在同一 Workspace 中创建两个其他配置相同的符合条件 Session（A 禁用、B 省略），检查首
   个模型请求，仅 B 声明 `ask_user_question`。
2. 使用脚本化模型响应在 A 中尝试发起合法问答调用，返回清晰的工具拒绝，不创建待回答问题、
   不编造回答、不让 Turn 保持等待；在 B 中验证正常问答流程。
3. 在空闲挂起和 Harness 重新附着后重复上述流程，禁用设置继续绑定于 A，不影响 B，也不改变
   Workspace 默认值。
4. 验证需要审批的工具仍会请求审批，支持 Plan 模式的地方 `exit_plan_mode` 仍需用户确认；
   且该选项无法在不符合条件的 profile 上启用问答工具。
