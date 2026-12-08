# Managed Agent Skill `allowedTools` 支持设计

[English](2026-12-04-managed-skill-allowed-tools.md) | [简体中文](2026-12-04-managed-skill-allowed-tools.zh-CN.md)

状态：PR 2 / Issue #19157 已实现（已完成 Core、Hosted Harness、WebShell 生成类型与定向 Java 测试本地验证；完整 CI 门禁待运行）。

## 问题与基线行为

本地 Qwen Code Skill 可在 `SKILL.md` frontmatter 中声明可选的 `allowedTools` 规则（例如 `Bash(git status)`）。本地调用该 Skill 时，`applySkillAllowedTools` 会注册会话级允许规则，使后续对会话内已有工具的匹配调用无需重复确认；其中项目级 Skill 受显式文件夹信任（folder trust）门控。

在当前的 Managed Agent 中：

1. `parseManagedSkillContent` 会直接拒绝 `allowedTools` 和 `allowed-tools`（报错 `Managed Skill field <key> is unsupported.`），导致扩展/Skill 导入、Runtime Skill 快照以及 `defaultSkillPins` Agent 初始化在首轮消息前失败。
2. `ManagedPackageSkill`、`managedSkillCatalogEntry` 和 `HostedSkillCatalog` 均不保留权限声明，Hosted Skill 调用目前只返回指令文本。
3. Hosted 路径没有文件夹信任信号，`ma_extension_package` 未保存发布者 actor 身份，也缺少控制面权限策略 SPI 与持久化的 Skill 激活记录。

## 目标与范围边界

### 本期范围（PR 2 / Issue #19157）

- 支持已发布 Managed 扩展 / Skill 包中的 `allowedTools`（YAML 字符串数组），覆盖独立 Skill 上传、多 Skill 扩展归档、外部 `source-imports` / `defaultSkillPins` 以及 Runtime Skill 快照。
- 对齐本地 Qwen Code daemon 的 `allowed-tools` 行为：忽略 `allowed-tools`，不报错、也不授予任何权限（参见 `docs/users/features/skills.md`）。
- 搭建可被后续 Issue #19164（MCP `trust`）和 #19165（扩展子 Agent `approvalMode`）复用的扩展权限底座：
  - 在 `V1__managed_schema.sql` 中原地为 `ma_extension_package` 新增不可变的 `publisher_actor_id` 与可扩展的 `permission_declarations_json` 字段。
  - 在 `managed-agent-server` 的 `contracts` 模块引入可插拔的 `ManagedExtensionPermissionPolicy` SPI，并提供基于 `ManagedAgentProperties.Extensions` 的默认 fail-closed `@ConditionalOnMissingBean` 实现。
- 启用预留的 `skill_activation` 持久化域（加入 `MANAGED_SESSION_ENABLED_DOMAINS` 和 `MANAGED_SESSION_ENVELOPE_DOMAINS`），将已激活的 Skill 授权绑定到当前会话及确切的已发布 Skill 版本（`extensionId`、`packageRevision`、`packageDigest`）。
- 在冷重连、扩展配置变更及新 Turn 准入时按当前策略重新校验已激活授权：仅保留策略仍允许的授权，自动撤销不再被允许的授权。
- 在包预览/检视、Skill 工具调用结果（含 Skill 名称）以及 `GET /v1/agents/sessions/{sessionId}/resources`（及对应 WebShell 查询接口）中透出各 Skill 挂载的 `refusedGrants`（`{ rule, reason }`）诊断信息。
- 新增并协商 `skill-allowed-tools/1` Hosted Harness 能力标记。

### 不在本期范围

- 静态 `AgentDefinition.skills` 和无已发布版本的 Session 创建内联 `skills`（继续保持纯指令模式）。
- 公开策略 CRUD REST 端点（`GET/PUT .../skill-policy`）、`ma_workspace` 策略 JSON 字段以及 WebShell 策略编辑 UI（后续可无痛叠加在 `ManagedExtensionPermissionPolicy` 之上，不改运行时协议）。
- Skill 的 `hooks`、`paths`、`arguments`、`args-file`、非 `inherit` 的 `model` 覆盖，以及 `skill` 工具自身的交互式审批等待（继续保留 `HOSTED_SKILL_APPROVAL_REFUSAL`）。
- MCP `description`/`discoveryTimeoutMs`/`trust`（#19164）及扩展子 Agent `approvalMode`（#19165）的运行时实现（在后续独立 PR 中复用本底座）。

## 规则语法与双端校验分工

两侧在各自信任边界上使用统一的上限与规则契约进行校验：

- **Skill 包编译与导入侧（`packages/core` / Hosted 包准备 / Runtime Skill 源）**：
  - `parseManagedSkillContent` 通过 `parseManagedSkillAllowedTools` 解析 `allowedTools`（字符串数组），并忽略 `allowed-tools`。
  - 编译期强制校验结构与基本语法底线：
    - 必须为已去首尾空白、非空、无控制字符、去重的字符串数组（空数组 `[]` 规范化为省略）。
    - 单个 Skill 最多 32 条规则，单条最多 512 UTF-8 字节，单个 Skill 的规则紧凑 JSON 总长不超过 8192 UTF-8 字节。
    - 每条规则须通过 Core `parseRule(rule)` 合法性校验（`!parsed.invalid`，拦截括号不匹配等语法错误）。
  - 语法合法但超出 Hosted `permission-rules/1` 可移植子集的本地规则（例如文件路径限定 `Edit(src/**)` 或自定义工具谓词）**允许导入**，避免阻塞 Agent 初始化，并在策略裁决时显式以 `rule_unsupported` 拒绝。
- **策略裁决与运行时执行侧（`packages/managed-agent-server` + Hosted Harness）**：
  - 仅符合 `HostedPermissionRules.validRule` / `managed-permission-rules.ts`（`permission-rules/1`：工具名/别名、`mcp__*`、Shell/Monitor 命令通配、`WebFetch(domain:...)`）的规则有资格获得免确认授权。
  - 非可移植规则永远不会生效，并始终以 `reason = "rule_unsupported"` 记入 `refusedGrants`。
  - 部署策略配置中的规则（`skill-grant-allowed-rules` / `skill-grant-denied-rules`）在启动时严格按 `HostedPermissionRules`（允许列表额外支持 `"*"`）校验。

## 安全模型：发布者授权与 `ManagedExtensionPermissionPolicy`

Hosted 路径没有文件夹信任信号，因此所有 Hosted Skill 授权一律**默认拒绝（fail-closed）**，由控制面策略门控，绝不因 `SkillLevel` 非 `project` 而无门槛生效。

### 发布者溯源（`ma_extension_package`）

在 `V1__managed_schema.sql` 中原地新增两列可空字段：

- `publisher_actor_id VARCHAR(36) NULL`：记录发布该扩展包版本的原始 actor 身份（覆盖 `publish`、`importPackage`、`importSource`、Runtime Skill 快照导入）；历史空值行按 fail-closed 视为未授权。
- `permission_declarations_json LONGTEXT NULL`：版本化 JSON（`{"schemaVersion":1,"skills":{"<qualifiedSkillName>":["Bash(git status)"]}}`），在包准备/发布阶段记录，并可平滑扩展后续 MCP / 子 Agent 权限声明。

### SPI 与默认配置实现

在 `packages/managed-agent-server/contracts` 定义 `ManagedExtensionPermissionPolicy`：

- `boolean isSkillAllowedToolsEnabled()` — 能力门禁与策略裁决共用的总开关（默认 `false`）。
- `String version(String tenantId, String workspaceId)` — 策略状态指纹，当该 Workspace 策略变化时随之变化。
- `SkillGrantDecision evaluateSkillAllowedTools(Context context, Pin pin, Publisher publisher, String skillName, List<String> requestedRules)` — 返回 `policyVersion`、`permittedRules` 与 `refusedGrants`（`{ rule, reason }`）。

封闭拒绝原因词表：

| 原因码                   | 含义                                                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `policy_disabled`        | 部署总开关 `skill-allowed-tools-enabled` 未开启，或 Workspace 策略禁用了 Skill 授权。                                          |
| `publisher_unauthorized` | 发布者 actor 或外部 `ManagedExtensionSource` 提供方未被策略授权，或发布者当前已失去该 Workspace 的 `OPERATOR` / `OWNER` 权限。 |
| `rule_unsupported`       | 规则在本地语法合法，但超出 Hosted `permission-rules/1` 可移植范围（如文件路径限定）。                                          |
| `dangerous_rule_refused` | 规则在通配符 `*` 下被拒绝（所有 Shell/Monitor 规则及 `Agent`、`Skill`、`Exec` 均须通过显式白名单授权）。                       |
| `rule_not_permitted`     | 可移植规则命中策略拒绝名单或不在策略允许名单内。                                                                               |

默认 `@ConditionalOnMissingBean` 实现读取 `ManagedAgentProperties.Extensions`（完全沿用 `allowed-actors` 的“空=全拒、`*`=全放、具体项=白名单”语义）：

- `qwen.managed-agent.extensions.skill-allowed-tools-enabled`（默认 `false`）
- `qwen.managed-agent.extensions.skill-grant-allowed-actors`（默认空；具体 actor ID 或 `*`；始终复核发布者当前在目标 Workspace 具备 `WorkspaceAccess >= OPERATOR`）
- `qwen.managed-agent.extensions.skill-grant-allowed-sources`（默认空；具体 `ManagedExtensionSource.id()` 或 `*`，用于校验带 `source_json` 的外部源包）
- `qwen.managed-agent.extensions.skill-grant-allowed-rules`（默认空；具体 `permission-rules/1` 规则，或 `*` 允许非 Shell、非高危规则；Shell、Monitor、`Agent`、`Skill`、`Exec` 规则始终需显式列出）
- `qwen.managed-agent.extensions.skill-grant-denied-rules`（默认空；具体 `permission-rules/1` 规则，优先级高于 `allowed-rules`）

上层宿主产品可通过注入自定义 `ManagedExtensionPermissionPolicy` Spring Bean 接入自身的工作空间策略存储，无需修改核心执行与 Harness 协议。

## 运行时挂载点、优先级与激活生命周期

### 授权挂载位置

Skill 授权**绝不**修改 `ma_session.permission_rules_json` 或 `approvalRevision`。Hosted Harness 维护独立的会话级 **active Skill grants** 视图，实时取交集得到：

`已提交的 skill_activation 记录 ∩ 当前生效 extensionBundle 中的包 pin ∩ 控制面最新 skillGrantAuthorization`

### 优先级（由高到低）

1. **工具可用性与执行边界**：`toolProfile` 声明的工具集、扩展子 Agent 的 `allowedToolNames`、`disallowedTools`、以及 Plan Mode 只读限制。Skill 授权是纯增量免确认，绝不解锁不可用或被禁用的工具。
2. **`PreToolUse` Hook `deny` / `block` / `stop`**（若有 `updatedInput` 改写，权限校验作用于改写后的最终输入）。
3. **Session `permissionRules.deny`**（及策略 `deny`）——即使在 `yolo` 模式下仍压制 Skill 授权。
4. **强制人工确认（`humanOnly`）**：`ask_user_question`、Plan Mode 下的 `exit_plan_mode`、`PreToolUse` Hook `ask`、Session `permissionRules.ask`——绝不可被 Skill 授权豁免。
5. **Session `permissionRules.allow`**。
6. **已激活且经策略授权的 Skill `allowedTools`**：通过 `evaluateHostedPermissionRules`（启用 `getShellExecutionSandbox: () => true` 的 `PermissionManager`，保留复合 Shell 命令逐段保守校验）求值。在 `auto` 模式下，命中 Core `isDangerousAllowRule`（如裸 `Bash`、`Bash(python *)`、`Agent`、`Skill`）的规则会被过滤，不得绕过 `auto` 分类器。
7. **审批模式默认值**（`PREAPPROVED_TOOLS`、`auto-edit`、`yolo`）与 **`auto` 分类器**。
8. **持久化人工审批 `Action`**。

### 顺序生效与纯 Skill batch 保证

Hosted Skill 已强制运行在独立纯 Skill batch 中（混批由 `HOSTED_SKILL_BATCH_REFUSAL` 拒绝）：

- 调用 Skill 前授权未生效，`git status` 走正常审批。
- 模型调用 `skill({ skill })` 或用户触发 `/<skill>` 时，先通过参数校验与 `PreToolUse` Hook（`ask` 仍返回 `HOSTED_SKILL_APPROVAL_REFUSAL`）。
- 在提交 Skill `tool_result` 之前，Harness 幂等提交 `skill_activation` 域记录，落盘版本 pin、`promptId`、`callId`、`policyVersion`（仅作审计/诊断元数据，运行时放行每次都会与 `/skill-grants:query` 返回的实时 `permittedRules` 取交集）、`requestedRules`、`grantedRules` 与 `refusedGrants`。
- 后续工具批次可见已提交的授权：匹配调用（如 `git status`）免确认执行，未匹配调用（如 `git push`）及未全匹配的复合命令（如 `git status && rm -rf /`）走原有审批。

## 持久化、版本绑定与重连重新校验

### `skill_activation` 持久化域

将 `skill_activation` 加入 `MANAGED_SESSION_ENABLED_DOMAINS` 和 `MANAGED_SESSION_ENVELOPE_DOMAINS`，使用 `commitDomainRecord` 写入 `managed-skill_activation`（`formatVersion: 1`）：

```json
{
  "kind": "hosted-skill-activations",
  "formatVersion": 1,
  "activations": [
    {
      "skillName": "review-status:review-status",
      "extensionId": "ext_...",
      "packageRevision": 1,
      "packageDigest": "<64-hex>",
      "promptId": "<uuid>",
      "callId": "<call-id>",
      "policyVersion": "...",
      "requestedRules": ["Bash(git status)"],
      "grantedRules": ["Bash(git status)"],
      "refusedGrants": []
    }
  ]
}
```

`JdbcManagedExtensionRecordStore` 将最新的 `skill_activation` 头投影到 `ma_session_record`（`domain = 'skill_activation', record_id = 'latest'`）并维护 `ma_resource_ref` 引用，确保日志压缩不会回收活跃授权状态。

### Writer 鉴权的策略查询接口（`/skill-grants:query`）

在 `/approval:query` 同级新增内部查询端点：

- `POST /internal/managed-session-store/v1/sessions/{sessionId}/skill-grants:query`
- 使用 `AuthorizeLifecycleRequest` 校验 writer 租约与代次。
- 对请求的包 pin 去重（未传时回退读取 Session 当前生效的 `config_install` bundle 中的包 pin），在当前 Session 的 `(tenant, workspace)` 范围内从 `ma_extension_package` 查询每个 pin 的 `publisher_actor_id`、`source_json` 与 `permission_declarations_json`（预编译直传包无声明列时回退读取活跃 bundle 中已校验的 `contributionsRef`），经 `ManagedExtensionPermissionPolicy` 裁决后返回：
  `{ policyVersion, skills: [{ skillName, extensionId, packageRevision, packageDigest, permittedRules, refusedGrants }] }`。

### 重连、版本变更与隔离保证

- **冷重连 / 挂起恢复 / 新 Turn**：Harness 恢复 `authority.domainRecord('skill_activation')` 并刷新 `/skill-grants:query`，将活跃授权同时与当前 `extensionBundle` pin 和最新 `permittedRules` 取交集；不再允许的规则立即撤销。
- **扩展升级或卸载**：`config_install` 切换到新 `packageRevision` / `packageDigest` 或移除扩展后，旧版本激活记录因 pin 不匹配自动失效；新版本需重新调用 Skill 才生效。
- **崩溃恢复**：`hosted-runtime-recovery.ts` 确定性读取 `promptId:callId` 已提交的 `skill_activation` 记录，恢复过程不凭空授予未记录权限。
- **会话隔离**：不同 Session 拥有独立日志与 `skill_activation` 头；委派子 Session 不继承父 Session 的 Skill 授权。

## 策略拒绝的用户可见性

所有被拒绝授权统一以 `{ rule, reason }` 挂载于对应 Skill 条目下（连同 Skill 的 `name` / `extensionId` / `packageRevision` 上下文），并通过现有通道呈现给用户：

1. **导入预览与包检视**：`POST .../extensions/imports/preview` 与 `GET .../extensions/{id}/packages/{rev}/inspection` 返回各 Skill 的 `allowedTools` 与按当前策略评估出的 `refusedGrants`。
2. **Skill 调用结果**：存在被拒绝规则时，`skill` 的 `tool_result` 附带清晰的拒绝说明，标明具体 Skill 名、被拒规则与原因码。
3. **会话资源只读视图**：`GET /v1/agents/sessions/{sessionId}/resources`（及 `POST /api/agent/web-shell/v1/session-resources/query`）结合已提交的 `skill_activation` 头与实时 `ManagedExtensionPermissionPolicy` 评估结果，展示每个 Skill 的 `allowedTools`、当前生效的 `activeGrants` 与 `refusedGrants`（即便会话处于挂起状态也保持准确）。

## 能力协商与兼容性

- 在 `hosted-harness-contract.ts` 与 `HarnessFeature.SKILL_ALLOWED_TOOLS`（依赖 `SESSION_EXTENSIONS`）中新增 `skill-allowed-tools/1`。
- 未声明 `skill-allowed-tools/1` 的旧 Harness 在包准备阶段仍拒绝 `allowedTools`，且在开启 `skill-allowed-tools-enabled` 时若在创建 Session 或应用扩展阶段选择含 `allowedTools` 的已发布包将 fail-closed 拒绝（`409 unsupported_feature`）。
- 按仓库首版 schema 策略原地更新 `V1__managed_schema.sql`（不新增 V2 迁移脚本）。

## 验证计划与验收标准

1. **基线确认**：验证本地 `qwen` CLI 支持 `allowedTools: ["Bash(git status)"]` 且忽略 `allowed-tools`，以及改造前 Hosted 包准备拒绝 `allowedTools`。
2. **Core 与 CLI 单元测试**：
   - `parseManagedSkillContent`、`compileManagedExtensionPackage`、`prepareManagedPackageImport`、`ManagedRuntimeSkillSources`：合法 `allowedTools`、忽略 `allowed-tools`、非法语法拒绝、非可移植本地规则允许导入并交由策略拒绝。
   - `HostedSkillCatalog`、`HostedWorkspaceToolTurn`、`HostedRuntimeRecovery`、`hosted-harness-session`：调用前走正常审批、调用后 `Bash(git status)` 免确认、规则外命令与复合命令仍需审批，以及与 `disallowedTools`、`permissionRules.deny`、`permissionRules.ask`、`PreToolUse` deny/ask、`ask_user_question`、Plan Mode、`auto` 模式高危规则的优先级。
   - 策略收紧后重连/冷启动仅保留仍被允许的授权并丢弃已撤销规则；扩展版本变更后旧授权失效；不同 Session 权限隔离。
3. **Java 单元/H2 与契约测试**（严格遵守模块 10 分钟本地预算）：
   - `ManagedExtensionPermissionPolicy` 默认实现及自定义 Bean 测试。
   - `JdbcExtensionPackageRepository` / `ManagedExtensionPackageService` 发布者落库及 preview/inspection `refusedGrants`。
   - `ManagedSessionStoreController` `/skill-grants:query` 鉴权与裁决、`JdbcManagedExtensionRecordStore` `skill_activation` 投影、以及 `ManagedSessionResourcesService` 活跃/拒绝授权投影。
   - `ManagedSchemaTest`、`ManagedAgentApiContractTest`、`SurfaceRegistryGateTest` 及 `checkstyle:check`。
4. **验收标准**：
   - 经授权发布的 `review-status`（含 `allowedTools: ["Bash(git status)"]`）可正常导入并调用，调用后 `git status` 免确认执行，调用前及规则外操作走正常审批。
   - 未经策略授权的发布者或不允许的规则无法授予免确认，用户可在预览/检视、工具结果和会话资源中识别具体 Skill 与被拒规则。
   - 重连同一会话和同一版本时仅保留策略仍允许的授权；独立会话与变更后的版本不继承旧授权。
   - 工具可用范围、`disallowedTools`、显式确认要求与拒绝规则始终优先于 Skill 授权。

## 开放问题

PR 2 无阻塞开放问题。后续 PR 将复用 `ManagedExtensionPermissionPolicy` 与 `permission_declarations_json` 扩展 MCP `trust`（#19164）和扩展子 Agent `approvalMode`（#19165）；若后续需要自助配置工作空间策略，再独立叠加 SQL 存储与策略管理 API/UI。
