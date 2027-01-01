# 节点能力声明

[English](node-declarations.md) | [简体中文](node-declarations.zh-CN.md)

## 问题与范围

资源摘要没有说明节点声明了哪些操作。声明不代表当前可用，也不等于工作区或会话授权。执行模式标记、状态判断、版本、恢复、权限和协议保持不变。

## 设计

在 `LocalWorkersPage.tsx` 和 `compute-nodes/RemoteComputeNodesCard.tsx` 的节点资源下复用 `compute-nodes/NodeCapabilities.tsx`，传入已有行状态、`node.online` 和 `node.capabilities`。使用默认收起的共享折叠控件和局部六语言文案。已吊销节点不显示入口。断开连接或状态未知的快照标为上次报告，避免暗示实时可用；排空节点仅在仍保持连接时声明保持实时，其不可用由授权说明覆盖。同一卡片内用于托管运维面的紧凑 fleet-only 渲染不在范围内。刷新失败后保留的行沿用该行既有的新鲜度语义，本展示不新增独立的陈旧信号。

精确匹配 `files/1`、`files/list-dir/1`、`workspace/files/1`、`workspace/git/1`、`fg-shell/1` 和 `terminal/1`。至少命中一项时，按此顺序逐项显示已声明或未声明，每项一次。否则显示未上报：缺失、无效或只有未知值的数据不足以作否定判断；客户端在渲染前会把缺失或无效值归一化为空数组。绝不回显未知值，切换展开状态不请求数据。

## 验收

通过本地设备列表夹具覆盖共享折叠控件的刷新、撤销、重复和畸形数据，并在远程计算节点卡片覆盖在线、排空、断开与已吊销状态。在 Chromium 中检查键盘和触摸切换、焦点、窄屏换行、明暗主题与请求数不变。无待决问题。
