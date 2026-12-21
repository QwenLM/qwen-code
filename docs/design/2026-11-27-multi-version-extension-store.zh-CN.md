# 单 Store 多版本扩展管理

[English](2026-11-27-multi-version-extension-store.md) | [简体中文](2026-11-27-multi-version-extension-store.zh-CN.md)

- **状态**：Draft（已完成 Core 与 CLI 最小闭环；Daemon V2 / TUI / Web Shell 后续跟进）
- **日期**：2026-11-27
- **关联 Issue**：[#18339](https://github.com/QwenLM/qwen-code/issues/18339)

## 问题背景与现状

在现有 Extension Management V2（[extension-management-v2.md](extension-management-v2.md)）架构下，所有已安装扩展都唯一存放在 `<QWEN_HOME>/extensions/<name>/`，且 `ExtensionStore` 在全局强制校验扩展名（不区分大小写）唯一。传入 `--scope workspace` 只是为这唯一一份产物写入 `defaultActivation: 'disabled'` 及对应工作区的 `enabled` 覆盖策略。

因此，开发者无法在同一台机器的不同工作区里同时运行同名扩展的不同版本或不同本地 `link` 分支，也无法在共享同一版本产物时隔离不同工作区的配置。

`#18339` 早期讨论的方案是把扩展物理装进 `<workspace>/.qwen/extensions/<name>/` 并另建第二套按工作区隔离的事务 Store。虽然形态上与 `.qwen/skills/` 对称，但 Extension 具备可执行能力（MCP 进程、Shell/HTTP Hooks、LSP、JS Workflows、Channels），将可执行产物放入业务 Git 仓库会引入显著的安全与架构复杂度：包括 `git pull` 绕过项目级 Hook/MCP 审批、在工作区内暴露新的 Auto-Mode 自我修改提权面、维护双 Store 事务与跨文件系统 `.extension-tmp/` 暂存、双 generation 同步以及跨 Store 凭证引用计数。

## 目标与非目标

### 目标

- 在单一本机 `ExtensionStore` 下支持同名扩展多版本及多本地 `link` 分支并存，同时保持 `<QWEN_HOME>/extensions/` 根目录整洁。
- 将额外版本产物收进与 `extension-store/` 同盘平级的树状目录 `<QWEN_HOME>/extension-versions/<name>/<versionSlot>/`（无跨盘 `EXDEV`、无第二套 Store、不污染业务仓库）。
- 基于解析后的精确版本定位键计算确定性 64 位小写 hex `extensionId`，使同一真实版本在跨工作区安装时 100% 幂等去重复用。
- 在单 Store 锁事务内强制“单工作区同名互斥”，确保同一工作区同一时刻至多激活一个同名版本，且禁用后绝不回退到其他版本。
- 为共享的不可变版本产物提供按工作区隔离的 `.env` 与 Keychain 存储，不修改共享代码目录。
- 切换版本和工作区卸载时保留版本产物，仅通过显式执行 `qwen extensions prune` 回收无引用槽位。
- 修复扩展安装/卸载命令的文件夹信任检查为 fail-closed（`isTrusted === true`），避免未表态（`undefined`）目录被默认放行。

### 非目标

- 不将可执行扩展产物直接写入 `<workspace>/.qwen/extensions/`（团队项目级声明式推荐清单作为独立后续工作）。
- Daemon V2 路由扩展、TypeScript SDK 增量接口、Ink/OpenTUI 管理弹窗及 Web Shell 前端 UI 留待 Core 与 CLI 契约验证后以独立 PR 跟进。
- 云端托管扩展包体系（`managed-agent-server`）不在本次范围内。

## 架构设计

### 存储布局

```text
<QWEN_HOME>/
├── extensions/                       # 保持不变：全局默认安装（每个扩展最多 1 个目录）
│   ├── extension-enablement.json     # V1 投影（同名多版本时投影主/默认策略）
│   ├── extension-preferences.json
│   └── <name>/
├── extension-versions/               # 平级树状版本库，存放工作区级多版本槽位
│   └── <name>/
│       ├── 2.0.0-a1b2c3d4/           # 版本槽位目录（<标签>-<8位ID>）
│       └── link-feature-e5f6a7b8/
└── extension-store/                  # 唯一事务型 V2 Store（1 把锁、1 份 state.json、1 套 generation）
    ├── lock
    ├── state.json                    # 可选 policy.versionSlot 指向 extension-versions/
    ├── state.previous.json
    ├── staging/ | rollback/ | transactions/
    ├── plugin-data/agent-plugins/<extensionId>/
    └── workspace-env/<extensionId>/<sha256(canonicalWorkspace)>.env
```

全局单版本扩展继续留在 `<QWEN_HOME>/extensions/<name>/`，避免顶层目录膨胀并保持对既有工具与旧版二进制的兼容性。

### 确定性版本键与幂等安装

非私有凭证的多版本安装会计算确定性 `versionKey` 并写入 `.qwen-extension-install.json`：

| 来源类型                        | `versionKey` 计算规则                            | 是否幂等复用   |
| ------------------------------- | ------------------------------------------------ | -------------- |
| `npm`                           | `npm:<registry>:<name>@<resolvedVersion>`        | 是             |
| `github-release`                | `gh-release:<source>:<releaseTag>`               | 是             |
| 公开 `git`                      | `git:<source>:<gitCommit \|\| ref \|\| version>` | 是             |
| 本地 `link`                     | `link:<canonicalTargetPath>`                     | 是             |
| `local` / `archive-url`         | `content:<name>:<directoryContentSha256>`        | 是             |
| `snapshot` / `stored` HTTPS Git | 不设 `versionKey`（沿用随机 `installId`）        | 刻意隔离不共享 |

npm 和内容键中的清单名称，以及 Git 和 GitHub Release 键中的来源，统一转为小写。未指定 npm registry 时使用 `default`，并移除 registry 的尾部斜杠。市场插件的 npm、Git、GitHub Release 和内容键末尾追加 `:plugin:<pluginName>`。在 macOS 和 Windows 上，链接键中的规范化目标路径也转为小写。

市场条目从嵌套来源取得代码时，版本键包含所取内容的摘要。嵌套内容变化时，外层发布标签或提交可能保持不变。

版本化安装的 64 位 hex `extensionId` 由 `sha256("v2:" + baseId + ":" + versionKey)` 生成；本地/归档内容寻址安装省略 `baseId`，使下载路径不会破坏复用。不同工作区安装同一真实版本（例如 `@acme/foo@2.0.0` 或内容完全一致的压缩包）时，会算出完全相同的 `extensionId`；若该产物已在磁盘与 `state.json` 中存在，Store 将幂等复用既有目录并仅更新 `workspaceOverrides`，不产生重复副本。

升级工作区时，使用 `--scope workspace` 安装新版本。全局主安装支持原地更新。版本化链接会继续反映源目录中的修改。

### 单 Store 互斥与双视图

- **工作区选版**：选中的槽位保存该扩展在当前工作区唯一的版本绑定。停用会保留绑定，主安装继续被遮盖。移除绑定后，主安装按自己的启停规则生效。
- **生效视图与管理视图**：`getLoadedExtensions()` 在当前工作区为每个扩展名最多返回一条，优先返回选中的槽位。`getAllLoadedExtensions()` 向 CLI 管理命令提供所有已安装版本。

### 按 Workspace 隔离配置

由于多个工作区可能共享 `extension-versions/<name>/<slot>/` 下的同一份不可变代码产物，版本化扩展的安装提示和工作区设置使用 `<QWEN_HOME>/extension-store/workspace-env/<extensionId>/<sha256(canonicalWorkspace)>.env`，敏感配置收拢到按版本槽位命名的单一 Keychain Service（`Qwen Code Extensions <name> <extensionId> workspace`）并以 `<sha256(canonicalWorkspace)>:<envVar>` 作为键名：卸载单个工作区只删对应前缀，回收槽位时直接清空整个 Service。工作区复用既有产物时，可在安装过程中填写自己尚未设置的配置。

复制版本化产物时会跳过源目录根部的设置文件和安装元数据。对内容寻址的来源，如果安装会复制符号链接指向的内容，就将这些内容纳入摘要。

版本化安装的非敏感用户级配置存放在 `extension-store/user-settings/<name>/.env`，并在同名扩展的不同来源之间共享。敏感值使用按已解析安装来源稳定（即去掉版本键后的扩展稳定 ID）、而非按版本 ID 变化的 Keychain 命名空间：解析为不同产物的同名扩展相互隔离各自的密钥，解析为相同产物并去重复用的等价扩展共享其用户设置（含密钥），且不会再次提示。切换、卸载或回收版本槽位会保留用户级配置。工作区级配置仍优先于用户级配置，并按版本与工作区隔离。安装只询问两层配置中都缺失的值。全局主安装保留既有配置存储方式。

在受信任的工作区，运行时会把当前选中版本声明的配置传给它的 MCP 服务器。配置值只保存在对应的服务器配置中，不进入进程全局环境或扩展目录视图。

CLI 设置命令对版本槽位使用这套隔离存储。

用户级启用与禁用适用于全局主安装，并保留既有的 home 目录路径规则语义。工作区显式选择的版本优先生效。启用或禁用版本槽位时，请使用工作区作用域。即使工作区运行版本化覆盖，更新命令也会优先选择同名全局主安装。

### 版本保留与显式清理

- **不自动回收**：切换版本或移除最后一个工作区绑定后，共享产物仍保留。工作区卸载只移除该工作区的绑定和配置。全局主安装保留原有卸载行为。
- **显式清理**：`qwen extensions prune [--dry-run] [--missing-workspaces]` 回收完全无引用的版本目录及其私有数据。工作区禁用当前选定的唯一版本时会保留引用，之后仍可重新启用该版本。默认保留缺失路径的引用（防止临时未挂载磁盘误删）；传入 `--missing-workspaces` 可显式清除目录已删除的工作区绑定再回收。

### CLI 接口

- `qwen extensions install <source> --scope workspace`：安装到版本槽位（若完全同版已存在则幂等复用），并仅为当前工作区互斥激活。
- `qwen extensions link <path> --scope workspace`：将本地源码分支链接到当前工作区专属的版本槽位。
- `qwen extensions list [--all]`：默认显示当前工作区的生效视图（当前工作区绑定的各版本，无论启用或禁用，以及未被遮蔽的全局主安装）。`--all` 显示所有已安装的版本、槽位名及绑定的工作区路径。
- `qwen extensions uninstall <name> [--slot <slot|primary>]`：移除当前工作区的版本绑定。可用 `list --all` 显示的精确槽位名（或 `primary` 指定被遮蔽的全局主安装）显式选择目标。版本化产物在最后一个引用移除后仍保留，需通过 `prune` 回收。卸载全局主安装仍会删除其产物。
- `qwen extensions prune [--dry-run] [--missing-workspaces]`：回收无引用的版本槽位（可选先清除已删除工作区的失效绑定）。

## 约束与风险

- **旧版二进制兼容**：旧版二进制忽略 `<QWEN_HOME>/extension-versions/`，继续读写 `<QWEN_HOME>/extensions/` 与 `extension-enablement.json`（同名多版本时按主/默认条目确定性投影）。
- **Daemon 兼容**：现有 Daemon 请求指定工作区激活时，仍安装主副本，并只在该工作区启用。CLI 的工作区安装和链接命令会明确请求版本槽位。
- **目录重命名与临时 Worktree**：重命名后的工作区使用新的路径键，与现有 Folder Trust 和 V2 激活语义一致。旧路径的引用会保留，直到执行 `qwen extensions prune --missing-workspaces` 显式清除。
- **团队共享**：通过 Git 共享项目推荐扩展有意与二进制产物存储解耦，留待后续声明式项目清单方案实现。

## 验证计划与验收标准

1. **多版本并存与互斥**：全局 `foo@1.0.0`（位于 `extensions/foo/`）与工作区 `foo@2.0.0`（位于 `extension-versions/foo/<slot>/`）并存；工作区 A 运行 `1.0.0`、工作区 B 运行 `2.0.0`，在 B 禁用 `2.0.0` 不回退到 `1.0.0`，且 `getLoadedExtensions()` 对每个工作区至多返回 1 份 `foo`。
2. **同版本幂等复用**：在工作区 B 重复安装或在新工作区 C 安装同一份 `foo@2.0.0` 产物时，算出同一 `extensionId`，`extension-versions/foo/` 下仅存 1 份目录，并各自独立激活。
3. **版本保留与显式 `prune`**：工作区 B 从 `2.0.0` 切到 `3.0.0`，或卸载最后一个工作区绑定后，旧产物仍保留。`prune --dry-run` 只预览无引用槽位，显式执行 `prune` 才回收。只要工作区 C 仍有引用，即使 C 暂时被挪走，清理时也保留该版本。
4. **按工作区配置隔离与 `link --scope workspace`**：两个工作区共享 `2.0.0` 时各自读写独立的 `workspace-env/` 文件；两个工作区可同时 `link` 同一扩展的两个本地分支。
5. **扩展命令信任 fail-closed**：未表态（`isTrusted: undefined`）目录在 CLI 扩展安装时被拒绝，不再默认信任。

## 后续工作

- 将多版本管理与版本化安装接入 Daemon V2、TypeScript SDK、Ink/OpenTUI 与 Web Shell。
- 在 `.qwen/settings.json` 中支持项目级声明式扩展推荐清单，提示用户一键确认安装到版本库。
