# D7：托管 Git 只读能力发现

[English](managed-git-d7-capability.md) | [简体中文](managed-git-d7-capability.zh-CN.md)

## 注册

在嵌入宿主中，显式选择同时暴露读取和凭据功能。启动响应和 Workspace 绑定均不能证明 Git 授权。两种独立宿主改为注册发现功能：混合模式直接创建 Java provider，纯托管模式通过 `ManagedAgentWebShell` 转发。保留嵌入宿主显式选择。两个开关同时设置时，`discoverWorkspaceGit` 优先，只注册 `gitDiscovery` 而不开放凭据。

## 选择与交接

仅活动创建页所选目标（含目录）或当前 Session 详情触发 `POST /api/agent/web-shell/v1/workspaces/git/read`，发送 `operation: capabilities` 及 `{workspaceId, cwdRelative}` 或 `{sessionId}`。显示创建结果未确认横幅时，仅在该横幅工作区已在加载列表中确认活跃时发布横幅上的 `workspaceId` 与 `cwdRelative`，无法确认则发布 `undefined` 隐藏入口；不得以重载后的默认目录替代。发现发布须等待已保存的未确认创建记录（含 IndexedDB 存储记录）恢复完成；恢复失败时保持关闭直到用户丢弃该记录。无效相对目录互不相等。`cwdRelative` 在发送与比较前按与服务端一致的相对路径规则规范化。不扫描列表、不预读状态、不做 Session 回退。服务端能力契约（`/workspaces/git/read` 的 `operation: "capabilities"`）校验操作者、绑定和选定的 worker。要求操作匹配、数据 `v: 1`、`gitRead: true`、布尔型 `gitInspect`、精确 Workspace 与规范化目录，以及 Session、READY 工作树身份和修订的存在性与值均匹配。D10 仅可为该工作树使用返回的 `gitInspect`，不能从读取权限推断。

## 生命周期与验收

结果绑定精确的 `gitDiscovery` 实例与目标键；provider 更换立即失效，即使 `storageKey` 相同。中止过期探测，窗口重新聚焦或 `contextRevision` 变化时重新校验。重新校验按目标键值比较：授权未变时保留已打开的对话框、按钮与在途读取；瞬时重新校验失败（5xx、429 或网络错误）也保留已有授权。拒绝（除 408、429 外的其他 4xx）、返回 200 但 `gitRead` 为 false 或身份回显不符，以及 4xx 读取失败会撤销访问并关闭对话框——但 `409 workspace_git_not_repository`、429 和 408 例外：它们是非 Git 仓库信号或瞬时条件而非权限撤销（409 非仓库信号保留授权并在对话框中显示非 Git 仓库提示）。读取拒绝同时中止在途能力重校验，防止迟到响应复活授权。Session 摘要轮询仅在终态或认证失败信号时撤下摘要。inspect 收到 401/403/404 仅将 `gitInspect` 降为 false 并切回读取面板；inspect 的 5xx、429 和取消保留授权。当前无有效授权时首次探测的瞬时失败按 2 秒、5 秒最多退避重试两次（目标变化或卸载时清除定时器）；已有授权时聚焦重校验的瞬时失败不重试，直接保留原授权。服务端逐次重新授权。选择器或侧栏自身的列表请求失败不单独清空已有授权或选择；加载或防抖期间暂停发布，仅当已知列表中无 active 目标或卸载时清空。非显式 retention `get` 瞬时失败（非 404）时暂停发布但不清空选择，直到下次加载确认、切换或返回 404；后续任何能力重校验或读取拒绝仍会撤销授权。缺失或畸形应答、旧 worker 及首次探测拒绝均不显示入口。选择器不活跃或被 Session 目标替代期间清空已发布选择，恢复后须重新发布。授权拒绝按数值 HTTP 状态判定（4xx 除 408/429 外；inspect 为 401/403/404），兼容自定义或跨 realm 错误对象；缺失结果或非布尔 `gitInspect` 均按无效能力拒绝，而 `capabilities` 同步或异步抛出的异常进入同一个瞬时/拒绝处理分支。inspect 降级卸载当前聚焦控件时，焦点移到保留的读取标签「变更」（英文界面为 Changes，`gitDiff.title`）。测试两条注册路径、目标变化、迟到应答、provider 更换、路径规范化、授权未变或瞬时错误的聚焦重新校验及拒绝。不开放写入，无需迁移。
