# Web Shell 的 PR 看守观测诊断

[English](pr-watches-observation-diagnostics.md) | [简体中文](pr-watches-observation-diagnostics.zh-CN.md)

## 问题与范围

PR Watches 页面读取各 worktree 的 `autofix-pr` 状态文件与 fleet 快照，看不到 daemon 原生 `pr-watch` 存储中的引擎级观测状态。当观测状态机正在等待未确认的 checks、积压待处理事件或读取状态文件失败时，用户无法从 Web Shell 判断看守是否健康。

本设计提供一个只读、低噪声的诊断投影。不新增顶层页面，不改变看守执行，不写入看守存储，也不暴露路径、PID、凭据或原始 JSON。

## 设计

- **daemon 投影。** 对有效的 `pr-watch-ui/<hash>/*.json`（启用 drain 时为共享 `pr-watch` 目录）增加只读枚举，复用存储层的 uid、符号链接、普通文件与大小校验。存储目录不存在时返回空快照且不创建目录；损坏、身份不匹配与不可读文件分别计数。结果有数量上限并标记截断。
- **每个 PR 的字段。** 返回每个 PR 的规范 `host/repo#number` 键、`observedAt`、`detailObservedAt`、解释等待原因所需的评估标志（`awaitingBaseline`、`checksPending`、`checksAwaitedSince`）、是否存在已结束看守基线，以及待处理事件数量与去重后的转换类型。状态、checks 结论与冲突标志在页面真正消费前有意省略，保持线上契约精简。该接口只读且不获取互斥锁。
- **所有权。** `GET /autofix-pr/watch-diagnostics` 作为进程级只读路由暴露，因为看守存储属于 daemon 而非单个 workspace runtime。未注入 provider 时返回空快照；内部失败时返回不可用快照且不泄漏错误细节。Web Shell 仅在 PR Watches 页面打开与手动刷新时请求，不复用侧栏常驻轮询。
- **呈现。** 无异常时不渲染任何内容。有异常时显示一行紧凑摘要（`待处理事件`、`checks 待确认`、`状态文件异常` 或 `存储不可用`），点击展开只读的逐 PR 列表。异常看守行增加带可访问标签的小图标徽标，展开行详情重复展示诊断事实，不增加折叠态行高。

## 验证与验收

daemon 单元测试覆盖空/缺失目录、投影字段、损坏/错位/符号链接文件、截断、目录不可用、路由 fail-closed 行为与 bearer 鉴权挂载。Web Shell 测试覆盖 key 归一、摘要计数、无异常隐藏、展开详情、行徽标/详情与本地化文案。在桌面与移动端宽度确认正常页面不增加占屏，异常摘要不会横向溢出。
