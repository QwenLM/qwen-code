# Web Shell 设置跨分类搜索、覆盖重置、作用域清晰化与重启明细提示

> 语言：[English](./web-shell-settings-search-and-reset.md) | 中文

## 状态

已实现

## 动机

随着 Web Shell 设置面板扩展到十余个分类并涵盖四类不同生命周期的配置（工作区 `.qwen/settings.json`、用户 `~/.qwen/settings.json`、浏览器本地存储以及守护进程/桌面应用级设置），用户在日常使用中面临四个高频痛点：

1. **跨分类查找困难**：想通过 schema key（如 `maxSessions`、`cleanupPeriodDays`）、描述文案或枚举选项文本定位某个配置项时，只能逐个分类翻找；同时缺少一键排查当前作用域改过哪些配置的手段。
2. **缺少覆盖清除能力**：一旦在工作区或用户作用域写入过覆盖值，Web Shell 无法删除该覆盖以恢复继承或默认值。底层落盘时，删除嵌套键还会遗留空父对象（或在目标文件本不存在时凭空创建空配置文件）。
3. **作用域边界不够直观**：浏览器本地项（`屏宽`、`用上下键取回历史消息`、`浏览器通知`）以及守护进程/桌面应用卡片（`本地控制`、`Qwen Live`、`对话文件夹`）与工作区/用户设置混排，容易被误认为随工作区 Tab 隔离；非 embedded 模式下的副标题写死了 `工作区`；工作区/用户 Tab 也未明确提示对应的落盘文件路径。
4. **重启提示不够明确**：用户在修改前看不到哪些项需要重启，修改触发重启后顶部也只展示笼统的单条提示，未列出具体哪些配置项待重启生效。

## 范围与非目标

- **本设计包含**：
  - `SettingsMessage` 顶部的跨分类实时搜索框与「仅看已修改」筛选开关（带当前作用域覆盖计数）。
  - 后端 `DELETE /workspace/settings` 与 `DELETE /workspaces/:workspace/settings` 路由、`LoadedSettings` / JSONC 编辑器的嵌套键删除与空父对象清理、SDK/Hook 接线，以及前端行内「重置」按钮与对老版本守护进程的优雅降级。
  - 为浏览器本地、守护进程与桌面应用配置添加明确作用域徽章；为工作区/用户 Tab 增加目标文件路径说明；修复非 embedded 副标题随 `scope` 动态切换；增强行元信息的生效来源（`工作区`/`用户`、`继承自用户`、`由工作区覆盖`、`默认`、`未设置`）与默认值参考。
  - 修改前的行内「需重启」温和提示，以及触发重启后顶部提示条列出具体待生效设置项名称。
- **非目标**：
  - 不涉及工作区受限项 400 路由修复、多工作区模型子弹窗、`SettingInput` 回滚与多键忙态、移动端顶栏布局、Combobox Portal、URL 同步或分类重组（由独立 PR 承载）。
  - 保持默认打开的作用域 Tab 逻辑不变（`workspaceSettingsWritable` 为 `true` 时默认 `workspace`，否则 `user`），避免破坏既有宿主与 E2E 契约。

## 后端设计

### 嵌套键删除与空父对象清理

- `deleteNestedPropertySafe` 增加可选参数 `{ pruneEmptyParents?: boolean }`（默认 `false` 以保持 v2-to-v3 迁移测试兼容）。`LoadedSettings.setValue` 与 `LoadedSettings.setValues` 在 `value === undefined` 时传入 `{ pruneEmptyParents: true }`，确保内存中的 `settings` 与 `originalSettings` 不再遗留空父对象。修剪仅在目标叶子键确实存在（`Object.prototype.hasOwnProperty.call`）时执行，因此对不存在子键的空操作不会删掉显式空父对象。
- `packages/cli/src/utils/jsonc-editor.ts` 中的 `updateJsoncContent` / `applyUpdates` 识别纯删除嵌套更新对象（所有叶子值均为 `undefined`）：
  - 当目标配置文件在磁盘上不存在且更新为纯删除时，`updateSettingsFilePreservingFormat` 直接返回 `true`，不创建空文件。
  - 当纯删除指向文件中本不存在的父对象时，不生成空父对象。
  - 仅在纯删除确实从原本非空的已有父对象（`existingHadKeys`）中删空叶子后，才逐级向上清理变空的祖先对象，同时保留同级兄弟键以及显式写入的空对象（例如 `"ui": {}` 或 `mcpServers: {}`）；当纯删除未引起内容变化时直接返回，不重写文件与备份。

### 路由归属与守卫一致性

`packages/cli/src/serve/routes/workspace-settings.ts` 中 `POST`（写入）与 `DELETE`（清除覆盖）共享同一主工作区变更管线与同一多工作区变更管线，保证校验、锁、实时推送、缓存失效与广播逻辑完全一致：

| 路由                                     | 归属级别                       | 允许作用域                                 | 信任与变更守卫                                                                                                                                                   |
| ---------------------------------------- | ------------------------------ | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DELETE /workspace/settings`             | legacy-primary（主工作区）     | `workspace`、`user`                        | `mutate({ strict: true })`、`workspace` 作用域受主工作区 `isWorkspaceTrusted` 守卫（`403 untrusted_workspace`）、`captureGenerationAssertion`（关闭时 `503`）    |
| `DELETE /workspaces/:workspace/settings` | selected-runtime（指定工作区） | 仅 `workspace`（`QUALIFIED_WRITE_SCOPES`） | `mutate({ strict: true })`、`resolveWorkspaceRuntimeFromParam` + `requireTrustedWorkspaceRuntime`（永不回退到主工作区）、`runtime.generationGuard?.assertOpen()` |

- **参数读取**：`DELETE` 优先读取 JSON body 中显式提供的 `scope` 与 `key`（自有属性），未提供时回退读取查询参数（`?scope=...&key=...`）。`DaemonClient` 采用查询参数发包，避免反向代理剥离 `DELETE` 请求体。
- **键级守卫**：与 `POST` 保持 100% 一致——依次校验 `allowedKeys`（天然拦截只读项 `general.outputLanguage`、纯 TUI 项与安全敏感项 `tools.approvalMode`）、`rejectWorkspaceRestrictedWrite`（`workspace` 作用域返回 `400 workspace_restricted_setting`，`user` 作用域允许清除）、`LIVE_MANAGED_SETTINGS`（`400 live_managed_setting`）、`getSettingDefinition` 以及 `X-Qwen-Client-Id`。
- **副作用与广播**：
  - `mcpServers` 清除覆盖走 `withMcpServerMutationLock` 串行化。
  - `experimental.sessionWorkflow` 走 `withSessionWorkflowWriteLock` 串行化，清除落盘后重读生效值并推送实时会话，主工作区 `user` 作用域同步扇出到兄弟工作区；若落盘成功而实时推送失败，仍触发 `settings_changed` 广播后再返回 `500`。
  - `experimental.generatedUi` 调用 `reloadLiveGeneratedUi`（与 `POST` 覆盖同一组本地运行时），返回权威的 `requiresRestart` 与 `restartCheckCoversAllWorkspaces`。
  - `imageModel` 触发 `syncImageModel`（主工作区）或 `reloadModelProviders`（多工作区），同步失败时置 `requiresRestart: true`。
  - 统一发送 `value: undefined` 的 `settings_changed` 事件并失效 serve features 缓存。
- **可写作用域元数据与遥测路由**：`buildSettingsResponse` 根据 `READ_ONLY_SETTINGS`、`LIVE_MANAGED_SETTINGS`、`SECURITY_SENSITIVE_SETTINGS` 与 `WORKSPACE_RESTRICTED_KEYS` 下发 `writableScopes?: ReadonlyArray<'workspace' | 'user'>`（不可写键为 `[]`、工作区受限键为 `['user']`、其余为 `['workspace', 'user']`）。`computeDaemonTelemetryRoute` 将 `DELETE /workspace/settings` 与 `DELETE /workspaces/:workspace/settings` 同步归一化为低基数模板 `DELETE /workspace/settings`，与 `GET`/`POST` 保持一致。
- **响应格式**：`200 { key, scope, unset: true, requiresRestart, restartCheckCoversAllWorkspaces? }`。

### SDK 与前端 Hook 接线

- `DaemonSettingDescriptor` 新增可选 `writableScopes?: ReadonlyArray<'workspace' | 'user'>`；`DaemonSettingUpdateResult` 将 `value` 设为可选并新增 `unset?: boolean`。
- 四个设置契约（`DaemonSettingDescriptor`、`DaemonWorkspaceSettingsStatus`、`DaemonWorkspaceSettingWriteOptions`、`DaemonSettingUpdateResult`）放在 `daemon/settings-types.ts`，由 `daemon/types.ts` 再导出，沿用既有的 `capabilities-types.ts` / `disk-space-types.ts` 约定。`@qwen-code/sdk/daemon` 的公开导出面不变；上游用尽余量后，该拆分使 `types.ts` 仍低于文件行数棘轮上限。
- `DaemonClient.unsetWorkspaceSetting(scope, key, opts)` 调用 `DELETE /workspace/settings?scope=...&key=...`；`WorkspaceDaemonClient.unsetWorkspaceSetting('workspace', key, opts)` 调用 `DELETE /workspaces/:workspace/settings?scope=...&key=...`。
- `useDaemonSettings` 暴露 `unsetValue`：当传入 `workspaceCwd` 且 `scope === 'workspace'` 时路由至 `workspaceByCwd(...).unsetWorkspaceSetting`，其余情况路由至 `actions.unsetWorkspaceSetting`。
- `App.tsx` 通过 `unsetTargetedModelSetting` / `unsetVoiceModelSetting` 将 `unsetValue` 接入 `targetedWorkspaceSettingsState`，对次工作区会话中的 `voiceModel`、`visionModel`、`visionBridgeTimeoutMs` 与 `imageModel` 工作区清除请求路由到对应工作区客户端（并在清除 `voiceModel` 时递增语音修订号），与写入路径完全对称。

## 前端设计

### 跨分类实时搜索与「仅看已修改」筛选

- 在作用域栏下方展示轻量筛选工具栏（仅在常规设置分类且非初始加载态时显示；`归档会话` 与 `连接` 等无作用域分类隐藏该工具栏，避免与 `归档会话` 自带搜索框冲突）。
- **搜索匹配**（`settings-search.ts`）：不区分大小写，跨所有可见分类匹配本地化与原始 label、本地化与原始 description、原始 schema key、枚举选项的值与本地化/原始文本、语言/主题选项文本、可见的浏览器本地项（`ui.chatWidth`、`ui.arrowKeyHistory`、`ui.browserNotifications`），以及可见的分区卡片（`本地控制`、`Qwen Live`）。
- **清空与快捷键**：提供一键清空按钮；在搜索框内且有查询词时按 `Escape` 清空搜索，同时阻止 React 与原生事件冒泡，避免误关设置面板。
- **仅看已修改筛选**：可切换芯片按钮（`aria-pressed`），实时显示当前作用域下生效且存在显式覆盖的可见设置数量（含 `false`、`0` 等假值覆盖；当 `writableScopes` 不包含 `'workspace'` 时，工作区标签页不计入也不展示被忽略的工作区受限项）。切换 `工作区` / `用户` Tab 时保留筛选态并立即切换计数与命中列表。
- **可见性不变量**：搜索与已修改计数/列表严格基于已过滤的 `categories`（已执行 `HIDDEN_SETTING_KEYS`、`LIVE_SETTING_KEYS` 与宿主 `presentation` 的 `includeItems` / `excludeItems`）和 `isSettingVisibleInScope` 过滤，绝不绕过规则暴露被排除或不在当前作用域可见的项。左侧分类导航的计数徽章复用同一 `isSettingVisibleInScope` 谓词，当分类内所有设置项在当前作用域均隐藏时准确显示 `0`，仅对只含 `model-management` 卡片的分类保留 `1` 下限。
- **结果展示与导航**：有搜索词或开启筛选时，顶部以 `role="status"` live region 播报命中总数并提供「清除筛选」按钮，命中项按分类分组并保留分类标题与组内计数；零命中时展示空态与「清除筛选」按钮。点击左侧导航任意分类时自动清空筛选并直接切换至该分类。

### 行内重置覆盖与值来源元信息

- `SettingsMessageSettingsState.unsetValue` 为可选字段，向后兼容旧宿主。
- 仅当 `unsetValue` 已提供、未触发不支持降级、该设置项在当前作用域存在生效覆盖且 `isSettingWritableInScope(setting, scope)` 为 `true`（优先依据 daemon 下发的 `writableScopes`，老 daemon 无该字段时回退客户端排除表）时，在控件旁渲染紧凑的「重置」按钮（`data-reset-setting="<key>"` 与无障碍 `aria-label`）。
- 进行中的写入与重置请求以按 key 粒度的 `Set`（`busyKeys`）配合同步 ref（`inFlightKeysRef`）独立跟踪，避免多行并发操作互相覆盖忙态或放行重复点击。
- 点击后调用 `unsetValue(scope, key)`，刷新配置列表并按返回的 `requiresRestart` 更新待重启项集合（支持 `experimental.generatedUi` 在无需重启时自动清除待重启状态）。
- **老版本守护进程降级**：若 `unsetValue` 返回 HTTP `404` 或 `405`，面板标记本次会话不支持重置，展示非致命提示文案并隐藏重置按钮，不崩溃；其他错误展示在顶部告警条并保留重试入口。
- **来源元信息与标题隔离**：`SettingsRow` 在 `<FieldTitle>` 中用独立 `<span>{title}</span>` 包裹标题文本，确保徽章保留在标题行且不拼接进标签的精确文本节点，同时保持主状态徽章位于行元信息 DOM 首位（保障未设置布尔开关的 `aria-describedby` 语义不变）：
  - 当前作用域已覆盖：展示 `工作区` / `用户` 徽章，并在描述区附带 `默认：<值>` 参考（若有默认值）。
  - 仅在另一作用域有值（排除仅用户级生效的 `general.displayLanguage`）：在工作区页展示 `继承自用户` 徽章，在用户页展示 `由工作区覆盖` 徽章。
  - 未设置的布尔开关：保留带 `id` 的 `未设置` 徽章。
  - 使用默认值：展示 `默认` 徽章。

### 作用域清晰化与重启明细提示

- **四类作用域明确区分**：
  - 浏览器本地项（`屏宽`、`用上下键取回历史消息`、`浏览器通知`）：增加 `仅本浏览器` 徽章。
  - 守护进程级卡片（`LocalControlSettingsCard`、`LiveVoiceSettingsCard`）：增加 `守护进程` 徽章。
  - 桌面应用卡片（`DesktopConversationsSection`）：增加 `桌面应用` 徽章。
  - 工作区 / 用户 Tab：补充 `.qwen/settings.json` 与 `~/.qwen/settings.json` 写入路径提示，并修复非 embedded 模式下副标题随当前 `scope` 动态更新。
- **重启提示增强**：
  - `setting.requiresRestart === true` 的设置行（排除即时生效的 `general.language` 与 `general.outputLanguage`）在主徽章后显示温和的「需重启」元信息徽章。
  - 修改或重置触发 `requiresRestart: true` 时，顶部待重启提示条同时展示基础重启提示文案与去重后的具体待生效设置项本地化名称（`待生效项：…`），切换到 `归档会话` 或 `连接` 分类时依然保持可见。

## 验证与验收标准

- **持久化**：删除嵌套设置项后，磁盘与内存中均移除该键并清理空父对象，保留兄弟键与显式 `{}` 写入，且不对不存在的配置文件凭空创建文件（`jsonc-editor.test.ts`、`settingsUtils.test.ts`、`settings.test.ts`）。
- **后端路由**：`DELETE /workspace/settings` 与 `DELETE /workspaces/:workspace/settings` 通过用户/工作区作用域、次工作区、未信任工作区、工作区受限项、只读项、Live 托管项、非法/未知键、`experimental.sessionWorkflow`、`experimental.generatedUi`、`imageModel`、generation 关闭及广播/缓存失效全部单测（`workspace-settings.test.ts`）。
- **SDK 与 Hook**：`DaemonClient.settings.test.ts` 与 `useDaemonSettings.test.tsx` 验证主工作区与多工作区 `DELETE` 路由、`clientId` 透传以及 `404`/`405` 错误形态。
- **Web Shell UI 与多语言**：`SettingsMessage.dom.test.tsx`、`DesktopConversationsSection.test.tsx`、`LocalControlSettingsCard*.test.tsx`、`LiveVoiceSettingsCard.test.tsx`、`AppVoiceAndSettings.test.tsx` 以及 `i18n.test.ts`（EN / ZH / ZH-TW / RU / AR）全部通过。
- **逐字段 DELETE 解析**：两条路由各带一条 body/query 混合用例（body `scope` + query `key`，以及 body `key` + query `scope`，另一来源均带冲突值）。任一 own-property 条件写成复制粘贴缺陷都会让两条用例转红。e2e mock daemon 以同样方式解析，并对非字符串 `scope`/`key` 返回与真实路由一致的状态码与 code，使冲突或 null 取值不会在夹具与真实守护进程上给出不同答案。
- **共享测试夹具**：设置 DOM 套件使用 `client/test/settingsMessageHarness.tsx`，即移动端设置工作引入的夹具。本改动为其补上 `unsetValue` 状态参数与 `embedded` 渲染开关，而不是另留一份平行夹具；面板清理走它的 `mounted` / `cleanupMounted`。
- **仓库门禁**：`npm run build`、`npm run typecheck`、`npm run lint` 以及 `npm run test:scripts:unit` 中的 `ts-file-size-ratchet.test.js` 元测试全部通过。scripts 套件其余部分存在与本改动无关的本机环境失败（guest-vsock 辅助脚本需 Python 3.10+；一个缓存夹具断言 stderr 为空而较新 Node 会输出模块类型警告），CI 在其自有工具链上运行。
