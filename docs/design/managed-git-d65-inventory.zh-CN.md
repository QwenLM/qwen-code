# D65：LOCAL Clone 离线物理清单对账

[English](managed-git-d65-inventory.md) | [简体中文](managed-git-d65-inventory.zh-CN.md)

## 缺口与边界

[D52](managed-git-d52-drain.zh-CN.md) 核验 SQL，不检查磁盘。D61 证明两轮清点匹配后仍可能有可写描述符。persistence 中的 Java 21 原型 `ClonePhysicalInventory` 只比较离线观测。不默认装配，不修复、不执行 SQL，不提供 Witness、Clearance 或授权。比较后 `CloneInventoryReader` 用安全目录流独立枚举父目录并只读核验 marker 字节。从 `/` 逐级打开最多 64 个路径分量，不跟随链接，返回时复核目录绑定，不支持的 Linux OpenJDK 文件键一律拒绝。

## 采集契约

独立可信 Linux 采集器（后续 Rust 集成）须固定独占租户父目录，独立枚举两轮**全部**直接子项，包括隐藏名。全程相对目录描述符操作，禁止跟随链接，拒绝跨挂载、链接、非目录、临时 marker 残留和不完整读取。枚举前后采集目录身份及变更时间；每个 `.qwen-managed-storage.json` 须为稳定的单链接普通文件，采集有界精确 UTF-8 字节及设备、inode、变更时间。错误或竞争即拒绝，不过滤条目。不递归审计工作区。Java 只打开固定路径、预期回执目录和固定 marker 名称。主机、出生时间来源、链接数、变更时间和挂载隔离仍需独立证据；沿用旧清单无法发现新增硬链接。仅靠 JDK 21 安全目录流无法相对句柄取得链接数和 Unix 变更时间。

## 对账

独立提供域 `Identity`、租户、actor 和完整已发布注册投影，不从 marker 反推。通过 `Reservation` 推导回执目录、存储和工作区；分开核对已完成操作和所有者的 `mount_registration_id`。绑定 `Observation`、`LocalStorageOwners.physicalKey`、READY 修订 1、已注册 LOCAL 存储和 OWNER 访问。加锁 SQL 检查、作业完整性和未发布结果仍由 D52 负责。索引前拒绝重复项，最多 1024 条。比较两轮父子目录时间戳、原始 marker 和文件身份。要求与当前写入器生成的 Linux v2 `WorkspaceStorageMarkers.Marker` 九字段表示完全一致（最多 4096 字节），等价但重新格式化的 JSON 也拒绝。

## 验收与待办

`ClonePhysicalInventoryTest` 使用合成数据：空域与已发布匹配、字段变化、别名、孤儿、无效注册及轮间替换。待执行。缺失证据（包括采集失败）不得转换为空清单。匹配不能证明完整性、主机真实性、采样间无写入、独占冻结或数据库屏障。采集器、认证传输、独立注册导出及 D56 持续监视均待实现。Clone 保持禁用。
