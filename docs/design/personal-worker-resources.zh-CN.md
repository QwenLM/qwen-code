# 创建工作区时展示个人工作节点资源

[English](personal-worker-resources.md) | [简体中文](personal-worker-resources.zh-CN.md)

## 问题与范围

仅靠节点名称、平台、状态和根目录难以选择适合构建的机器。在远程工作区选择器展示参考快照，不做调度、历史监控或新增授权。

## 设计

- `packages/cli/src/worker`：利用现有轮询及流式在线消息发送可选 `resources`（arch、cpuCount、cpuPercent、totalMemoryBytes、availableMemoryBytes、singleRootFreeBytes）。用 CPU 时间差采样；未知项省略。按已授权目录所在文件系统测量余量，目录列表和探测返回 `diskFreeBytes`。采集失败不影响工作。
- `packages/worker-gateway/src`：只接受白名单内有限且范围合理的值，内存中仅保留节点最新快照，以接收时间记 `resources.sampledAt`（ISO）。不迁移数据库，旧节点可全部省略。
- `packages/web-shell/client/components/managed/compute-nodes`：显示友好平台名、静态配置和新鲜用量。离线或超过 90 秒隐藏动态值。目录实测优先于根目录估计，多根目录不做统一估计。资源不足只提示，不禁选。这些是主机观测值，不保证可分配额度。

## 边界

- `sampledAt` 是网关接收时间。浏览器容忍自身时钟最多落后 60 秒，避免慢时钟把实时快照全部判成未来值而不显示；墙钟回拨时过期定时器会重新武装。
- CLI 采样缓存按墙钟计 10 秒，主机休眠唤醒后会重新采样，而不是重发休眠前的值。采样间隔超过 30 秒会丢弃 CPU 基线，不把整段断连平均值当成当前值。
- CPU 百分比是主机整体口径，因此 `cpuCount` 上报主机核数；内存仍按容器限额收紧，因为可用内存可直接读取。
- 同一路径的并发读取共享一次 `statfs`；挂载卡死时最多占用一个线程池线程，不会每次采样新增一个。
- DRAINING 节点仍然在线，继续显示实时值；只有连接丢失或快照过期才隐藏。
- 目录测量过期后回退为单根目录估计并使用根目录标签，即使该子目录位于另一挂载点；替代做法是完全隐藏数值。
- 计算节点管理卡片不消费这些快照，仍属后续范围。

## 验收

覆盖双传输、旧版和畸形输入、过期与离线展示、低资源和路径切换。检查桌面和移动端布局。无待决问题。
