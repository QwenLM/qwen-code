# 通过原 Harness 观察已挂起的 Turn

[English](2026-11-29-managed-harness-observation-ownership.md) | [简体中文](2026-11-29-managed-harness-observation-ownership.zh-CN.md)

## 问题

在 [#18631](https://github.com/QwenLM/qwen-code/issues/18631) 中，多个控制面实例共享 Turn 存储，各自的连接器分别持有 Harness attachment。没有原 attachment 的副本也能领取已挂起 Turn 的派发租约，并把下一次观察推迟 15 秒。即使原 Harness 已能报告终态事件，原观察者也会因此错过本轮检查。

## 恢复

单独扫描只需观察的 Turn。如果没有到期的挂起记录，存在性查询会跳过 boot 发现。否则通过有上限的查询筛出本连接器可达原 Harness boot 的记录。领取观察租约时先锁 Session 并核对 boot 和 placement 代次，再仅在 Turn 仍处于挂起状态且 event epoch 匹配时取得现有 Turn 租约。选中的副本可以复用 attachment，也可以向原 boot 发起被动加载。它在发送加载请求的同一个客户端上核对 boot，请求本身也携带该 boot。连接器从已记录的游标读取原日志，日志投影继续受租约约束。

普通派发和定向取消沿用现有执行路径。被动加载保留既有的 Workspace 授权。观察不接管 placement，也不显式提交或续跑 prompt。如果原 boot 不可达，Turn 仍需通过恢复与取消协议取得经验证的结算证据。

## 验证

让两个控制面共享同一存储，覆盖原 boot 不可达、boot 不同和两个副本都能访问原 boot 的情况。只允许持有租约的副本尝试重连并投影原终态事件。boot 不匹配时，连接器须拒绝发出加载请求。取消仍须进入普通派发。DataAgent 预发验收还须在 Session 退役前验证两个冷启动文件 Turn 均结算，并读回实际文件字节。复现观察竞争仍不足以判断首个文件 Turn 最初为何挂起。
