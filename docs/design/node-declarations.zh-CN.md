# 节点能力声明

[English](node-declarations.md) | [简体中文](node-declarations.zh-CN.md)

## 问题与范围

资源摘要没有说明节点声明了哪些操作。声明不代表当前可用，也不等于工作区或会话授权。执行模式标记、状态判断、版本、恢复、权限和协议保持不变。

## 设计

在 `LocalWorkersPage.tsx` 和 `compute-nodes/RemoteComputeNodesCard.tsx` 的节点资源下复用 `compute-nodes/NodeCapabilities.tsx`，传入已有行状态和 `node.capabilities`。使用默认收起的共享折叠控件和局部六语言文案。撤销节点不显示入口。离线等断开连接的快照标为上次报告，避免暗示实时可用；排空节点仍保持连接，声明保持实时，其不可用由授权说明覆盖。

精确匹配 `files/1`、`files/list-dir/1`、`workspace/files/1`、`workspace/git/1`、`fg-shell/1` 和 `terminal/1`。至少命中一项时，按此顺序逐项显示已声明或未声明，每项一次。否则显示未上报：缺失、无效或只有未知值的数据不足以作否定判断；客户端在渲染前会把缺失或无效值归一化为空数组。绝不回显未知值，切换展开状态不请求数据。

## 验收

用模拟请求覆盖两个视图，包括刷新、撤销、重复和畸形数据。在 Chromium 中检查键盘和触摸切换、焦点、窄屏换行、明暗主题与请求数不变。无待决问题。
