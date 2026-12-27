# 同一页面内的 Managed 待办重试

[English](managed-response-guard.md) | [简体中文](managed-response-guard.zh-CN.md)

## 问题与范围

Hook 局部锁在重挂或超时后失效。HTTP 202 仅表示受理，不表示投递成功。保护同一页面内的会话回应和未来 Inbox 调用，不跨标签页、刷新或整页关闭。不添加 Inbox 写入界面、持久化，不改服务端或 Legacy。

## 决策

两个 Managed 控制器绑定和 `useManagedActions` 共用同步占位。将 provider 身份及客户端绑定到来源会话和 Action，固定类型、双 revision 和现有规范化回应键，不保留问题文本或凭据。拒绝冲突或过期的尝试。导航和身份切换保留未确认占位，其他身份不能续接原请求。

仅显式原样重试可重放丢失受理结果的请求。已有 operation ID 时，Java provider 跟踪该操作，不重新提交。控制器保留待定操作直到权威结果返回。不能从列表缺项推断投递成功。结果不明时可能一直无法改答直至过期，这比猜测更安全。

Java provider 将占位绑定到服务器及 `productScope`。未明确指定用户范围时，重建的 provider 无法证明身份连续，不能续投已占位的 Action。权威完成或取消后忽略陈旧列表行。操作失败后，仅 `action_response_delivery_failed` 允许显式原样重放；查询失败绝不回退到写入。

结算或列表（含只读 Inbox 与 Fleet）返回 `action_response_decision_expired` 时，该版本立即终结，不受本地时钟影响，后续陈旧列表不能使之复活。新投递失败可以恢复卡片，不能替换原决策。更晚的提交开始前或进行中发起的读取不能用旧失败恢复卡片，跨重挂同样生效。已知未确认操作时优先查询。

## 验收

用模拟传输覆盖并发挂载、切回、受理前后超时、问题规范化排序、拒绝、过期与终态。运行 Web Shell 定向测试、构建、类型检查、打包及 managed-host 构建。隔离 Chromium 在 1280 和 390 像素下与 D3b 对照：冲突或已有操作时不二次写入。禁止真实审批。
