# 新会话默认模型与思考强度策略

[English](session-model-policy.md) | [简体中文](session-model-policy.zh-CN.md)

## 问题与范围

未显式配置时，Web Shell 新建主会话只能走代理单一共享默认模型与每模型共享思考偏好；本地同工作区委派子会话则会沿用调用方模型渠道和思考强度，当子会话策略固定到不支持父会话档位的模型时甚至可能因 `-32602 startup_config_rejected` 建会话失败。同时多工作区用户需要用户级全局默认、主会话粘性/继承策略以及欢迎页所见即所得预览。本次改动不改变会话内普通切换、已有会话、定时任务、独立对话或不支持这些设置的 Managed 后端。

## 设计

### 策略键与双作用域继承

- 设置 schema 和 daemon 工作区设置路由在 Web Shell 桌面、手机的模型设置卡片暴露四个策略键，支持 `User` 与 `Workspace` 两级作用域（`workspace` 覆写 `user`；未信任工作区在主会话与委派子会话上都忽略工作区层策略，仅沿用用户层默认）：
  - `serve.newSessionModel`：`default`（代理默认）、`last-used`（上次使用）、`inherit`（沿用当前会话）或固定的不透明渠道摘要。
  - `serve.subSessionModel`：`default`（保留现有行为，含本地同工作区调用方继承）、`inherit` 或固定的不透明渠道摘要。
  - `serve.newSessionEffort`：`default`（模型默认 / `model.preferences`）、`last-used`、`inherit`、语义档位（`lowest`、`balanced`、`highest`）或显式档位（`none`、`low`、`medium`、`high`、`xhigh`、`max`）。
  - `serve.subSessionEffort`：`default`（保留现有本地调用方强度继承并按目标模型能力安全收敛）、`model-default`（显式沿用目标模型默认而不继承父会话强度）、`inherit`、语义档位（`lowest`、`balanced`、`highest`）或显式档位（`none`、`low`、`medium`、`high`、`xhigh`、`max`）。
- 资格路由 `/workspaces/:workspace/settings` 继续仅允许写入 `workspace` 作用域，主路由 `/workspace/settings` 同时支持写入 `user` 与 `workspace`。旧版仅声明 `writableScopes: ['workspace']` 的 daemon 在 User 标签页中自动隐藏这四行以保持兼容。

### 渠道标识、思考强度收敛与安全边界

- 固定渠道继续绑定不透明 SHA-256 渠道标识，不保存原始端点 URL 或凭据。失效设置保持可见且可重置，绝不静默替换供应商；快照不可读时保留现有行为，不阻塞会话创建。
- 思考强度策略统一通过共享解析器（`resolveEffortForModel` / `clampEffortForModel`）按目标模型推理能力解析：
  - `lowest`：可关闭思考时为 `none`，否则为支持的最低档（`efforts[0]`）。
  - `balanced`：支持 `medium` 时取 `medium`，否则取 `efforts[Math.floor((efforts.length - 1) / 2)]`；仅开关模型取 `default`。
  - `highest`：支持的最高档；仅开关模型取 `default`。
  - 显式 `none`：可关闭时为 `none`，强制思考的分档模型降为最低支持档（`efforts[0]`）。
  - 显式档位（`low`..`max`）：通过 `clampReasoningEffort` 收敛至目标模型支持档位（仅开关模型取 `default`，不支持推理的模型省略）。
- 子会话启动（涵盖 `create_sub_session` 与 Web Shell 人员发送）统一按目标模型能力收敛继承或配置的思考强度，避免跨模型策略因档位不兼容导致拒建。`create_sub_session` 的显式 `reasoningEffort` 参数覆盖 `serve.subSessionEffort`，并且不收敛：目标模型不支持该档位时拒绝启动。
- 策略生效全程走严格、`persistDefault: false` 的 ACP `startupConfig`，绝不回写共享默认模型（`model.name`）或每模型偏好（`model.preferences`）。

### 欢迎页所见即所得预览、客户端粘性/继承与来源提示

- `GET /workspace/providers` 与 `GET /workspaces/:workspace/providers` 返回可选预览字段 `newSessionPolicy`（`ServeWorkspaceNewSessionPolicyPreview` / `DaemonWorkspaceNewSessionPolicyPreview`，模型与强度均为 `default` 时省略），复用同一套服务端强度解析器确保预览与启动执行零漂移。既有 `current` 与 `providers[].models[].isCurrent` 语义保持不变，确保设置页仍展示代理默认模型。
- 欢迎页草稿态（尚无会话时）：
  - 固定模型策略下直接预览生效模型及其解析出的 `reasoningEffort`；用户仅在欢迎页调整思考强度时保留策略模型，不再错误回退到代理默认模型。
  - 用户在欢迎页显式选择的模型始终优先（包括显式切回代理默认模型时，通过无持久化 `startupConfig` 提交，避免被后端策略覆写）。
  - `last-used` 在确认切模、确认调强度及欢迎页显式建会话成功时，按 `(daemonBaseUrl, workspaceCwd)` 隔离在 `localStorage` 中保存不透明 SHA-256 路由摘要、公开模型 ID 与强度（绝不落盘原始 URL、凭证或工作区路径）；`inherit` 在从活跃会话点击新建会话时捕获当前会话的模型路由与思考强度。客户端解析出的 `last-used` / `inherit` 选择在支持 `session_startup_config` 的后端上统一走无持久化 `startupConfig` 提交；失效固定策略也会显式提交界面展示的回退默认模型，避免陈旧 pin 静默导致创建失败。
  - 当非默认策略作用于欢迎页草稿（且用户尚未手动覆写）时，在现有模型按钮的 tooltip 后附加一行简洁来源提示，不新增按钮、不增加工具栏宽度、不改动按钮可访问名（`aria-label`）。

## 验收与后续

- 单元与集成测试覆盖双作用域设置读写与可见性、思考强度策略矩阵与子会话跨模型收敛、`workspace-providers-status` 预览与启动执行一致性、欢迎页所见即所得与仅改强度提交、`last-used`/`inherit` 存储隐私与收敛、不改 `aria-label` 的 tooltip 来源提示，以及 managed-host 零 daemon 依赖边界。
- 目录存在不保证供应商连通性；健康度感知候选池自动选路（S4）与命名启动预设（S5）留待后续批次推进。
