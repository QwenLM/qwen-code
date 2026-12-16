# Watch and Fix S1：守护进程归属

[English](waf-reliability-s1.md) | [简体中文](waf-reliability-s1.zh-CN.md)

## 问题与范围

持久化的当前会话 Cron 拒绝子会话。单纯的 PR 绑定既不授权修复，也不指定接收方。保留 Cron 资格与 Ask/Auto 语义。S1 负责注册与投递；启动顺序和回合租约（S3）、对账（S2）及客户端（S4）分开处理。

## 设计

- 在 `pr-watch-store.ts` 的独立命名空间持久化显式意图，不受订阅目录切换、观察清理影响。按主机、仓库、编号串行修改。固定 `workspaceId`、`sessionId`、绑定创建时间和 `watch.task`（代际，不是 Cron ID）。已停代际不可重新注册。
- `autofix-watch-ownership.ts` 检查活动且可信的运行时、原普通会话，或父谱系全部为普通会话的子会话、PR 绑定文件和本地看守状态。带 `sourceId` 的会话及内部来源不具备资格。不根据绑定文件推定授权，不回退父会话、主工作区或无绑定任务。
- 经 `pr-watch-deps.ts` 复用 PR 观察与中央并发门。仅原所有者可触发原生巡检。准入前复核，隔离旧投递路径，发送前持久化信号收据。收据和准入之间崩溃可能丢失信号而非重复投递，不承诺恰好执行一次。

## 接口

注册与停用仅通过 daemon 内部 ACP 通道发生，并在 PR 锁内重新核对调用方活动 prompt；不再暴露 HTTP 写路由。daemon 从 `schedule` 取任务标识、校验 `prepare` 状态并在缺失时补写 PR 绑定。`registerAutofixWatch` 对同代际保持原 owner，拒绝复用任何已退役代际，否则接受具备资格的会话用新 `prepare` 产生的新代际。`disableAutofixWatch` 写入停用墓碑，且仅结束指定代际。`readAutofixWatch` 和 `listAutofixWatchIntents` 是异步查询；快照行包含 PR、`autofix` 下的所有者及最近观察状态，不证明修复成功。不支持非默认端口、内部运行时和 SSH。

## 验收与集成

用隔离 HOME、回环端口与模拟 PR 验证普通和子会话。重启、重放信号、变更所有者、撤销信任、停用并解绑。每个变化只准入一次，不越权回退，不额外创建 Cron。启动集成必须在首轮前注册调度代际并跳过 Cron。关闭刷新计时器时不会投递观察结果。
