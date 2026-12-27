# Web Shell 会话颜色分组与异步分组菜单

[English](web-shell-session-color-grouping.md) | [简体中文](web-shell-session-color-grouping.zh-CN.md)

## 问题

主侧栏根据 `session.color` 创建快捷颜色分区，但非 primary 的 `WorkspaceSection` 只按 `groupId` 归集会话。成功分配颜色时还会清除 `groupId`，因此即使颜色已持久化，secondary 视图仍把会话留在“未分组”。

分组选择器还有一条独立的生命周期竞态。打开函数以 Radix 下拉菜单项为锚点，并等待当前 workspace 的分组目录。选择操作会关闭并最终卸载该菜单项；如果目录随后才返回，`isConnected` 守卫会直接返回，不创建选择器。

## 目标与范围

- 在 primary 与非 primary workspace 列表中渲染一致的六种 preset 颜色分区。
- 分组目录响应延迟后仍能打开选择器，同时保持现有定位、操作和键盘行为。
- 保持命名分组、未分组、置顶会话、定时任务、搜索、信任检查和 daemon organization schema 不变。
- 不增加宿主专属行为、公开包 API、新颜色或另一套菜单实现。

## 设计

### 共享颜色切分

一个包内私有 helper 统一持有 preset palette，并把搜索后的会话切分为按 palette 排序的非空颜色分区，以及保持原相对顺序的剩余会话。

两条侧栏路径都在命名分组和定时任务切分之前调用该 helper。primary 保留现有 section 投影；`WorkspaceSection` 把颜色会话加入 assigned 集合，并用现有 `SessionGroupSection` 渲染颜色分区，沿用收合状态和 preview limit。未分组继续使用现有 pinned-filtered visible 列表，因此其成员语义不变。

### 稳定的异步菜单打开

在等待分组目录之前读取下拉菜单项的 rect，并捕获当前 More trigger。await 返回后用 More trigger 做连接性校验，临时下拉项卸载不再取消选择器；底层会话行被移除时仍会取消。More trigger 仍存活时重新读取其实时 rect，避免请求期间滚动或调整尺寸使选择器停留在旧坐标。没有存活的 More trigger 时，保留捕获的 rect 和原 anchor 回退。

用 opening 状态把目录请求纳入 collapsed-sidebar 关闭守卫，并在成功、失败及所有提前返回路径清理。现有权限复检、错误处理、焦点行为和外部点击关闭保持不变。

桌面选择器打开、ActionSheet 打开或关闭，以及触摸目录加载都会推进同一个请求代次。只有最新代次才能替换共享目录、打开选择器、报告错误或清理 pending 状态，较旧的完成结果一律丢弃。这同时覆盖触摸 A 慢 B 快，以及混合 long-press 打开另一会话 ActionSheet 后才返回的桌面延迟响应。opening 只由对应代次清理，旧请求完成时不会解除新请求的关闭保护；不需要更大的请求取消系统。

所有 ActionSheet 关闭路径都会失效未完成的目录请求。对于 collapsed switcher，hover-out 仍等待分组目录加载完成；明确的 Escape 或外部关闭则关闭 switcher 并失效该请求。已有选择器和搜索的关闭守卫保持不变。

## 决策与理由

- 复用 daemon 的 `color` 与 `groupId` 契约，不把颜色转换成命名分组。
- 只共享颜色切分，不共享整个侧栏投影，避免重写无关 primary 行为。
- 复用现有分组 UI 和翻译，不增加平行样式。
- 不引入定时器，也不阻止父菜单关闭；这两者都没有解决真实的生命周期错配。
- 本次聚焦修复不引入请求缓存或更大的请求取消系统。

## 验证与验收

- 单元测试覆盖 palette 顺序、颜色优先级、组织能力关闭、非法颜色和剩余会话顺序稳定。
- 组件测试覆盖 secondary 颜色分区、命名分组、置顶和搜索成员保持，以及未分组排除。切分代码不改变既有的定时任务、readOnly 和 channel 投影，但不宣称这些场景与颜色的新增组合已有直接测试覆盖。
- deferred 目录测试在原下拉项卸载后 resolve，验证选择器仍按保存的位置打开；More trigger 被移除时仍抑制过期选择器。桌面 A 慢 B 快、触摸 resolve/reject 竞态以及混合 desktop→ActionSheet 竞态共同证明，旧目录和旧错误不能替换当前共享状态，最终 mutation 仍只操作较新的会话。
- 拒绝路径测试区分旧请求错误与最新请求错误，collapsed-sidebar 测试还验证目录 pending 时保持 switcher 打开。
- 定向测试、Web Shell 包测试、类型检查和生产构建必须通过。
- 浏览器验收在非 primary workspace 分配颜色，确认刷新前后都位于正确分区；同时延迟分组目录请求，确认选择器出现且仍可操作。

## 风险与未决项

额外颜色切分不得重排非颜色会话，也不得让置顶成员从分区计数中丢失。More trigger 校验必须继续抑制会话行已消失的过期选择器；ActionSheet 操作也必须失效另一输入模式的 pending 工作，避免迟到响应打开或填充过期选择器。没有未决的协议或产品问题。
