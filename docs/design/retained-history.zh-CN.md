# 工作树回收后的只读历史（S2）

[English](retained-history.md) | [简体中文](retained-history.zh-CN.md)

## 问题与范围

已回收的工作树不能提供在线会话。SessionPreview 是临时且不可交互的缓存，不适合翻阅历史。S1 负责选择与恢复，S3 负责发送。S2 在 packages/web-shell/client/components 提供 RetainedHistory，不增加第二条打开路径。

## 设计

按工作区与会话共同标识读取器。只调用 workspaceByCwd 和 getSessionTranscriptPage，从最新页向前读取。拒绝身份不符、不完整、失败或游标不推进的页。失败保留已读历史。每页沿用递增的 SDK block 序号归并旧页，再把旧页 block 前插到已接受 block 之前，保证跨页轮次有序且已有消息身份稳定。用 transcript block 数与字节上限约束内存窗口，达到上限后不再提供更早分页。把校验失败与 4xx 视为终态错误，不无限重试同一游标。跳过单条畸形事件，避免一条坏记录使读取器崩溃。复用只读消息列表，不接入在线操作，并继承宿主 customization 上下文、工作区与会话 ID。分页状态仅存在组件内，恢复时卸载而非注入在线回放。迟到的 SDK 响应无法修改替代视图。

## 验收与集成

测试分页、重试、跨工作区同 ID、切换会话以及请求中卸载。隔离验证 daemon 读取不恢复工作树、不附着会话。在 App.tsx 的 transcriptContent 中根据 S1 校验后的 retainedWorktree 目标，同时替换缓存预览与在线列表，即使无法恢复也可阅读。首次 GET 延迟一个微任务，避免 StrictMode 重放副作用导致双请求。恢复期间保持读取器挂载。S1 释放目标后回到正常回放，不复制历史行。在集成后的界面确认首次读取只有一次，恢复后消息只有一份。
