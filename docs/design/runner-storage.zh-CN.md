# Runner Fleet R10.0 存储治理

[English](runner-storage.md) | [简体中文](runner-storage.zh-CN.md)

## 问题与边界

R9 上报状态目录所在文件系统，不代表 Docker 容量。Docker 26 overlay2/ext4 拒绝 `size=30G`。预算不是隔离。保留双脚本分发、本机策略、原授权身份和 TTL；不涉及调度器、宿主变更或真实 CI。

## 设计

- `manager.mjs`：本地可选 `storage`，含 `mode`（`soft` 或 `hard`）、每个可写层的正整数 `bytes` 和可选正整数 `inodes`（始终为软预算）。省略则仅观测。Docker 根目录的 `minDiskBytes` 可配合可选 `minFreeInodes` 使用。仅 `fleet.mjs` 接受新选项；独立及 SSH 管理器仅保留旧行为。
- 上报 Docker 驱动和底层文件系统，不凭 XFS 推断支持。硬模式限 overlay2/XFS：每次创建传 `--storage-opt size=<bytes>`，启动前必须精确回读 StorageOpt。能力探测失败拒绝启动新槽位和补位，不排空已通过配额核验的在跑槽位，也不锁存 quota；创建或回读失败才锁定 `quota` 并停止整池，不降级。仅核验 Docker 配置，不证明物理强制效果，也不含卷和日志。
- 用 SizeRw 和对本地 UpperDir 有时限的 `du --inodes` 观测活跃容器间最大值。缺少 GraphDriver 时读为 null，不丢弃 SizeRw；只有 inode 预算依赖 UpperDir。辅助读数缺失或过期仍为未知，不拿宿主用量替代。必需的软读数（软模式字节和已配置 inode）缺失或超过 15 秒有效期即锁定 `sampling`，停止补位并排空，需检查并重启 Fleet 清除。预算超限同样排空并锁定。宿主保护线按新读数恢复。运行期单槽清理失败保留状态并由该槽重试，不排空其他槽；启动前及停机后的清理必须确认干净才允许启动。不清扫无关对象。
- `fleet.mjs` 发送可选 `resources.storage`；Gateway `runner-fleet.ts` 校验并只投影已知字段。Web Shell `FleetResources` 分开展示 Docker 宿主余量与可写层最大值，逐节点展示模式、证据和风险。

## 采样与失效

可写层扫描不占用心跳。设置 inode 预算时扫描失败重试一次；不采信部分输出，不凭退出码 1 推断原因。必需软读数（软模式字节或配置的 inode）缺失即锁定 `sampling` 并排空。旧样本仍有效时开始的新扫描会让该样本延续至扫描上限；首次采样仍在有效期内时暂不锁定。超过最新扫描起点的有效期仍会锁定并排空。仅缺失辅助指标不阻断。宿主检查单独限时。在 8192 UTF-8 字节内保留 #22954 的 Job 和 API 观测；超限先舍弃可选作业详情，再按需舍弃忙碌身份。

## 验收与待验证项

用命令/statfs 夹具验证拒绝、回读不符、配置匹配、未知、压力、排空与清理。检查旧报告、稳定授权和窄屏及明暗浏览器布局。真实写满、规模化探测成本和并行作业尚未验证，不声称实现物理隔离。
