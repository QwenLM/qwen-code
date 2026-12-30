# 托管扩展缓存预填充 CLI 设计文档

[English](2026-12-29-managed-extension-cache-seed-cli.md) | [简体中文](2026-12-29-managed-extension-cache-seed-cli.zh-CN.md)

状态：已实现  
关联 Issue：#23122

## 问题背景

托管运行时 Worker 通过 `ManagedExtensionCache` 在磁盘上持久化扩展归档与预物化快照（`<packagesDir>/<digest>.tar.gz`、`materialized/<digest>/` 与 `materialized/<digest>.integrity`）。此前，需要在容器镜像构建或启动阶段预填充、校验缓存的外部引导钩子必须自行复刻归档校验、目录布局以及 `treeDigest` 完整性算法，在缓存内部格式演进时容易发生漂移。

## 目标与范围

### 目标

- 在 `qwen managed-runtime-worker` 下提供离线 CLI 子命令，直接复用 `ManagedExtensionCache` 在磁盘上完成扩展包的预填充、校验与漂移修复。
- 通过与 `setupManagedExtensionContext` 共享的单一路径派生辅助函数，同时支持直接指定包缓存目录（`--cache-dir <packages-dir>`）与按 Worker 绑定身份派生缓存目录（`--cache-dir <cache-root> --tenant-id <id> --workspace-id <id> --workspace-generation <id>`）。
- 输出机器可读的 JSON 摘要与明确退出码（`0`、`1`、`2`），并保持 fail-closed 安全校验。
- 跳过完整 Worker/CLI 启动流程，确保容器启动或镜像构建阶段快速执行。

### 非目标

- 不修改托管扩展的传输协议、清单编译流程或运行时激活语义。
- 不支持从远端仓库或网络端点下载扩展归档。

## CLI 与清单契约

### 命令语法

```bash
qwen managed-runtime-worker seed-extension-cache \
  --cache-dir <abs-path> \
  [--tenant-id <id> --workspace-id <id> --workspace-generation <id>] \
  (--manifest <file> | --stdin)
```

- `--cache-dir <abs-path>`：必填，非空且不含 NUL 字节的绝对路径。
  - 省略绑定身份参数时（直接包目录模式），`--cache-dir` 直接表示一个 `ManagedExtensionCache` 的包缓存目录（例如容器镜像构建/预热阶段填充的基础包目录——认领时由容器运行时复制或挂载至对应工作区的作用域 `packages/` 目录——或调用方已计算好的 `packages` 路径）。不带作用域参数传入 `extensionConfiguration.cacheDirectory` 不会让 `ManagedExtensionRuntime` 探测跨租户无作用域根目录，Worker 缓存仍严格按 `(tenantId, workspaceId, workspaceGeneration)` 隔离。
  - 提供 `--tenant-id`、`--workspace-id` 与 `--workspace-generation` 时（Worker 作用域模式），三者必须全部提供（全有或全无），且不经裁剪直接满足 Worker 启动解析器规则：`--tenant-id` 与 `--workspace-id` 满足 `isManagedIdentifier`（`/^[A-Za-z0-9._:-]{1,128}$/`），`--workspace-generation` 满足 `isCanonicalDecimalText`（`1`..`9223372036854775807` 的规范十进制正整数文本）。此时 `--cache-dir` 被视为 `extensionConfiguration.cacheDirectory`，目标目录通过 `resolveManagedExtensionPackagesCacheDir(cacheRoot, scope)` 派生。
- `--manifest <file>` 或 `--stdin`：必须且只能提供一种清单输入源。
- `--help` / `-h`：必须单独传入；向 stdout 输出用法并退出 `0`。

### 清单格式

```json
{
  "packages": [
    {
      "digest": "<64-lowercase-hex-sha256>",
      "archivePath": "/absolute/path/to/package.tar.gz"
    },
    {
      "digest": "<64-lowercase-hex-sha256>"
    }
  ]
}
```

- 清单最大体积：`2 MiB`（`MAX_SEED_MANIFEST_BYTES = 2 * 1024 * 1024`）。
- 最大条目数：`256`（`MAX_SEED_PACKAGES = 256`）。
- 顶层 JSON 对象只能包含 `packages` 数组；每个条目只能包含 `digest` 与可选字段 `archivePath`。
- `digest` 必须为 64 位小写十六进制字符串且在清单内唯一。
- 提供 `archivePath` 时，必须为非空、不含 NUL 字节的绝对路径，且指向大小不超过 `100 MiB`（`MANAGED_EXTENSION_ARCHIVE_MAX_BYTES`）的普通非符号链接 `.tar.gz` 文件。
- 省略 `archivePath` 时进入校验/修复模式：若 `<digest>.tar.gz` 有效且 `materialized/<digest>` 通过 `verifyMaterialized`，计入 `reused`；若归档有效但物化模板缺失或漂移，则通过 `prematerialize` 修复并计入 `seeded`；若归档缺失或无效，则计入 `missing`（且不创建尚不存在的 `--cache-dir`）。

### 输出与退出码

执行预填充时，stdout 输出单行 JSON 对象：

```json
{
  "cacheDir": "/resolved/target/packages",
  "seeded": ["<digest>"],
  "reused": ["<digest>"],
  "missing": ["<digest>"],
  "failed": [{ "digest": "<digest>", "error": "<message>" }]
}
```

- `0`：所有包均处于 `seeded` 或 `reused`，`missing` 与 `failed` 均为空。
- `1`：若 `failed` 非空（`failed` 优先级高于 `missing`），JSON 摘要仍输出至 stdout；若因参数非法、清单非法或缓存目录不安全失败，则诊断信息仅输出至 stderr 且 stdout 为空。
- `2`（`SEED_EXTENSION_CACHE_EXIT_MISSING`）：`failed` 为空且至少有一个仅含摘要的条目位于 `missing`。

## 缓存布局与 Worker 路径派生

`setupManagedExtensionContext`、`ManagedExtensionRuntime` 与 `seed-extension-cache` 共享 `packages/serve/src/managed-extension-cache.ts` 中的 `resolveManagedExtensionConfigurationDirectory` 与 `resolveManagedExtensionPackagesDirectory`（由 `resolveManagedExtensionPackagesCacheDir` 组合）：

```text
<cacheRoot>/<sha256(tenantId + "\0" + workspaceId + "\0" + workspaceGeneration)>/packages/
  <digest>.tar.gz
  materialized/<digest>/
  materialized/<digest>.integrity
```

共享同一派生逻辑保证了认领后预填充写入的目录与 `ManagedExtensionRuntime` 探测的目录完全一致。

## 并发与安全加固

- **禁止跟随符号链接读取**：清单文件、源归档以及缓存归档校验均通过 `openNoFollowRegularFileForRead` 打开，跨平台拒绝符号链接、FIFO、目录及无法验证身份的文件（包括不支持 `O_NOFOLLOW` 的环境）。
- **缓存目录安全校验**：`ensureSafeCacheDir` 要求绝对路径且不含 NUL 字节，并在写入前通过 `lstat` 确认目标目录（在绑定身份模式下包括从 `--cache-dir` 到 `<sha256>` 与 `packages` 的每一级目录）均为非符号链接目录。
- **并发归档发布**：`ManagedExtensionCache.publishArchive` 优先通过 `fs.link(temporary, target)` 发布暂存文件并随即删除临时硬链接，避免在并发校验进行期间替换已有有效归档的 inode。在拒绝硬链接的文件系统（`EPERM`/`EXDEV`/`ENOTSUP`/`ENOSYS`）上，替换前仍会先校验已有目标。损坏或非普通文件条目通过单次原子 `fs.rename(temporary, target)` 替换（仅在目标为目录导致 `rename` 拒绝时走独占锁串行化的递归清理隔离路径），且 `statArchive` 遇到 `ENOENT` 时返回 `null`。
- **资源清理**：有界流读取在超限时立即调用 `stream.destroy()`，归档上传流始终在 `finally` 中销毁。
- **跳过完整启动**：`worker-roles.ts` 以 `skipsStartup: true` 注册 `managed-runtime-worker seed-extension-cache`，避免启动守护进程或加载完整 CLI 运行时。

## 验证计划与验收标准

- 在 `packages/serve/src/managed-extension-cache.test.ts`、`packages/serve/src/managed-extension-cache-seed.test.ts` 与 `packages/serve/src/worker-roles.test.ts` 中覆盖以下测试：
  - 直接 `--cache-dir` 预填充、幂等复用、漂移修复，以及结合 `ManagedExtensionRuntime` 验证 Worker 绑定身份路径派生。
  - 全部 CLI 参数校验、清单结构校验、边界值（`256` 个包、`2 MiB` 清单）与退出码优先级（`0`/`1`/`2`，`failed` 优先于 `missing`）。
  - 符号链接缓存/清单/归档、非普通文件（符号链接、FIFO、目录）、超限输入、流句柄释放与 `EPERM` 硬链接回退路径的 fail-closed 行为。
  - 重叠摘要并发预填充与损坏归档并发修复后不遗留任何 `.upload-*`、`.replace-*`、`.stage-*` 或 `.stale-*` 残留条目。
