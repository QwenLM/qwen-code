# 定时任务投递到多个 Channel 目标

[English](scheduled-task-multiple-channel-destinations.md) | [简体中文](scheduled-task-multiple-channel-destinations.zh-CN.md)

## 问题与范围

Web Shell 的固定会话定时任务可以把最终回复发送到一个 Channel 目标。要将同一份报告发给飞书群和钉钉 webhook，目前需要创建两个任务，分别运行两次 Agent。支持一次定时运行把同一份最终回复发送到任务所属工作区的多个 Channel 实例。 [Issue #18842](https://github.com/QwenLM/qwen-code/issues/18842) · [原设计](2026-11-07-scheduled-task-channel-delivery.zh-CN.md)

本设计适用于由 cron 触发的固定会话定时任务。Web Shell 的「立即运行」提交普通 prompt。直接 Channel 通知和 prompt 投递沿用各自的单目标契约。本功能不添加投递重试。 [Channel 投递契约](channel-delivery-v1.md)

## Web Shell

用户在任务表单内添加或移除投递目标，每个 Channel 实例可配置一个目标。每行沿用实例的已配置目标，或原有的联系人选择和手填 ID 功能。同一任务可以同时选择机器人和 webhook 实例。编辑无关字段或目标发现暂时失败时，保留已保存的目标。创建任务时切换工作区会清空草稿目标。移除所有目标即关闭投递，此时可以改为每次在新会话中运行。

daemon 声明 `scheduled_task_multi_delivery`。Web Shell 需要同时检测到该能力和 `channel_delivery` 才能编辑多个投递目标。只有单目标能力时，使用原有的单目标请求。客户端无法编辑已有任务的多个投递目标时，任务仍然可见，无关字段仍可编辑。

## API 与存储

定时任务的 POST 和 PATCH 接受 `deliveries`，其值为由零到 16 个现有 Channel 投递对象组成的数组。每个对象包含 Channel 实例、目标类型和目标 ID。服务端拒绝重复的实例名，即使目标 ID 不同，也拒绝同时提交 `delivery` 和 `deliveries` 的请求。PATCH 省略投递字段时保留原值，`deliveries: []` 表示清空。单目标任务仍支持原有的 `delivery` 对象以及通过 PATCH 的 `delivery: null` 清空。旧格式的投递请求尝试修改多目标任务时，需要在保存前拒绝。

新版 daemon 返回的每个任务视图都包含 `deliveries`。空数组表示已关闭投递。恰好有一个目标时，原有的 `delivery` 字段也会返回该目标。单个目标仍以原有 `delivery` 对象保存。多个目标以独立的 `deliveries` 字段保存，使旧 daemon 仍可读取调度文件。回退到旧 daemon 时，此类任务仍会执行，Channel 投递暂停。要编辑或恢复多目标投递，请在修改任务投递设置前重新升级 daemon。旧 daemon 会忽略未知请求字段，因此新客户端发送 `deliveries` 前需要检查能力声明。

如果旧 daemon 为任务保存了有效的单目标，新版 daemon 读取该单目标并丢弃过期的列表字段。如果旧 daemon 将任务切换到 `per_run`，新版 daemon 会移除该模式不支持的投递配置。通过旧 daemon 清空投递时只会清空旧字段，原有列表可能仍然保留。

## 执行与结果

会话在成功完成时提取一份最终回复。daemon 在任务绑定的工作区内校验回调携带的目标集合与当前授权完全一致，并在发送前按运行消费一次授权。变更或清空目标后，旧回调失效。重放回调不会触发新一轮发送。

同一批次内，daemon 每次向工作区共享的 Channel worker 提交一个请求。前一个请求成功、失败或达到 30 秒的 IPC 超时后，再投递下一个目标。这样即使 worker 只剩一个可用名额，整个批次也能依次投递。其他并发请求仍可能占满 worker。

最后一个目标处理完毕后，bridge 才发布各目标的结果事件。每个慢目标最多会让这组事件延后 30 秒，如果 16 个请求全部超时，约需 8 分钟。IPC 超时时，worker 可能已经发出消息，因此 daemon 记录超时并继续投递下一个目标。投递失败不影响 Agent 执行结果。各目标的结果关联同一个任务和触发时间，各有独立的投递 ID，并记录 Channel 实例名且不暴露目标 ID。空回复和历史漏跑的一次性任务通知不会投递。worker 在任务所属工作区内完成每次发送。

## 验证

- 覆盖创建和编辑同时使用机器人和 webhook 的任务、回显两个目标、编辑无关字段时保留目标，以及清空投递。
- 验证旧版单目标的读取和写入、重复目标和超量校验、拒绝混用字段、拒绝通过旧格式更改多目标任务、工作区隔离，以及固定会话限制。
- 验证只执行一次、每个目标各尝试一次、单个目标失败时分别记录结果，以及拒绝重放。过期授权、空回复和历史漏跑的一次性任务通知均不发送。
- 检查旧 daemon 的能力响应显示单目标表单，并验证回退后多目标任务文件仍可读取。
