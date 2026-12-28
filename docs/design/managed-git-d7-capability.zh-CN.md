# D7：托管 Git 只读能力发现

[English](managed-git-d7-capability.md) | [简体中文](managed-git-d7-capability.zh-CN.md)

## 注册

在 `d36639edc32`，嵌入宿主显式开关同时暴露读取和凭据功能。启动响应和 Workspace 绑定均不能证明 Git 授权。两种独立宿主改为注册发现功能：混合模式直接创建 Java provider，纯托管模式通过 `ManagedAgentWebShell` 转发。保留嵌入宿主显式选择。

## 选择与交接

仅活动创建页所选目标（含目录）或当前 Session 详情触发 `POST /api/agent/web-shell/v1/workspaces/git/read`，发送 `operation: capabilities` 及 `{workspaceId, cwdRelative}` 或 `{sessionId}`。不扫描列表、不预读状态、不做 Session 回退。D13（`8e258e677a8`）校验操作者、绑定和 worker。要求操作匹配、数据 `v: 1`、`gitRead: true`、布尔型 `gitInspect`、精确 Workspace 与目录，以及 Session、READY 工作树身份和修订的存在性与值均匹配。D10 仅可为该工作树使用返回的 `gitInspect`，不能从读取权限推断。

## 生命周期与验收

结果绑定 provider 与选择，操作者变化须替换 provider。中止过期探测，窗口重新聚焦时重新校验。重新校验按目标键值比较：授权未变时保留已打开的对话框、按钮与在途读取；仅在拒绝、读取失败或目标改变时撤销访问并关闭对话框。防抖或列表刷新期间不清空当前选择，仅在无合格目标或卸载时清空。服务端逐次重新授权；发现机制无法即时感知静默撤权。缺失或畸形应答、旧 worker 及拒绝均不显示目标入口。测试两条注册路径、目标变化、迟到应答、授权未变的聚焦重新校验、凭据隔离和 Session 失败。D8 负责生成契约，D10 已在基线分支提供 SessionChanges。不开放写入，无需迁移。
