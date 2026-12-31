# D65：LOCAL Clone 离线物理清单对账

[English](managed-git-d65-inventory.md) | [简体中文](managed-git-d65-inventory.zh-CN.md)

## 缺口与边界

[D52](managed-git-d52-drain.zh-CN.md) 核验 SQL，不检查磁盘。D61 证明两轮清点匹配后仍可能有可写描述符。persistence 中的 Java 21 原型 `ClonePhysicalInventory` 只比较离线观测。不默认装配，不修复、不执行 SQL，不提供 Witness、Clearance 或授权。比较后 `CloneInventoryReader` 用安全目录流独立枚举父目录并只读核验 marker 字节。从 `/` 逐级打开最多 64 个路径分量，不跟随链接，返回时复核目录绑定，返回前再复核全部预期子目录绑定，不支持的 Linux OpenJDK 文件键一律拒绝。现场核验要求域处于静默状态：JDK 21 无法对打开句柄 `fstat` 取得 inode 或 Unix ctime，因此它在读取前后校验句柄尺寸及路径属性，但核验期间并发执行改名或挂载替换的写者超出了运行前提。写者排除必须来自外部冻结，绝不由匹配结果推出。

## 采集契约

独立可信 Linux 采集器（后续 Rust 集成）须固定独占租户父目录，独立枚举两轮**全部**直接子项，包括隐藏名。全程相对目录描述符操作，禁止跟随链接，拒绝跨挂载、链接、非目录、临时 marker 残留和不完整读取。枚举前后采集目录身份及变更时间；每个 `.qwen-managed-storage.json` 须为稳定的单链接普通文件，采集有界精确 UTF-8 字节及设备、inode、变更时间。错误或竞争即拒绝，不过滤条目。不递归审计工作区。Java 只打开固定路径、预期回执目录和固定 marker 名称。主机、出生时间来源、链接数、变更时间和挂载隔离仍需独立证据；沿用旧清单无法发现新增硬链接。仅靠 JDK 21 安全目录流无法相对句柄取得链接数和 Unix 变更时间。外部数值事实适配为 `Identity` 时必须使用与 `NativeStorageIdentityReader` 和 `LocalStorageOwners.physicalKey` 完全一致的编码：`device` 和 `inode` 为无符号十进制字符串（`Long.toUnsignedString`），`birthTime` 为历元时刻的 `Instant.toString()`（由 `canonicalBirth` 强制规范形式，`physicalKey` 直接按原字符串哈希，并与 JDK `creationTime` 逐字符比较），`root` 为无符号链接分量、规范化的绝对 `Path.toString()`，`hostId` 为以 `/etc/machine-id`（strip 后）为密钥、对 `Qwen-Code/verified-workspace/v2` 计算的 HMAC-SHA-256 的 64 位十六进制。Linux `device` 须为正十进制，因此 `physicalKey` 用 `local-storage/1`，marker `version` 为 2。

## 对账

独立提供域 `Identity`、租户、actor 和完整已发布注册投影，不从磁盘 marker 反推。`Registration.mountRegistrationId` 是 SQL `ma_storage_owner.mount_registration_id` 标量，必须独立于 `owner` 来自 SQL；期望 marker 由该标量构造，同时交叉核对 `owner` 投影与磁盘字节，并要求跨根挂载 ID 唯一、物理 inode（目录和 marker 文件，且不与父目录 inode 冲突）唯一。通过 `Reservation` 推导回执目录、存储和工作区；分开核对已完成操作（`mount_completed_operation_id`）与 `mount_registration_id`。绑定 `Observation`（succeeded、代次 1、回执、父 ID 和物理 ID 匹配）、`LocalStorageOwners.physicalKey`、READY 挂载修订 1、已注册 LOCAL 存储和 OWNER 访问。加锁 SQL 检查、作业完整性和未发布结果仍由 D52 负责（含 `registration_revision=1`、围栏及持有者字段）。索引前拒绝重复项，最多 1024 条。比较两轮父子目录变更时间、原始 marker 和文件身份。要求与 `new ObjectMapper().writeValueAsBytes` 产生的 Linux v2 `WorkspaceStorageMarkers.Marker` 九字段表示（与 `WorkspaceStorageMarkers.publish` 相同的序列化方法，最多 4096 字节）逐字节相等，直接与 `file.json` 的 UTF-8 字节比较；等价但重新格式化的 JSON 也拒绝。

## 验收与待办

`ClonePhysicalInventoryTest` 覆盖合成单点变异（独立于 `file.json` 的九项 `owner` 字段、独立于 `owner` 的九项磁盘 JSON 字段、插入空白及字段重排 JSON、SQL `mountRegistrationId`、跨根 mount 与 inode 冲突含父子目录 inode 冲突、注册及预留谓词、身份路径/主机/设备不符与非规范出生时间、非 ASCII 路径的发布器字节一致性、孤儿及非目录别名用例），以及两个 Linux 真实文件系统测试，使用 `NativeStorageIdentityReader` 和 `WorkspaceStorageMarkers.publish`（真实 marker 往返、孤儿、`.tmp` 残留、同字节换 inode、追加字节、保持 inode 与尺寸及 mtime 不变的单字节原地改写、软链不跟随及真实 64/65 分量深度边界）。已在断网 Docker Linux JDK 21（`maven:3.9.11-eclipse-temurin-21`）容器实测通过：`ClonePhysicalInventoryTest` 7/7、`ModuleArchitectureTest` 和 `ClassSizeRatchetTest` 零跳过通过，16 个 reactor 模块的两套 Checkstyle 均零违规。去掉现场字节比较或将精确字节比较放宽为语义树比较的可编译定点变异均被提交的测试捕获变红。外部真实 tmpfs 与 overlayfs 探针（非 root uid 10001、`--network=none`，此前版本两个 JVM 各 90 项及 5/5 守卫变异被击杀）也已通过。PR 快速 CI 只编译不执行该测试；完整 CI 执行与外部采集器集成仍待完成。缺失证据（包括采集失败）不得转换为空清单。匹配不能证明完整性、主机真实性、采样间无写入、独占冻结或数据库屏障。采集器、认证传输、独立注册导出及 D56 持续监视均待实现。Clone 保持禁用。
