# 单轮固定中共享不可变扩展包快照设计

[English](turn-extension-package-snapshots.md) | [简体中文](turn-extension-package-snapshots.zh-CN.md)

## 问题背景

启用单轮资源固定（`pinSkills` 与 `pinExtensions`）后，现有实现仅为每个启用的 Skill 单独复制其目录到单轮私有临时目录中，导致 Skill 脚本按安装目录相对路径引用同包依赖时失败（例如 `skills/report/run.py` 读取 `../../common/format.py`）。

若每轮都复制整个扩展包，一方面 100 MiB 级别的扩展会超出当前 64 MiB 的单轮 Skill 快照配额，另一方面并发请求会成倍放大磁盘拷贝开销；若仅支持单一约定目录名或清单配置字段，则会迫使扩展改写目录结构或重复打包公共依赖。

## 目标与范围

- 保留受信任托管扩展中已固定 Skill 的任意包内相对路径依赖解析（如 `../../common/format.py`、`../../assets/...`），无需约定特定目录名或额外清单开关。
- 使用同一已校验版本的并发轮次共享不可变包文件，避免每轮复制整个扩展包。
- 保持多工作空间版本隔离与升级安全：v1 上已开始的轮次在另一工作空间使用 v2 或发生升级时持续读取 v1。
- 确保禁用的 Skill 在固定轮次中保持禁用（不可被发现、调用、激活或继承权限别名）。
- 抵御对实时安装目录的直接文件写入（仅靠 Store 租约无法阻止直接写文件），保留现有快照安全保证、摘要校验与旧客户端兼容，并对可变或不可封装来源提供安全回退或明确不支持响应。

## 设计方案

### 发现期资格判定

在扩展 Store 激活（`ExtensionManager.applyStoreActivation`）和扩展 Skill 汇总（`SkillManager`）阶段，仅当扩展为托管且非链接安装（存在 `installMetadata`、`type !== 'link'` 且具备 `artifactGeneration`）时，才为其发现的 `SkillConfig` 附加 `extensionPackageRoot`。

可变来源（`link` 安装或缺少 `installMetadata` / `artifactGeneration` 的非托管目录）不会设置 `extensionPackageRoot`。在 `pinExtensions: true` 场景下，`ExtensionManager.acquireTurnExtensionLease` 继续以 `UnsupportedTurnExtensionComponentError` 明确拒绝活跃的可变扩展。

### 内容寻址的共享不可变包缓存

当 `prepareTurnSkillSnapshot` 以 `pinExtensionPackages: true` 运行时（由 ACP 单轮准入在传入 `pinExtensions: true` 与 `expectedExtensionGeneration` 时启用），符合条件的扩展 Skill 由 `<runtimeBaseDir>/tmp/turn-extension-packages` 下的共享只读包缓存承载：

- **首次封装（冷未命中）**：以 1 MiB 流式分块及 `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` 一次读取扩展根目录并写入只读目标文件（`0o400 | exec`）到 `<cacheRoot>/staging-<uuid>`，计算确定性 `packageDigest`，复核全部源文件 `lstat` 时间戳/inode（防 TOCTOU），随后原子重命名为 `<cacheRoot>/packages/<packageDigest>`。宿主私有根条目（`.env`、`.qwen-extension-install.json`、`.qwen-extension-git-credentials.json`、`.git`）不进入缓存。
- **并发与热命中**：按 `(cacheRoot, realSourceRoot)` 合并进行中的首次封装。后续轮次仅校验源目录与缓存目标文件的 `lstat` 印记（对落在粗粒度文件系统时间戳窗口内的文件补充内容哈希复核以防同 tick 覆写），命中后直接复用 `<cacheRoot>/packages/<packageDigest>`，零字节包复制。
- **独立配额**：共享包封装采用独立于 64 MiB 单轮 Skill 快照预算的包级上限（512 MiB、65,536 条目、深度 32），使 100 MiB 级扩展无需占用或触发单轮 64 MiB 限制。
- **防直接写文件**：缓存包位于独立目录与独立 inode 中。准入后对实时安装目录的直接写入不会影响活跃轮次；准入前的直接写入会破坏源印记校验，触发重新封装并生成新的 `packageDigest` 与轮次 `digest`，使旧的 `expectedSkillDigest` 校验失败。
- **租约与回收**：每个活跃轮次持有进程内引用计数及 `<cacheRoot>/leases/<packageDigest>.<pid>.<uuid>` 跨进程轻量租约文件。超出保留数量上限（默认 16）时按最久未用顺序清理无引用缓存目录，绝不删除仍有活跃租约的包。

### 快照摘要、禁用 Skill 与权限边界

- **摘要绑定**：每个由共享包承载的启用 Skill 在轮次快照摘要中绑定其包内相对路径、`packageDigest` 与自身文件哈希。包内任意依赖文件变更均会使旧的 `expectedSkillDigest` 失效。
- **禁用 Skill 隔离**：仅启用的 Skill 会进入 `TurnSkillSnapshot.skills`，禁用 Skill 对 `SkillTool`、`getTurnSkillActivation` 与模型提示词保持不可见。`getTurnSkillSourcePath` 将共享包中的公共文件（如 `common/format.py`）映射回源扩展路径用于权限判断，但显式排除 `skills/` 下未启用的候选 Skill 目录，并继续拒绝被篡改的符号链接。
- **向后兼容与安全回退**：仅传 `pinSkills: true`（未启用 `pinExtensions`）的旧客户端保持 `pinExtensionPackages: false`，沿用原有扁平快照布局与摘要。若扩展包在 Skill 外部包含符号链接或特殊文件、`skills/` 本身为符号链接或超出包级上限，则安全回退到原有单 Skill 扁平复制（Skill 内部符号链接与 TOCTOU 变更仍严格失败关闭）。

## 风险与权衡

- **整包摘要粒度**：`packageDigest` 覆盖包内全部未排除文件，修改扩展中其他无关文件也会改变轮次摘要；该策略偏保守，可确保所有包内相对依赖都不会静默漂移。
- **冷启动开销**：安装或更新大扩展后的首次固定轮次需流式复制一次进入共享缓存；此后及并发轮次仅需元数据校验。
- **包内符号链接回退**：包含符号链接（如 `node_modules/.bin/*`）的扩展会回退到单 Skill 扁平快照，而不会跟随链接或阻断无关 Skill；如需支持受限包内相对符号链接，可在后续迭代评估。

## 验证计划

- `packages/core/src/skills/turn-skill-snapshot.extension-package.test.ts` 覆盖：包内相对路径脚本执行（`skills/report/run.cjs` -> `../../common/format.cjs`）、并发轮次零重复复制共享、超过 64 MiB 扁平预算的大型扩展包、轮次进行中与准入前的直接写文件防护、禁用 Skill 调用与权限别名隔离、宿主私有文件（`.env`、`.qwen-extension-install.json`）排除、旧版 `pinSkills` 客户端兼容、符号链接与 TOCTOU 校验，以及租约保护下的缓存淘汰。
- `packages/core/src/extension/extensionManager.package-snapshot.test.ts` 覆盖：多工作空间 v1/v2 版本隔离、v1 活跃轮次期间升级安全、`link` 可变来源拒绝/回退，以及 `SkillManager` 对 `extensionPackageRoot` 的传递。
