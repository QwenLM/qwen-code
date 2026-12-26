# 工作区自持扩展声明与版本选择

[English](2026-12-09-workspace-extension-declarations.md) | [简体中文](2026-12-09-workspace-extension-declarations.zh-CN.md)

- **状态**：Proposed（PR 1：声明 Schema、解析器与只读选版优先级）
- **日期**：2026-12-09
- **关联 Issue / PR**：[#18896](https://github.com/QwenLM/qwen-code/issues/18896)、[#18526](https://github.com/QwenLM/qwen-code/pull/18526)、[#18339](https://github.com/QwenLM/qwen-code/issues/18339)

## 问题背景与现状

单仓多版本扩展存储（[2026-11-27-multi-version-extension-store.zh-CN.md](2026-11-27-multi-version-extension-store.zh-CN.md)，已随 `#18526` 合入）将不可变的版本化扩展产物统一存放在本机 `<QWEN_HOME>/extension-versions/<name>/<versionSlot>/`，避免了把可执行代码直接放进业务仓库。但目前工作区到版本的绑定关系仍只记录在主机全局的 `<QWEN_HOME>/extension-store/state.json` 中，按规范化绝对路径索引。

这种纯全局引用模型在日常研发流中留下三个实际缺口：

1. **Git Worktree 丢失选版，甚至静默回退**：新建 worktree 后目录绝对路径改变，无法命中 `state.json` 中的 `workspaceOverrides`。若存在全局主安装（如 `v1`）而主 worktree 覆盖安装了 `v2`，新 worktree 会毫无提示地静默回退到 `v1`；若无全局安装，扩展直接不可见。
2. **项目扩展选择不可见、不可移植**：团队成员 clone 仓库后无法看出项目依赖了哪些扩展与精确版本，也无法在另一台机器上复现相同选择。
3. **删除目录后残留主机僵尸引用**：选版绑定未随目录生命周期管理，删除 worktree 后 `state.json` 仍残留旧路径引用，必须手动执行 `qwen extensions prune --missing-workspaces` 清理。

## 目标与范围边界

### 目标

- 允许每个工作区通过 `<workspace>/.qwen/extensions.json` 自持其选用的扩展、精确 `versionKey` 与启停状态，同时继续通过本机 `<QWEN_HOME>/extension-versions/` 共享可执行产物。
- 声明文件严格不包含密钥，只存可跨机器、跨 Git Worktree 复现的来源定位信息、确定性 `versionKey` 与可选的非敏感设置默认值。
- 坚持 fail-closed 信任与禁止自动安装：不可信或未决工作区完全忽略 `.qwen/extensions.json`；打开可信工作区也绝不自动下载或执行缺失扩展。
- 保持严格不回退语义：声明为禁用或本机缺失产物的扩展绝不静默回退到全局主安装。
- 提供显式用户授权的 `qwen extensions sync` 命令安装缺失声明，并校验实际安装产物的 `versionKey` 一致性。
- 通过运行时刷新感知 `<workspace>/.qwen/extensions.json` 变更，同时保证进行中的 Turn 不中途切换资源版本。
- 拆分为两个垂直小 PR 交付，控制单 PR 规模与评审收敛成本。

### 非目标

- 不把可执行扩展产物放进 `<workspace>/.qwen/extensions/`。
- 不把敏感扩展配置或 Git 凭据写入 `<workspace>/.qwen/extensions.json`。
- 不引入自动后台 GC、全局工作区注册表、依赖求解器、SemVer 范围自动升级或独立 lockfile。
- 本阶段不耦合新的 Daemon V2 全局路由或 Ink/OpenTUI/Web Shell 新管理界面。
- 不对既有用户级激活策略和设置存储做全量迁移。

## 架构设计

### 声明文件位置与 Schema

每个工作区持有独立的声明文件 `<workspace>/.qwen/extensions.json`（与 `<workspace>/.mcp.json`、`<workspace>/.qwen/skills/` 对齐）。独立于 `<workspace>/.qwen/settings.json` 可避免将多层合并配置与工作区自持选版混为一谈，也让 `packages/core` 能直接读写声明，而无需反向依赖 `packages/cli` 的设置 Schema。

```json
{
  "version": 1,
  "extensions": {
    "my-ext": {
      "source": {
        "type": "npm",
        "source": "@acme/my-ext",
        "registryUrl": "https://registry.npmjs.org",
        "releaseTag": "2.1.0"
      },
      "versionKey": "npm:https://registry.npmjs.org:my-ext@2.1.0",
      "enabled": true,
      "settings": {
        "API_BASE_URL": "https://api.example.com"
      }
    }
  }
}
```

Schema 规则：

- `version`：固定为 `1`。遇到不认识的更高版本时产生 `invalid_manifest` 诊断，不静默回退。
- `extensions`：以合法扩展名（大小写不敏感唯一）为键的声明映射。
- `source`：严格非敏感白名单，仅允许 `npm`、`github-release`、`git`、`archive-url`、`local` 与 `link`。含凭据、查询字符串或片段的 URL、`snapshot` 安装以及 `credentialPersistence: "stored"` 安装拒绝写入声明，继续保留在本机 `state.json`。允许常规无密码的 SSH `git` 用户名。相对 `link` 和 `local` 路径以工作区根目录解析。
- `versionKey`：采用 `computeVersionKey()` 产出的确定性版本键，但工作区相对链接声明记录 `link:./relative/path`。先基于当前 checkout 解析链接键，再通过 `getExtensionId()` 在 `<QWEN_HOME>/extension-versions/` 中精确定位产物。
- `enabled`：可选布尔值（默认 `true`）。`false` 时在该工作区强制禁用该扩展，且不回退到全局主安装。省略或为 `true` 时，选中的版本槽处于激活状态：manifest 是工作区级权威，会覆盖 store 对本机工作区与用户/全局默认激活的设置。
- `settings`（可选）：扩展声明的非敏感设置，值为字符串。敏感项会被忽略。由低到高依次为用户级扩展设置、声明默认值、本机工作区覆盖。默认值在首次加载资源时生效，重装扩展时保留。

### 选择优先级与安全边界

1. **Fail-Closed 信任门禁**：当 `isWorkspaceTrusted !== true`（含未决信任、`--bare`、`--safe-mode`）时，完全不读取、不应用 `<workspace>/.qwen/extensions.json`。
2. **符号链接边界约束**：读写 `.qwen/extensions.json` 时强制校验 `<workspace>/.qwen` 与 `<workspace>/.qwen/extensions.json` 均解析在规范化工作区根目录内（原子写入开启 `noFollow: true`）。
3. **同名选择优先级（可信工作区）**：
   1. `<workspace>/.qwen/extensions.json` 声明：
      - `enabled === false`：扩展保持禁用，遮蔽全局主安装。
      - `enabled !== false` 且 `<QWEN_HOME>/extension-versions/` 存在匹配产物：直接选中并激活该版本槽（共享产物零重装继承；链接使用各自 checkout 的版本槽）；manifest 的 `enabled` 字段是权威，会覆盖 store 对本机工作区与用户/全局默认激活的设置。
      - `enabled !== false` 且本机无匹配产物：进入 `missing` 诊断状态（提示执行 `qwen extensions sync` 安装），同样遮蔽全局主安装，绝不静默回退。
   2. 本机 `state.json` 的 `workspaceOverrides`（兼容 `#18526` 既有本机覆盖、`--local-only` 及带私有凭据的工作区安装）。
   3. 全局主安装（`<QWEN_HOME>/extensions/<name>/`）。

### 写路径、显式同步与 Prune 生命周期

- **写入顺序与失败保护（PR 2）**：`qwen extensions install <source> --scope workspace` 与 `link --scope workspace` 先准备或复用本机共享产物，再原子写入 `<workspace>/.qwen/extensions.json`（不再往全局 `state.json` 写入 `workspaceOverrides[ws]`）。若声明文件写入失败，保留原声明不受影响，未使用的产物安全留在缓存目录。回滚仅恢复安装工作区原有的本机选版及技能覆盖，保留其他工作区的并发写入，并跳过安装后已移除或替换的版本槽。提供 `--local-only` 标志以便仅写本机 `state.json`。
- **工作区启停与卸载（PR 2）**：扩展由 `.qwen/extensions.json` 持有时，`enable` / `disable` 更新其 `enabled` 字段，`uninstall --scope workspace` 移除对应声明条目，但不删除本机共享产物。
- **显式同步（PR 2）**：`qwen extensions sync` 要求 `isTrusted === true`，对每个 `missing` 声明走标准授权安装流程，并校验安装后算出的 `versionKey` / `extensionId` 与声明一致。
- **显式清理（PR 2）**：`qwen extensions prune` 保持手动触发，同时保护 `state.json` 的 `workspaceOverrides` 与当前工作区 `.qwen/extensions.json` 引用的版本槽。基于引用的声明持有槽回收已退役：由于没有全局工作区注册表，`prune` 无法枚举所有可能引用某个声明持有槽的工作区，因此不再基于不完整的引用信息回收声明持有槽。声明持有槽的回收推迟到后续引入全局引用索引的设计。
- **热刷新与 Turn 内锁定（PR 2）**：`ExtensionFileWatcher` 监听 `<workspace>/.qwen/extensions.json`（`followSymlinks: false`），文件变更时标记 `ExtensionRefreshState` 过期，直接复用现有 Turn 边界刷新锁定机制。
- **Serve 回读与就绪状态（PR 2）**：Serve 回读的生效状态和 Core 一致，并独立于 store generation 跟踪工作区声明版本。刷新期间发生的声明编辑不能被误报为已生效。

### Serve 版本化安装后续工作

`POST /extensions/install` 的工作区请求可以显式选择版本槽。安装只作用于指定的受信工作区并返回解析后的产物身份；未显式选择的已有请求保持原行为。

安装操作只直接协调目标 runtime。Serve 后台仍会定期检查共享 store 的 generation，其他 runtime 仍可能在正常的 Turn 边界刷新。

共享 store 租约变更需要分别验证复用已缓存槽和新增未缓存槽。工作区 A 正在执行 Turn 时，工作区 B 的这两种操作都不能改变 A 已选择的资源。声明持有的安装成功后不能留下本机工作区覆盖，除非 Turn 租约阻塞了采用（此时保留临时覆盖，由下一次刷新清除）；安装被拒绝时应保留 B 原有声明。

## 垂直分 PR 交付计划

1. **PR 1 — 双语设计文档 + 声明解析模块 + 只读选版优先级（`packages/core`）**：
   - 新增中英文设计文档、`workspace-extension-manifest.ts`（Schema 校验、防 symlink 逃逸读写、确定性 ID 推导），并将只读声明选版、`missing`/`invalid_manifest` 诊断与来源指纹接入 `ExtensionManager`。
2. **PR 2 — 声明生命周期、Serve 回读与 Turn 边界刷新（`packages/core` + `packages/cli`）**：
   - 将 CLI 工作区写入接入 `.qwen/extensions.json`，提供显式同步与诊断，防止声明持有槽被回收，并让 Serve 回读和 Turn 边界刷新遵循声明。

后续工作：Serve 版本化安装入口和共享产物写入租约变更需单独做 DataAgent 验收，分别覆盖另一个工作区的 Turn 进行中时绑定已缓存版本和写入新产物。可选的非敏感项目默认值已在本 PR 交付，并在现有 CLI 设置列表与 ACP 设置回读中按相同优先级（用户设置、声明默认值、本机工作区覆盖）呈现。

## 约束与风险

- **缓存累积**：声明驱动的工作区选择不再向全局写路径引用后，未被引用的版本产物会在本机缓存中累积；`qwen extensions prune` 不会回收声明持有槽，这些槽的回收推迟到后续引入全局引用索引的设计。缓存淘汰与凭据回收策略留待后续独立设计。
- **跨机相对路径 `link`**：相对链接声明（如 `./tools/my-ext`）保留可移植定位键，每个 checkout 同步自己的链接目录，不复用另一 checkout 的符号链接。绝对路径 `link` 仍与本机绑定。
- **损坏声明文件**：JSON 语法错误或不支持的 Schema 版本会输出 `invalid_manifest` 诊断，不会导致启动崩溃或绕过安全边界。

## 验证计划与验收标准

1. **Worktree 无全局注册自动继承**：在主机 `<QWEN_HOME>/extension-versions/` 已有 `foo@2.0.0` 时，在第二个工作区目录（`state.json` 中无该路径绑定）放置 `.qwen/extensions.json`，确认自动选中并激活 `foo@2.0.0` 覆盖全局 `foo@1.0.0`。
2. **禁用或缺失不回退**：在 `.qwen/extensions.json` 中设置 `enabled: false` 或指向本机不存在的 `versionKey`，确认遮蔽全局 `foo@1.0.0` 且缺失场景输出可操作的 `missing` 诊断。
3. **Fail-Closed 信任与符号链接防逃逸**：不可信工作区完全忽略 `.qwen/extensions.json`；指向工作区外的符号链接被拒绝。
4. **变更指纹感知**：修改 `<workspace>/.qwen/extensions.json` 后 `refreshCacheIfSourcesChanged()` 返回变更并重新加载选版。
5. **PR 2 验收**：显式 `qwen extensions sync` 经用户确认并校验 `versionKey` 后安装缺失声明；声明写入失败保留原选版；Serve 回读和 Core 一致，不会把尚未加载的声明版本标记为已生效；文件监听触发的刷新在 Turn 边界生效，不干扰进行中的 Turn。
6. **非敏感设置默认值**：声明的非敏感值优先于用户级设置，但低于本机工作区覆盖；声明中 `sensitive: true` 项的值永不生效。
