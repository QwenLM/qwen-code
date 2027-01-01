# Web Shell 内可视化新建、多文件在线编辑 Skill 与来源一键刷新

[English](./web-shell-skill-editor-and-refresh.md) | [简体中文](./web-shell-skill-editor-and-refresh.zh-CN.md)

## 状态

已在分支 `feat/multica-3-skills-inline-editor-refresh` 实现。

## 动机

此前 Web Shell 已支持 Skill 的列表浏览、启停开关、上传安装（GitHub URL / 本地目录 / ZIP）与删除，但用户仍需离开 Web Shell 才能从零创建新 Skill、查看或编辑 `SKILL.md` 及附属脚本/文档（如 `scripts/`、`references/`），或为从 GitHub 安装的 Skill 拉取上游更新。

本设计补齐以下三项能力：

1. Daemon 服务端新增 workspace-scoped 与 singular-global 的 Skill 多文件树查看、安全在线编辑/删除、模板新建 Skill 以及 GitHub 来源一键刷新接口。
2. SDK 层提供强类型客户端 `DaemonSkillFilesClient`（挂载于 `DaemonClient` 与 `WorkspaceDaemonClient`），并通过 `workspace_skill_files` capability 进行版本协商。
3. Web Shell 的 Skills 管理页内嵌多文件树浏览器与在线文本编辑器、新建 Skill 弹窗与刷新来源弹窗，同时不给 Skill 列表网格增加任何常驻占屏元素。

## 架构与路由归属分类

所有新增接口均挂载于现有懒加载 Skill 配置路由组下，并通过 `workspace_skill_files` capability 对外声明（条件同 `workspaceRuntimeAvailable === true`，在 execution sandbox 中抑制，capability parity 标记为 `NO_MANAGED_EQUIVALENT`）。

| 路由                                                             | Ownership 分类                            | 作用域 / 权限               | 说明                                                                                                                                         |
| ---------------------------------------------------------------- | ----------------------------------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /workspace/config/skills/:name/files`                       | `legacy-primary`                          | 只读文件树与来源元数据      | 遵循 primary workspace 信任状态；支持 `?level=` 消歧同名 Skill；响应头带 `Cache-Control: no-store`。                                         |
| `GET /workspace/config/skills/:name/file`                        | `legacy-primary`                          | 只读 UTF-8 文件内容         | 查询参数 `?path=&level=`；拒绝二进制（`415`）与超过 `1 MiB`（`413`）的文件。                                                                 |
| `POST /workspace/config/skills/create`                           | `legacy-primary`（singular global owner） | 仅允许 `scope: 'global'`    | 传 `scope: 'workspace'` 返回 `400 workspace_scope_requires_qualified_workspace`；受 strict mutation gate、路径互斥锁与 generation 守卫保护。 |
| `PUT /workspace/config/skills/:name/file`                        | `legacy-primary`（singular global owner） | 仅允许 `scope: 'global'`    | 创建或更新可写用户级 Skill 内文件；写入 `SKILL.md` 时校验 frontmatter 并触发运行时同步。                                                     |
| `DELETE /workspace/config/skills/:name/file`                     | `legacy-primary`（singular global owner） | 仅允许 `scope: 'global'`    | 删除附属文件（`?scope=global&path=...`），禁止删除 `SKILL.md`，自动清理空父目录。                                                            |
| `POST /workspace/config/skills/:name/refresh-source`             | `legacy-primary`（singular global owner） | 仅允许 `scope: 'global'`    | 读取 `.qwen-skill-source.json` 并使用 primary 环境 token 刷新 GitHub 来源，返回文件变更摘要。                                                |
| `GET /workspaces/:workspace/config/skills/:name/files`           | `selected-runtime`                        | 只读文件树与来源元数据      | 通过 `resolveWorkspaceRuntimeFromParam` 解析，绝不回退到 primary runtime。                                                                   |
| `GET /workspaces/:workspace/config/skills/:name/file`            | `selected-runtime`                        | 只读 UTF-8 文件内容         | 通过 `resolveWorkspaceRuntimeFromParam` 解析，遵循所选工作区信任状态。                                                                       |
| `POST /workspaces/:workspace/config/skills/create`               | `selected-runtime`                        | 仅允许 `scope: 'workspace'` | 传 `scope: 'global'` 返回 `400 global_scope_requires_singular_owner`；要求 trusted runtime + coordinator + generation 守卫 + 路径互斥锁。    |
| `PUT /workspaces/:workspace/config/skills/:name/file`            | `selected-runtime`                        | 仅允许 `scope: 'workspace'` | 要求 trusted runtime + coordinator + generation 守卫 + 路径互斥锁。                                                                          |
| `DELETE /workspaces/:workspace/config/skills/:name/file`         | `selected-runtime`                        | 仅允许 `scope: 'workspace'` | 要求 trusted runtime + coordinator + generation 守卫 + 路径互斥锁。                                                                          |
| `POST /workspaces/:workspace/config/skills/:name/refresh-source` | `selected-runtime`                        | 仅允许 `scope: 'workspace'` | 委托所选工作区自身的 `runtime.workspaceService.installWorkspaceSkill`（使用该工作区自己的 `skillInstallEnv`）。                              |

### Selected-Runtime 路由的失败语义

所有 `/workspaces/:workspace/config/skills/...` 路由均通过 `resolveWorkspaceRuntimeFromParam` 严格隔离；写路由还必须通过 `requireTrustedWorkspaceRuntime`：

- 未知或非法 `:workspace` 选择器：返回 `400`（`workspace_mismatch`）。
- 处于 bootstrapping、draining 或 removed 状态的工作区：按既定 runtime-unavailable 语义返回 `409` / `503`，绝不回退到 primary runtime。
- 未受信任工作区：
  - 读路由（`GET .../files`、`GET .../file`）仅可见未信任 safe-mode 视图（仅 bundled Skill，不暴露项目级 Skill）。
  - 写路由（`POST .../create`、`PUT .../file`、`DELETE .../file`、`POST .../refresh-source`）一律闭环拒绝并返回 `403 untrusted_workspace`。

## 安全与校验边界

1. **只读 Skill 写入保护**：
   - `bundled` 与 `extension` 级 Skill 始终标记为 `writable: false`，允许在线只读浏览。
   - 对 `bundled` 或 `extension` 级 Skill 发起的任何写入、删除或刷新请求均返回 `403 skill_read_only`。
   - 若用户级或项目级 Skill 目录/清单本身是 symlink 或位于 `SkillManager.getSkillsBaseDirs(level)` 之外，同样降级为只读并在写入时返回 `403 unsafe_skill_path`。
2. **路径穿越与 Symlink 逃逸防护**：
   - 相对路径校验拒绝空路径、控制字符、反斜杠、前导 `/`、Windows 盘符、`.` / `..` 段、深度 `> 16`、长度 `> 512` 及保留名（`.git`、`__MACOSX`、`.DS_Store`、`._*`、`.qwen-edit-*`、`.qwen-skill-source.json`）。
   - 读、写、建目录、删文件均逐级执行 `lstat` 拒绝 symlink 与非目录父节点，并通过 `realpath` 校验目标严格位于已解析的 Skill 根目录之内。
   - Linux 通过已打开的目录句柄执行相对路径删除。macOS 使用短时子进程，将工作目录固定到目标父目录，核对文件身份后只删除单个条目。运行环境无法完成这些操作时，删除失败。创建回滚仅清理身份与暂存时一致的清单和目录。
   - 目录递归扫描跳过 symlink 与特殊文件。
3. **文件大小、数量与二进制限制**：
   - 单文件在线编辑上限：`1 MiB`（`413 skill_file_too_large`）。
   - Skill 在线编辑总大小上限：`16 MiB`（`413 skill_package_too_large`）。
   - 可编辑 Skill 文件树最大文件数：`4096`（`400 skill_too_many_files`），与归档安装器上限对齐。
   - 检测到 NUL 字节或非法 UTF-8 的二进制文件拒绝在线读写，返回 `415 skill_file_binary`。
4. **Manifest Frontmatter 完整性**：
   - 写入 `SKILL.md` 时复用 `SkillManager.parseSkillContent` 完整校验 YAML frontmatter，并强制要求 `parsed.name === skill.name`（不合法返回 `400 invalid_skill_manifest` / `400 skill_name_mismatch`）。
   - 禁止删除 `SKILL.md`（返回 `400 cannot_delete_skill_manifest`）。
   - 文件写入采用同目录临时文件 + `fs.rename` 原子替换，防止半写损坏。
5. **新建 Skill 冲突校验**：
   - 校验 ASCII 合法名称（复用 `validateWorkspaceSkillName` 并拒绝安装产物名），要求非空描述（使用 `JSON.stringify` 安全序列化为 YAML 双引号标量），通过 `SkillManager.parseSkillContent` 预校验生成的 `SKILL.md`，大小写不敏感查重冲突返回 `409 skill_already_exists`，并通过 staging 目录 rename 原子创建。

## 来源元数据与刷新机制

- 当 `installWorkspaceSkill` 以 `source.type === 'github'` 安装 Skill 时，先清除外部包内可能伪造的 `.qwen-skill-source.json`，再写入由 Daemon 生成的来源元数据：
  ```json
  {
    "type": "github",
    "url": "https://github.com/owner/repo/blob/main/skills/my-skill/SKILL.md",
    "installedAt": "2026-12-22T00:00:00.000Z",
    "refreshedAt": "2026-12-22T01:00:00.000Z"
  }
  ```
- 对同一规范化 GitHub URL 重新安装或刷新时保留原 `installedAt` 并更新 `refreshedAt`。
- `.qwen-skill-source.json` 不会出现在可编辑文件树中，也禁止通过普通文件接口读写或删除；而是作为结构化 `source` 字段随 `GET .../files` 返回。
- `refreshWorkspaceSkillFromSource` 先用 `resolveGitHubSkill` 复核来源 URL，对刷新前文件集计算 SHA-256 哈希快照，复用 `installWorkspaceSkill` 的原子 staging/backup/回滚流水线下载与校验最新文件，再计算刷新后哈希并返回 `{ added, updated, removed, unchanged }` 变更摘要。

## SDK 设计

- `packages/sdk-typescript/src/daemon/skill-files-types.ts` 定义全部协议类型（并在 `types.ts`、`daemon/index.ts` 与 `src/index.ts` 中重新导出）。
- `packages/sdk-typescript/src/daemon/skill-files.ts` 提供 `createDaemonSkillFilesClient` 与 `DaemonSkillFilesClient`（包含 `listFiles`、`readFile`、`create`、`writeFile`、`deleteFile`、`refreshFromSource`）。
- `DaemonClient.workspaceConfigSkillFiles()`（指向 `/workspace/config/skills`）与 `WorkspaceDaemonClient.workspaceConfigSkillFiles()`（指向 `/workspaces/:workspace/config/skills`）对外提供对称调用入口，且避免膨胀 `DaemonClient.ts`。

## Web Shell UI 设计

- **列表页（`SkillsManagerPage.tsx`）**：仅当 `workspace_skill_manage` 与 `workspace_skill_files` 均可用时，在现有「上传技能」按钮旁增加紧凑的「新建技能」次按钮，列表卡片网格保持零额外占屏。
- **新建 Skill 弹窗（`SkillCreateDialog.tsx`）**：全部使用共享 `Dialog`、`Select`、`Input`、`Textarea`、`Button`、`Alert`、`Spinner` 原语（自动兼容 `useWebShellPortalRoot()` 与 `React.forwardRef`）。创建成功后刷新列表并自动进入新建 Skill 详情页。
- **详情页多文件树与在线编辑器（`SkillFilesEditor.tsx` + `SkillFileTree.tsx`）**：
  - 嵌套文件树（`SKILL.md` 置顶、可折叠目录、未保存圆点标记、可写模式附属文件删除按钮）。
  - 等宽文本编辑器，支持保存（`Cmd/Ctrl+S`）、放弃修改、新建附属文件、删除附属文件（带 `AlertDialog` 二次确认）、行内 frontmatter/保存错误提示、只读 Skill 锁定徽章，以及二进制/超 `1 MiB` 文件友好提示。
  - 新建文件使用 create-only（`createOnly`）写入：并发已创建的路径返回冲突并刷新文件树，绝不会用空内容覆盖。
  - 未保存离开保护：切换文件、新建文件、返回列表/关闭页面、应用级侧栏切换（含再次点击 Plugins 入口重置内嵌管理页）、命令面板操作、工作区菜单管理入口、新建/独立会话创建与切换、全页视图与分栏视图、浏览器历史前进/后退（`popstate`）均先经共享导航守卫弹出 `AlertDialog` 确认，并绑定浏览器 `beforeunload` 提醒。守卫把导航状态重置延后到用户确认丢弃之后；选择继续编辑会保留草稿与内嵌详情。
  - 浏览器前进或后退时，先回到原历史条目再弹出确认框。用户确认后，按原方向和距离重放跳转。优先使用浏览器提供的条目索引，在旧浏览器中由 Web Shell 记录自己的条目位置。
  - 移动会话完成后，在跟随会话跳转前重新核对编辑器和草稿版本是否仍与用户确认丢弃时一致。
- **来源刷新弹窗（`SkillRefreshDialog.tsx`）**：仅对可写且存在已记录 GitHub `source` 元数据的 Skill 在详情页头部展示「从来源刷新」按钮；展示来源地址、上次更新时间、未保存编辑提醒，以及刷新完成后的新增/更新/移除/未变更摘要。工具审批期间暂时隐藏弹窗。返回时若请求尚未完成，先恢复弹窗，防止新输入被覆盖。
- **多语言本地化**：全部新增文案同步补齐 Web Shell 6 种语言（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`、`ja`）。

## 验收标准

1. `bundled` 与 `extension` Skill 支持文件树与内容只读查看，但任何写/删/刷新请求均返回 `403 skill_read_only`。
2. Symlink 逃逸、`..` 路径穿越、绝对路径、篡改 `.qwen-skill-source.json`、删除 `SKILL.md`、非法 `SKILL.md` frontmatter、名称失配与超限文件均被服务端拦截。
3. Workspace-qualified 路由严格绑定所选工作区运行时，在 unknown / untrusted / bootstrapping / draining / removed 状态下按既定语义失败且绝不回退 primary runtime。
4. 新建 Skill 生成标准 `SKILL.md` 模板，重名冲突返回 `409`，并在创建成功后自动进入新 Skill 编辑器。
5. GitHub 安装写入 `.qwen-skill-source.json`；一键刷新原子更新文件并准确返回 `added`/`updated`/`removed`/`unchanged` 摘要，失败时原文件保持无损。
6. 编辑器存在未保存修改时，切换文件或离开详情页均会触发二次确认，避免静默丢失用户输入。
