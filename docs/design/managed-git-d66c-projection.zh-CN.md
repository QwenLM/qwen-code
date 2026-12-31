# D66c：离线 Clone 观测投影

[English](managed-git-d66c-projection.md) | [简体中文](managed-git-d66c-projection.zh-CN.md)

## 边界

[D66b](managed-git-d66b-collector.zh-CN.md) 只看到可信租户目录句柄，不知道宿主或注册域。[D65](managed-git-d65-inventory.zh-CN.md) 需要 Java 身份和独立注册清单。在 Rust inventory 测试与 Java verification 中桥接，并让既有离线比对器按发布器字节精确比较 marker。两种诊断结果均为 HOLD。不增加公开 API、服务、数据库访问、证明或授权。

## 格式和比较

单个内存 `CIV1` 帧（最多 9 MiB），大端 u32 载荷长度，恰好两轮逐字节相同，无尾随数据。每轮为 u16 数量（0–1024）、父目录前后 stamp，再按序写入各项：64 位 ASCII 小写十六进制收据、子目录前后 stamp、marker stamp 及其 size 指定的原始 UTF-8 字节（1–4096）。stamp 依次为 device/inode/mount u64、links u32、kind u16、size u64、birth 和 change，各时间为 i64 秒和 i64 纳秒。转换前要求秒为可表示的正数，纳秒为 0–999999999。载荷最大为 `2 × (142 + 1024 × (64 + 210 + 4096))` 字节。

仅成功采集提供无临时 marker 的两轮完整数据。丢弃元数据前先比较。设备与 inode 保留无符号十进制，挂载号须为正有符号值。独立核对预期与观测的运行机器 ID、存储 host ID、挂载号及租户父身份；父路径由固定创建根和租户键推导。仅以独立注册收据选择子目录。D65 核对注册和精确 marker 内容，经安全目录句柄复读。marker 字节与发布器所用同一默认 `ObjectMapper` 的字节写出 API 比较，磁盘上被转义的补充平面字符仍按原字节核对；复读只观测文件键、创建时间、mtime、大小和字节，不覆盖 nlink 或 ctime。

## 验收与限制

Rust 和 Java 须对共享十六进制向量中的高位、纳秒和非 ASCII 字节达成一致。缺少固定身份、帧畸形、stamp 不稳定或磁盘漂移均拒绝；空域也须复读确认。帧不认证采集来源。可信 FD 来源、同一启动和挂载命名空间下的独立宿主观测、完整冻结导出、写者排除及枚举外部截止仍是部署前提，本切片不证明这些条件。
