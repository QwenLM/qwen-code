# Managed local：显式开启跨 Workspace 委派（D12）

[English](managed-local-cross-workspace-delegation.md) | [简体中文](managed-local-cross-workspace-delegation.zh-CN.md)

## 缺口与范围

独立服务端的 `qwen.managed-agent.harness.cross-workspace-delegation-enabled` 默认是 `false`。无论外部 Workspace companion 是否开启，Managed local 都会过滤独立服务端的环境变量，没有受支持的[委派与跟进](2026-12-29-managed-cross-workspace-delegation.zh-CN.md)开关。仅凭看不到工具不能判定有缺陷。

普通 LOCAL 工作区中的内置 `qwen-code` 可以创建绑定工作区的活动公开根会话，使用 `hosted-workspace-shell/1`，且 `owner_only=false`。如果自身不是受委派创建的，就可能符合条件。EXTERNAL 前台 Shell 不符合条件。Java 仍校验来源、Harness 能力、参与者、目标授权和审批模式；Hosted 仍决定是否提供工具。仍禁止同区与递归委派，跟进及结果可见性规则不变。

## 决策

`packages/serve/src/managed-local-serve.ts` 在加载渠道配置前，从启动环境读取 `QWEN_MANAGED_LOCAL_CROSS_WORKSPACE_DELEGATION_ENABLED`。仅字面值 `true` 开启；缺省、`false`、非法值和文件来源均保持关闭。`serve --managed` 两种模式共用此边界。Managed daemon 启动和重启使用调用方当前的环境，不保存授权。原地更新和回滚沿用初始判断，避免后来从渠道工作区加载的值在进程替换后成为启动授权。

`daemon start` 在启动 `serve` 前会清除私有元数据。如果只清除标记，`workspace`、`dotEnv` 或 `settingsEnv` 来源的值在新进程里就会变成看似由操作者提供的输入。Managed 的两次交接（`restart` → `start` 和 `start` → `serve`）都检查当前进程记录的来源，若委派变量已被标记，就从子进程环境中删除该变量。不额外透传私有元数据，不改变普通 daemon 的启动行为。

只把布尔值写入启动器构造的 `SPRING_APPLICATION_JSON` 里的既有 Harness 属性。从 Java 环境剔除本地开关和服务端属性的宽松别名。不增加 Spring/JVM 透传，不改变前门访问权限，不启用 worker，也不授予新的远端执行能力。

## 验收与开放条件

- 对比开关两侧的私有启动环境，覆盖 companion 两种状态。用独立 CLI 进程验证直接启动、daemon 启动和重启，在最后启动 Java 前拦截。只有操作者的 `true` 可开启委派，并核验过滤、回环地址、签名鉴权和审批模式不变。
- **D9 验收默认根与导入目录行为前保持关闭。** 此后在隔离安装中验证兼容的服务端和 Harness：合规 LOCAL 会话可向另一有权工作区委派并按 ID 跟进。验证拒绝场景和不带开关重启。本设计不代表真实 Java 链路已通过验证。
