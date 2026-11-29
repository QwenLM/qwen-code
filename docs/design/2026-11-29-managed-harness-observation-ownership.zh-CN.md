# 通过原 Harness 观察已挂起的 Turn

[English](2026-11-29-managed-harness-observation-ownership.md) | [简体中文](2026-11-29-managed-harness-observation-ownership.zh-CN.md)

## 问题

在 [#18631](https://github.com/QwenLM/qwen-code/issues/18631) 中，多个控制面实例共享 Turn 存储，各自的连接器分别持有 Harness attachment。没有原 attachment 的副本也能领取已挂起 Turn 的派发租约，并把下一次观察推迟 15 秒。即使原 Harness 已能报告终态事件，原观察者也会因此错过本轮检查。

## 恢复

单独扫描只需观察的 Turn。在应用批次上限前匹配租户、Session、boot、event epoch 和 placement generation。Harness Pool 直接枚举本地 attachment 缓存，避免逐个查询缓存 Session 的 placement。协调器对选中的 Turn 复查当前 attachment。领取观察租约时先锁 Session 并核对 boot，再仅在 Turn 仍处于挂起状态且 event epoch 与 attachment 匹配时取得现有 Turn 租约。连接器从已记录的游标读取原日志，日志投影继续受租约约束。

普通派发和定向取消沿用现有执行路径。观察不会加载或替换 Harness、重新提交 prompt，或把结果未知的文件操作标记为完成。如果原 attachment 全部丢失，Turn 仍需通过恢复与取消协议取得经验证的结算证据。

## 验证

让两个控制面共享同一存储，覆盖 attachment 缺失、boot 不匹配和 event epoch 不匹配。无资格的副本须保持 Turn 行原样，有资格的副本须投影原 Harness 的终态事件。取消仍须进入普通派发。DataAgent 预发验收还须在 Session 退役前验证两个冷启动文件 Turn 均结算，并读回实际文件字节。复现观察竞争仍不足以判断首个文件 Turn 最初为何挂起。
