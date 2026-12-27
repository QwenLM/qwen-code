# Web Shell 设置 → 模型：列表可读性、手动刷新、删除影响预览与会话默认模型提升

[English](web-shell-model-settings-table-polish.md) | [简体中文](web-shell-model-settings-table-polish.zh-CN.md)

## 问题陈述

在完成切片 S2（多工作区对齐与“当前”列语义）与 S4（供应商原地编辑、按需连接测试与配置警告）之后，Web Shell 的「设置 → 模型」仍存在四项体验短板：

1. **缺少手动刷新模型列表入口**：用户在外部编辑 `settings.json` 或新增供应商配置后无法主动刷新列表——此前仅在出现 409 冲突后才会出现“重新加载模型”按钮。
2. **行内徽章含义模糊且禁用单选框缺少说明**：所有非对话持久化模型（`fastOnly`、`visionOnly`、`imageOnly`、`voiceOnly`、`realtimeOnly`）均只显示笼统的“已保存配置”徽章；对话模型未展示图像输入能力与所属作用域（用户设置 / 工作区设置）；非对话模型被禁用的“当前”单选框缺少提示文本与无障碍说明。
3. **删除确认缺少影响预览**：删除确认弹窗仅展示泛化说明，用户无法提前知晓将修改哪个配置文件（`~/.qwen/settings.json` 还是 `.qwen/settings.json`），也不知道删除后是否会清空当前激活模型、辅助模型引用或 `modelFallbacks` 列表。
4. **工作区会话默认模型被藏进折叠区**：S2 已将主表首列单选语义明确为“当前”（当前活动会话），而 `serve.newSessionModel`（新主会话模型）与 `serve.subSessionModel`（子会话模型）是新建主会话与子会话的工作区默认值，却仍被收在默认折叠的“高级设置”中，难以发现。

## 设计决策

### 1. `ModelManagementSection` 头部手动刷新按钮

- 为 `ModelManagementProps` 新增可选属性 `onRefreshModels?: () => void | Promise<unknown>` 与 `refreshing?: boolean`。
- 传入 `onRefreshModels` 时，`ModelManagementSection` 在头部 `+ 增加模型` 旁渲染紧凑且可访问的刷新按钮（`lucide-react` 的 `RefreshCwIcon`），在 `busy || isRefreshing` 期间禁用并旋转图标（`animate-spin motion-reduce:animate-none`）。
- 组件内部通过兼容卸载与 React StrictMode 的 token ref 跟踪异步 `onRefreshModels` 的在途状态，防止重复点击，即使调用方未显式传入 `refreshing` 也能正确展示加载态。
- `settings/use-settings-model-management.ts` 中的 `buildSettingsModelManagementProps` 由当前选中的设置工作区的 `providersState.reload`、`modelConfigurations.reload` 与 `bumpCatalogVersion` 推导 `onRefreshModels`（联动刷新 `WorkspaceModelDefaultsBridge` 背后的按工作区偏好，不干扰另一工作区），`refreshing` 由合并后的 `loading` 推导。两者均不可由调用方覆盖。`App.tsx` 传入 `bumpCatalogVersion`，`workspaceSettings` 由设置面板按其正在渲染的状态提供。

### 2. 用途、能力与作用域徽章及禁用单选框说明

- 在 `ModelRow` 内将主机地址与紧凑徽章置于可折行的 `.metaRow`（`flex-wrap: wrap`）中：宽屏不增加额外行高，窄屏自然换行，同时保持 `[class*="host"]` 仅包含主机文本。
- **用途徽章**：当 `configuration.purpose !== 'chat'` 时，以简洁的本地化用途徽章（`快速` / `视觉` / `生图` / `语音` / `实时语音`，并在 `title` 中保留完整用途说明）替代模糊的“已保存配置”徽章。“已保存配置”仅保留为无明确非对话用途的不可选条目（例如路由冲突的对话别名或重复键）的兜底。
- **视觉能力与所属作用域**：支持图像输入（`model.modalities?.image === true`）的对话模型展示轻量的 `视觉` 能力徽章（`title="支持图像输入"`），且不在 `purpose: 'vision'` 行重复渲染。带有 `configuration.scope` 的配置条目复用 `settings.modelPreferences.source.*` 展示轻量的 `用户设置` / `工作区设置` 徽章。
- **禁用单选框原因**：当非对话用途行的 `!entry.canSelect` 为真时，`<label>` 与 `<input type="radio">` 均附加清晰的 `title` 与描述性 `aria-label`（如“仅用于生图，无法设为当前对话模型。”）。

### 3. 删除确认影响预览（`model-delete-impact.ts`）

- 在独立纯模块 `packages/web-shell/client/components/messages/model-delete-impact.ts` 中实现 `computeModelDeleteImpact(entry, allEntries, settings)`，严格对齐服务端 `packages/cli/src/serve/routes/workspace-models.ts` 的 `DELETE /workspace/models` 清理语义：
  - **所属作用域与配置文件**：读取 `configuration.scope`（`user` → `~/.qwen/settings.json`，`workspace` → `.qwen/settings.json`）。
  - **当前激活模型**：当 `entry.isCurrent` 为真且不存在同一 `(authType, modelId, baseUrl)` 路由的持久化 `chat` 幸存配置时，标记 `clearsActiveModel`。
  - **辅助模型引用（`fastModel`、`compactionModel`、`visionModel`、`advisorModel`、`imageModel`、`voiceModel`）**：分别检查 `workspace` 与 `user` 作用域值（两者均未显式提供时回退至 `effective`），支持裸模型 ID、含冒号模型 ID（如 `gpt-4o:online`）、`authType:modelId` 以及带端点消歧的 `authType:modelId\0baseUrl`，并按各辅助角色的用途资格检查持久化幸存条目（排除 runtime 临时项、`qwen-oauth` 及未配置落盘的 `qwen-subscription` 目录项）。
  - **`modelFallbacks`**：遵循 `getOwnKeyScope` 归属优先级（`workspace` 覆盖 `user`，含空字符串墓碑值），且仅在无其他配置供应商保留同一裸 `modelId` 时提示将从回退列表移除。
- `SettingsMessage.tsx` 将 `settingsState.settings`（及 `App.tsx` 传入的 `panelSettingsState.settings`）透传为 `workspaceSettings`。
- 删除确认 `AlertDialog` 在存在已知 `scope` 时展示配置文件路径，并**仅在**至少有一项引用（当前激活模型、辅助模型或模型回退）受影响时展示精简的影响列表，避免无引用时的界面冗余。

### 4. 提升 `serve.newSessionModel` 与 `serve.subSessionModel`

- `SettingsMessage.tsx` 定义 `SESSION_DEFAULT_MODEL_KEYS = new Set(['serve.newSessionModel', 'serve.subSessionModel'])`，将其从 `advancedRows` 中拆出，置于「辅助模型」/「高级设置」卡片上方的**会话默认模型**卡片中默认展开展示。
- 可见性严格沿用现有作用域策略（`isSettingVisibleInScope`）：仅在可写工作区作用域且至少有一项可见时渲染，在用户作用域或不可写工作区下自动隐藏。
- 低频设置（`advisorMaxUses`、`visionBridgeTimeoutMs`、`modelFallbacks`、`model.reasoningEffort`）保持收纳在折叠的**高级设置**区域中，即使全部辅助模型被宿主 presentation 配置隐藏也能正常展开。

## 约束与非目标

- 不修改归属兄弟切片（S1/S3）的搜索筛选或 `formatValue` 逻辑，不修改 `ModelDialog.tsx` 与 `ModelFallbacksDialog.tsx`（S5）。
- 不新增后端路由；复用 S4 已暴露的 `configuration.scope`、`configuration.purpose` 以及现有 `GET /workspace/providers` / `GET /workspace/models` 重载链路。
- 严格控制大文件增量（`App.tsx` 净增 `<= +15` 行），所有新增与改动 CSS 均使用 `rem` 单位，零裸 `px` 字号声明。
- 全部新增文案覆盖 Web Shell 全 5 个语言包（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`），`zh-TW` 不含简体特有字。

## 验收标准

- 点击 `ModelManagementSection` 头部**刷新**按钮，仅重载当前设置目标工作区（主工作区或次工作区）的供应商列表、模型配置与按工作区偏好（递增 `catalogVersion`），在途期间旋转并禁用按钮。
- 非对话模型显示清晰的用途徽章（`快速` / `视觉` / `生图` / `语音` / `实时语音`）而非“已保存配置”，其禁用的“当前”单选框在 `title` 与 `aria-label` 中给出原因；支持图像输入的对话模型展示轻量 `视觉` 徽章；已配置条目展示 `用户设置` / `工作区设置` 徽章。
- 打开删除确认弹窗时，展示将被修改的配置文件路径（`~/.qwen/settings.json` 或 `.qwen/settings.json`），且仅当存在会被清除或更新的当前激活模型、辅助模型或回退项时展示影响列表，语义与 `workspace-models.ts` 一致。
- 在可写工作区作用域下，`serve.newSessionModel` 与 `serve.subSessionModel` 默认显示在「辅助模型」上方的**会话默认模型**卡片中；在用户作用域下隐藏；低频设置仍保持在折叠的**高级设置**内。
