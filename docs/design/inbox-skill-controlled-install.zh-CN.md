# Inbox：学习沉淀 SKILL.md 草稿的受控工作区安装与回滚（#22553）

[English](inbox-skill-controlled-install.md) | [简体中文](inbox-skill-controlled-install.zh-CN.md)

## 问题与范围

`docs/design/inbox-skill-draft.zh-CN.md` 已支持从已确认的生效工作区经验派生只读 `SKILL.md` 预览与下载，但用户仍需手动将文件复制到 `.qwen/skills/` 并手动删除回滚。本切片补齐“经验沉淀 → 审阅草稿 → 显式确认安装到当前工作区 → 状态/漂移核验 → 一键安全卸载回滚”的受控闭环：

- 服务端单一权威渲染、敏感文本/证据 ID 拦截与 SHA-256 指纹计算。
- 严格由用户显式二次确认触发安装到 `<workspaceCwd>/.qwen/skills/<managed-slug>/SKILL.md`，并写入受管清单（`.inbox-managed.json`）。
- 实时查询受管 skill 状态（已安装、源经验已更新、外部漂移、被拦截、源经验停用/已删除），并支持绝不触碰用户手写 skill 的一键安全卸载与回滚。

明确不在范围：静默或自动安装、向 SSH 或内部/未信任工作区写入、授予额外工具或钩子权限，以及在关闭学习或撤销工作区授权时默默替用户删除已安装文件。

## 设计

### 1. 服务端单一权威渲染与安全拦截

`packages/serve/src/inbox/skill-draft-service.ts` 是可安装 `SKILL.md` 内容的唯一权威来源。安装接口绝不接收客户端传入的 Markdown 内容或目标路径，仅接收 `{ workspaceId, experienceId, confirmed: true, expectedFingerprint? }`。

- 确定性受管目录名：`inbox-<event-slug>-<sha256(experienceId)[0..11]>`，严格校验匹配 `/^inbox-[a-z0-9]+(?:-[a-z0-9]+)*-[a-f0-9]{12}$/`（长度 `<= 64`）。原始 `experienceId` 绝不直接拼接进文件系统路径。
- 首次安装确定目录名。即使事件类型发生变化，预览和更新也复用同一工作区、同一经验下最新的有效清单所指向的目录。已有的其他重复安装仍可逐个查看和回滚。
- YAML frontmatter 仅包含从 `eventKinds`/`prSignals` 推导的 `name` 与 `description`，绝不生成 `allowedTools`、`hooks`、`mcp`、`model`、`paths` 等权限或钩子字段，也绝不把自由文本插值进 frontmatter。
- 敏感内容拦截采用 fail-closed，对原始文本及去除格式控制字符/归一化后的文本同时扫描（防止零宽字符拆分绕过）：
  - `title` 或 `guidance` 命中任意 `evidenceEpisodeIds` 子串 → 拦截（`evidence_id`）。
  - PEM 私钥、`Authorization`/`Cookie`/`X-API-Key`/`X-Auth-Token` 头、`Bearer`/`Basic`/`QQBot` 凭证、URL 内嵌账密、Slack Webhook、URL Query 秘钥参数、常见服务商 Token 前缀（`ghp_`、`github_pat_`、`glpat-`、`npm_`、`AKIA`/`ASIA`、`AIza`、`sk-`、`xox*`、JWT）及敏感环境变量/键值赋值 → 拦截（`sensitive_text`）。
  - 控制字符或无效 frontmatter → 拦截（`invalid_content`）。
- 内容指纹：服务端渲染出的 `SKILL.md` 的 64 位小写 hex SHA-256。若请求携带 `expectedFingerprint` 且与服务端重算结果不一致，直接 `409`（`fingerprint_mismatch`）拒绝，要求用户重新审阅确认。

### 2. 工作区边界、文件安全与防误删回滚

- **工作区准入**：每次查询、安装、卸载均实时复核有效配置授权（`workspaceIds`）与本地运行时状态（`trusted`、`!generationGuard?.closed`、非内部工作区、非 SSH 工作区）。未授权、未信任、已关闭、SSH 或内部工作区统一返回 `403`，不访问磁盘、不泄露存在性、绝不回退到 primary runtime。
- **防符号链接逃逸与原子写入**：
  - 对 `.qwen`、`.qwen/skills`、`<managed-slug>` 逐级执行 `lstatSync`（拒绝任何 symlink）并核验 `realpathSync` 严格包含于 `realpathSync(workspaceCwd)` 内部。
  - 文件读取统一经由 `openSyncNoFollow(..., { nonBlocking: true })` 并以 `fstatSync` 校验为普通文件且不超大小上限。
  - 文件写入统一使用 `atomicWriteFileSync(..., { mode: 0o644, noFollow: true, assertCanCommit })`，提交前再次核验父目录边界与非 symlink 目标。
- **受管清单（`.inbox-managed.json`）**：记录 `{ schemaVersion: 1, managedBy: 'qwen-inbox-learning', workspaceId, experienceId, slug, contentSha256, installedAt }`。
- **绝不覆盖非受管目录**：若目标 `<managed-slug>` 已存在但缺少匹配的合法受管清单、归属其他 `workspaceId`/`experienceId`、包含额外非受管条目或磁盘 `SKILL.md` 已被外部修改，安装一律 `409` fail-closed 拒绝。
- **安全卸载与回滚**：
  - 绝不使用递归删除（`rm -rf`）。仅按序逐个 `unlinkSync` 经核验的普通文件 `SKILL.md`，再 `unlinkSync` `.inbox-managed.json`，最后用 `rmdirSync` 删除空目录。先删 `SKILL.md` 再删清单，确保任一步异常也不会产生丢失受管标记的半残目录。
  - 若目标目录缺少合法受管清单（`not_inbox_managed`），或包含除 `SKILL.md` 与 `.inbox-managed.json` 之外的额外文件/子目录/symlink（`unexpected_files` / `symlink_rejected`），即使传入 `force: true` 也一律 `409` fail-closed 拒绝，防止丢失用户数据。
  - 文件被外部修改或删除后，必须显式确认强制回滚。普通卸载遇到漂移时返回 `409 skill_drifted`。若传入 `expectedContentSha256`，必须与清单摘要匹配。
  - 强制回滚必须同时传入 `expectedContentSha256` 和 `expectedActualSha256`。后者记录审阅时磁盘上的文件摘要，文件缺失时为 `null`。若文件内容或存在状态发生变化，服务端在删除前返回 `409 skill_drifted`。超过 32 KiB 的文件没有可校验的摘要，需手动处理。
  - 关闭学习会阻止新安装（`409` `learning_disabled`），但对已授权本地工作区仍保留查询与显式卸载能力，方便用户回滚此前安装的受管 skill；撤销工作区授权后返回 `403`，既不泄露状态也不静默删除文件。
  - 安装或卸载完成后，若运行时支持则触发工作区 skills 缓存失效与运行时协调器刷新。

### 3. HTTP 接口与路由归属

全部 3 条路由归属为 **process-global 控制面路由**，由 `createDaemonInboxLearning` 挂载在 `/daemon/inbox/agent/learning/skills`，统一强制 `Cache-Control: no-store`、`strictGate` 与主守护进程 Bearer 凭证门禁：

- `GET /daemon/inbox/agent/learning/skills?workspaceId=<id>` → `200 { workspaceId, learningEnabled, items, drafts }`
  - `items`：当前授权工作区已安装的受管 Inbox skills，含 `driftStatus`（`clean` | `modified` | `missing_skill` | `extra_files`）与 `sourceStatus`（`in_sync` | `outdated` | `blocked` | `inactive` | `orphaned`）。
  - `drafts`：当前工作区所有 `active` 经验的服务端权威校验与指纹摘要（被拦截条目省略 `fingerprint` 与 `content`）。
- `POST /daemon/inbox/agent/learning/skills/install`（`{ workspaceId, experienceId, confirmed: true, expectedFingerprint? }`）→ `200 { installed: true, skill }`
- `POST /daemon/inbox/agent/learning/skills/uninstall` 接收 `{ workspaceId, slug, confirmed: true, expectedContentSha256? }` 或 `{ workspaceId, slug, confirmed: true, force: true, expectedContentSha256, expectedActualSha256 }`，返回 `200 { uninstalled: true, slug, workspaceId }`。

### 4. SDK 与 Web Shell

- SDK（`packages/sdk-typescript/src/daemon/inbox-learning-skills.ts`、`inbox-learning.ts`、`inbox-learning-requests.ts`、`index.ts`）：在 `DaemonInboxLearningClient` 上新增 `listInboxSkills`、`installInboxSkill`、`uninstallInboxSkill` 与严格请求/响应校验器。
- Web Shell（新建独立组件 `InboxSkillInstallControl.tsx`，在 `InboxLearningPanel.tsx` 极小挂载）：
  - 预览、下载和安装确认共用同一份服务端草稿。进入确认时展开预览，提交时携带对应指纹。刷新后之前的确认失效。旧版 daemon 返回 `404` 时保留本地只读预览和下载。
  - 提供安装、更新重装、安全卸载及外部漂移强制卸载的二次确认交互，具备键盘焦点恢复、`role="status"`/`role="alert"` 语义播报、窄屏防溢出换行与 6 语言完整文案（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`、`ja`）。
  - 当源经验已停用/删除或学习已关闭但工作区仍存在已安装的受管 skill 时，在经验区独立展示并允许一键回滚。

## 验收标准

- 指纹冲突后重试会显示更新后的内容。修改首个事件类型并更新后只保留一份安装。强制回滚前若原本缺失的文件被恢复或文件再次被编辑，新内容会保留。
- Serve 单元与 HTTP 路由测试覆盖服务端权威渲染、敏感凭证/证据 ID/零宽字符拦截、客户端篡改字段拒绝、逐级 symlink 逃逸拒绝、非受管目录碰撞拒绝、漂移防误删、额外文件拒绝、SSH/未信任/内部/未授权工作区 `403`、关闭学习安装 `409` 与卸载 `200`，以及 `no-store` + `strictGate` + 主凭证校验。
- SDK 测试覆盖全部请求/响应严格校验与 `DaemonClient.inboxLearning` 接线。
- Web Shell 测试覆盖安装/更新/卸载二次确认流、漂移警告与强制卸载保护、额外文件阻断、`404` 降级、焦点恢复与 6 语言 i18n 一致性。
- 在隔离本地目录与真实 HTTP 路由下走通“预览 → 确认安装落盘 → 查询状态 → 外部修改触发漂移拦截 → 干净回滚无残留”全链路验证。
