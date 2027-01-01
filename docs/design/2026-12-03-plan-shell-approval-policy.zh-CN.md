# Plan 下的 Shell 授权策略

[English](2026-12-03-plan-shell-approval-policy.md) | [简体中文](2026-12-03-plan-shell-approval-policy.zh-CN.md)

## 问题与范围

Issue #19035：规划阶段无法分类的 Shell 命令总是要求单次授权，忽略用户选择的 YOLO 或 Auto 策略。CLI 调度器与 ACP Session 都有此行为。

本设计更新[原 Plan Shell 设计](2026-07-17-plan-mode-shell-routing.md)中的未知命令路由；精确单次授权仍用于人工批准路径。

进入 Plan 时直接指定完全访问（YOLO），或先选择 YOLO 再进入 Plan，读取工作区外的文件应得到相同的授权结果。

## 决策

保持 Plan，对已判定修改状态的 Shell 命令继续拒绝。Shell 和 Monitor 的权限决策从 `planExecutionMode` 读取执行策略，缺省时使用 `prePlanMode`。YOLO 沿用正常自动批准；Auto 使用现有分类器、拒绝计数和人工回退。Default 与 Auto Edit 对未知命令保留 Plan 的单次确认。

内置 Read 工具组（`read_file`、`zoom_image`、`list_directory`、`glob`、`grep_search`）按同一顺序选择执行策略。Plan 内显式选择的策略优先，其次是进入 Plan 前的策略，两者都没有时使用 Default。仅 YOLO 会将外部读取的默认询问改为允许，随后仍应用显式询问和拒绝规则。宿主管理文本读写的会话、MCP 工具和要求明确授权的 `permissionsAllowOnly` 工具不适用此调整。计划审批和用户提问仍需用户交互。

内置 `web_search` 和 `web_fetch` 在相同条件下省去默认询问。搜索词、请求路径和查询参数会发往外部服务。仍执行搜索服务准入、抓取网络策略和显式权限规则。此授权不适用于同名 MCP 工具。

模型加载 Skill 时，只有可由模型调用且未声明 Hook 或 `allowedTools` 的纯文本技能适用这一策略。加载结束时重新检查权限，并执行已检查的那份内容。命令回退及带有工具授权或 Hook 的技能沿用原有审批，后续工具调用仍逐次检查。

显式拒绝、用户交互要求、Hooks、信任、沙箱和宿主检查仍优先。不通过修改会话模式运行命令。人工批准保留精确调用及模式版本校验；Auto 分类等待期间若捕获的 Plan 上下文改变，自动决策也必须拒绝。

快照记录所选执行策略。在 Plan 内改变策略会增加审批版本并重置 Auto 拒绝计数；重新选择相同的有效策略（包括隐式使用进入 Plan 前的策略）会保留版本和计数，且不发送模式变更通知。Auto 分类结果写入拒绝计数或触发 PermissionDenied Hook 前须验证捕获的 Plan 上下文，等待 Hook 后继续处理前再次验证。Auto 的危险允许规则剥离跟随有效策略，覆盖进入 Plan、冷初始化、策略变更和退出。派生配置复制所选 Plan 策略，在离开有效 Auto 或清理前保留共享权限管理器租约；父配置处于 Plan＋Auto 时继续持有自己的规则剥离状态。

## 验证

分别通过显式选择和继承 YOLO 两条路径调用上述五个工具，确认读取工作区外的测试文件无需额外授权。进入 Plan 前使用 YOLO，在 Plan 内显式选择 Default 时仍应询问。验证 Read 的显式询问和拒绝规则在两条路径下都生效。

使用本地模拟服务分别验证两条 YOLO 路径下的联网搜索、网页抓取和纯文本技能加载。确认 Default 仍询问，显式询问和拒绝规则仍生效，且带 Hook 或工具授权的技能仍需审批。

Agent、worktree、子代理、外部执行器和 Workflow schema 包装层向审批状态所有者读取所选策略，覆盖退出和重新进入 Plan；普通派生配置仍保留自有属性隔离。共享权限管理器分别记录主会话及子会话的 Auto 持有者，仅在最后一个持有者释放后恢复危险规则，模式变更提示也说明该生命周期。Plan 要求的确认优先于 Auto-Edit 对 edit 形态的自动批准；PermissionRequest Hook 提供该批准时，CLI 与 ACP 都须应用其允许的权限更新。CLI 与 ACP 的工具 Hook 均继续报告会话模式 `plan`，包括执行成功和失败的事件。

使用受控模型，经公开 ACP 接口复现先选 YOLO／Auto 再进入 Plan。覆盖 CLI 调度器和 ACP：YOLO 直接运行未知探索命令；Auto 到达分类器并遵循允许、拒绝和回退结果；Default 仍要求确认。修改状态的命令及显式拒绝仍阻止执行。问题和最终计划审批继续等待。验证分类期间切换模式及 Plan 内改变执行策略。执行受影响单测、构建、bundle、类型、lint 和格式检查。受控模型证据不代表真实模型或 Desktop 验收。
