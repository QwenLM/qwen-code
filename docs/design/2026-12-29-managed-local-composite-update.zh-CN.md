# Managed Local 组件联合升级

[English](2026-12-29-managed-local-composite-update.md) | [简体中文](2026-12-29-managed-local-composite-update.zh-CN.md)

## 问题与范围

只升级 CLI 时，新 CLI 可能缺少所需的新版服务端 JAR、兼容的 Java 运行时或旧安装无法提供的 Web Shell 资源，导致本地 Managed 服务无法启动。两种模式 `qwen serve --managed` 与 `qwen serve --managed --managed-only` 都应在激活前暂存并校验全部运行时输入，再由用户单独确认重启。外部 `--managed-web-config` 网关、固定版本 npm 启动器、不支持的运行时，以及数据目录或显式运行时与 Managed 安装重叠的实例，仍保留现有手动限制或拒绝自动准备。

## 设计决策

- 标有 `managedLocal: true` 的完整 Managed Node 独立包优先使用 `SHA256SUMS` 中列出的专用 `qwen-code-managed-local-<target>.tar.gz`。仅当该条目不存在时，才用已校验的普通 Node 包、目标固定的服务端 JAR 和现有 Java 21 JRE 副本组装，将暂存后的 manifest 标为 `managedLocal: true`，并实际执行复制的 Java 验证其为 Java 21。任何校验失败都不回退到其他归档或不完整的组装结果。暂存目录使用同级的 `.qwen-code-update-*`，以便激活时在同一文件系统原子替换；激活持 `.qwen-update.lock`，核对暂存与已安装目录身份，并且对 Node 与 Managed 独立更新都统一轮换匹配的 `.old` 备份、把无法识别的 `.old` 移到唯一的 `.qwen-backup-*/bundle` 目录并通过 stderr 警告而不删除，并把旧包保留为 `.old`。缺少 `target` 字段的旧 Node manifest 备份在匹配时默认使用当前平台；Managed 备份仍要求完整的 managed 身份。
- 生成的 CLI 包 manifest 携带准确的目标运行时元数据：必填的 `managedRuntimeVersion` 和可选的 `managedRuntimeServerSha256`，来源于发布时固定的 `packages/serve/src/managed-runtime-manifest.json`。准备流程先暂存 CLI 归档或 npm 包但不激活，读取该元数据，再在运行时来源为已安装或显式时准备并校验运行时缓存；两者都就绪后才进入激活。该顺序保证复用旧 Managed runtime 版本的发布仍然可用，因为运行时目录、JAR 资源和校验值均以固定的运行时版本而不是 CLI 版本为键，同时在激活前仍会再次校验运行时。
- 依赖版本缓存中内置 JRE 的独立 CLI 安装会把当前 JRE 复制到目标运行时版本，而不是下载或要求系统 Java。发布缓存目录前校验运行时、协议、平台、JAR 摘要和 Java 21 实际执行，并在激活前再次核对。
- 符合条件的显式 `QWEN_MANAGED_LOCAL_RUNTIME_DIR` 只有在用户明确授权后才能接管：已认证的准备请求必须且只能包含 `{ "adoptRuntime": true }`，授权前状态返回 `canAdoptRuntime: true` 与 `canInstall: false`。准备阶段使用来源的内置 Java 21 JRE 或已验证的系统 Java 21，把目标运行时暂存并校验到 Qwen 全局版本缓存，此时不创建标记。激活时写入或原子重绑私有 `0600` 的 `.adopted-runtime` 标记，将该缓存绑定到解析后的原绝对路径；更改 `QWEN_MANAGED_LOCAL_RUNTIME_DIR` 需要重新授权并重绑标记，而激活或重启交接失败会删除新建标记或恢复原绑定（独立安装基础回滚失败时会保留已提交标记，使其仍与仍处于激活状态的新安装一致；已激活的 npm 目标同样保留标记）。运维原目录绝不会被修改。即使新 CLI 复用同一运行时版本，带标记的缓存在冷启动时仍会被复用。固定版本启动器、相对或带符号链接的显式路径、非当前用户所有或允许组/其他用户写入的运行时目录，以及与独立安装或其 `.old`/`.failed` 备份重叠的路径仍保持手动。
- Web Shell 把授权与重启保留为两个独立用户动作：“授权并准备更新”仅在用户确认后发送接管标记，重启仍需再次点击。Managed npm 更新还通过 `QWEN_CODE_MANAGED_NPM_PIN` 为 `execve` 交接固定已验证的目标版本，而不是默默跟随并发激活的更新版本。显式接管还要求目标 CLI 包具备 `managedRuntimeAdoption: 1` 能力，并在激活时再次核对。

## 限制与失败处理

- 独立安装的重启交接仅在 `.qwen-update.lock` 下核对 `recoveryStamp`（进程 PID、暂存身份和原身份三者的 SHA-256）一致且两个目录身份均未变化时恢复旧安装。`execve` 成功后，交接携带绑定 PID 的一次性标记及可选的接管标记回滚元数据；如果在打开状态目录前 Managed 运行时或 Web Shell 预检失败，进程会记录原始预检错误，只恢复一次旧独立安装，把接管标记回滚到先前状态，把失败包保留在确定性的同级 `<install>.failed` 路径并打印其路径，并沿用继承的进程启动时间重新拉起旧的 PATH 包装器或归档启动脚本，若包装器缺失或仍指向已移除的启动脚本而不可用，则创建或修复标准的无启动脚本包装器，仅在包装器无法创建时才退回内置 Node 入口。如果其他进程在恢复前更改了接管标记，则保留该标记不动，恢复后的旧安装仍通过其自身显式运行时路径启动。恢复路径不信任任意环境路径，且在状态目录可能已经打开时拒绝重试。
- 打开状态目录后可能已执行 H2 或其他数据库迁移，因此绝不自动降级。替换进程在进入预检前退出、启用 `--reset-local-storage` 或外部网关时都不尝试恢复。Managed npm 更新不提供独立安装目录回滚，只依赖已验证的运行时缓存和固定的交接版本；已激活的 npm 目标在重启失败时会保留已提交的接管标记，因为其活跃版本不会回滚，而预检前失败可能需要手动恢复。
- Node 与 Managed 独立激活阶段都会把无效或无关的 `.old` 路径移入唯一的 `.qwen-backup-*/bundle` 目录，通过 stderr 警告且不删除，使其不会永久阻断后续更新；恢复流程会保留缺少 `target` 字段的旧 `.failed` 目录。Managed 数据目录或显式运行时与独立安装或其 `.old`/`.failed` 备份在任一方向重叠都会阻止自动更新。现有所有权校验、未固定或开发运行时的隔离、独立归档布局校验及外部网关所有权保持不变。已存在且校验通过的运行时缓存目录会直接复用而不重写其 manifest；若该目标运行时版本先前以系统 Java 安装，内置 JRE 更新仍会复用它并继续要求系统 Java 21。
- 组装路径要求协议 1 且存在匹配的已发布运行时 JAR 资源。后续准备阶段失败可能留下已验证的版本缓存供重试。本机进程验证仅覆盖 macOS ARM64；Windows 和 Linux 仍未实测，Local Managed serve 本身也仅支持原生 macOS/Linux。本次不包含独立 JRE 升级分发、实时 MySQL 迁移验证或 iOS 真机验证。

## 验证与验收

单元测试覆盖两种入口、缺失或畸形授权请求体、复用运行时版本、激活前的运行时与接管复核、专用包与组装包、异常或含链接归档、校验值与 Java 验证失败、无法识别的备份被移开并输出可见警告、旧备份匹配、旧失败目录保留、回滚身份核对以及 Managed npm 版本固定。验收要求 `npm run build`、`npm run typecheck`、`npm run bundle`、聚焦的 CLI、Serve、Web Shell 与 TypeScript SDK 测试、变更文件 lint 与格式检查，以及使用真实 Java 21 与 H2 的本地真实进程验证，覆盖成功升级与预检故障恢复，并保留会话 ID、标题和工作区 ID。评审者可在两种本地模式准备并重启更新，确认被接管的显式运行时目录逐字节未变，并从隔离目标归档中移除 Web Shell 资源，观察在打开状态前只恢复一次旧版本。

## 不在范围与后续工作

- 发布专用完整 `qwen-code-managed-local-<target>.tar.gz` 归档和独立 JRE 更新通道仍属于发布流程工作。
- 迁移或打开状态后的自动回滚、进程过早退出恢复、Managed npm 目录回滚，以及 Windows/Linux/MySQL 或真机验证均为后续工作。
