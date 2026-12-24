# Web Shell 模型设置搜索、仅显示已修改联动与未保存草稿保护（切片 S3）

[English](web-shell-model-settings-search-dirty-guard.md) | [简体中文](web-shell-model-settings-search-dirty-guard.zh-CN.md)

状态：已在分支 `feat/ws-model-settings-s3-search-dirty-guard`（基于切片 S1 `29101a9642a5`）实现。

## 问题背景

Web Shell「设置 → 模型」中的模型管理与模型默认设置表（`ModelManagementSection` / `ModelPreferencesSection`）在 `SettingsMessage` 中存在三项体验缺口：

1. **顶部设置搜索遗漏模型管理表**：`SettingsMessage` 的跨分类搜索（`filteredCategories`）只处理 `'setting'`、`'local'`、`'live'` 与 `'local-control'`，完全跳过 `'model-management'`，且 `renderPageRowItem` 对其返回 `null`。搜索 `"context window"`、`"上下文窗口"`、`"thinking"`、`"供应商"`、`"add model"` 或已配置模型的名称、modelId、端点 host（如 `claude`、`qwen3`、`dashscope.aliyuncs.com`）时，均无法命中模型管理表。
2. **「仅显示已修改」（`modifiedOnly`）与 `modifiedCount` 遗漏单模型偏好覆盖**：`modifiedCount` 仅统计 `item.type === 'setting'` 条目，开启「仅显示已修改」后会直接隐藏模型管理表，即便当前作用域下已为模型自定义了上下文窗口或思考设置。
3. **未保存的模型默认设置草稿在离开时静默丢失**：`WorkspaceModelSettings` 仅在 `activeCategory === 'Model'` 且 `!isFiltering` 时挂载。切换设置分类（如 `模型` → `常规`）、开关搜索/筛选、通过 `SettingsWorkspaceSelector` 切换工作区、跳转 Daemon 状态页或刷新浏览器，都会静默卸载并丢失 `user` 与 `workspace` 双作用域中尚未保存的草稿。

## 目标与范围边界

### 目标

- 将 `'model-management'` 接入设置顶部跨分类搜索（`filteredCategories`），同时支持卡片通用关键词（中/英/繁及各语言本地化文案）和已配置模型的 `name`、`modelId`、端点 `host` 动态匹配。
- 在搜索与筛选结果视图中以独立全宽区块渲染 `ModelManagementSection`（不挤入 `<FieldGroup>` / `<Card>`），按模型名称/ID/host 命中时实时筛选可见行，按通用关键词命中时展示全部符合条件的模型。
- 在设置面板打开期间按 `(baseUrl, workspaceCwd)` 仅加载一次工作区模型偏好，使 `modifiedCount` 与「仅显示已修改」即便在尚未点开「模型」分类前也能准确反映当前作用域的未锁定已保存覆盖（以及未保存编辑，且不重复计数）。
- 在 `工作区` ↔ `用户` 作用域切换以及搜索/筛选切换期间完整保留双作用域草稿；在「模型」分类导航与有草稿的作用域页签上展示零布局抖动的轻量未保存指示点；在切换分类、切换工作区选择器、点击跳转 Daemon 状态及浏览器 `beforeunload` 时通过无障碍 Radix `AlertDialog` 进行确认拦截。

### 非目标与切片边界

- 供应商配置弹窗就地编辑、连接测试及 `providers.errors` 透出（归切片 S4）。
- 多工作区模型管理 CRUD 路由与「默认」单选列语义修复（归切片 S2）。
- `ModelDialog` / `ModelFallbacksDialog` 抛光（归切片 S5）以及模型表刷新按钮与用途徽章（归切片 S6）。
- 不修改 `packages/web-shell/client/App.tsx`（严守 S3 文件边界及 `App.tsx` 的文件行数棘轮）。`SettingsMessage` 之外的 `App.tsx` 顶栏返回按钮 / 侧栏导航离开路径如需联动，可在后续小切片中接入同一守卫。

## 方案设计

### 1. 接入设置顶部搜索（`settings-search.ts`、`ModelManagementSection.tsx`、`SettingsMessage.tsx`）

- 在 `packages/web-shell/client/components/messages/settings-search.ts` 新增 `matchesModelEntryQuery`、`matchesModelManagementKeyword`、`matchModelManagementFilter` 与 `countFilteredCategoryItems`，并将 `'model-management'` 加入 `SectionCardKey`。
- 从 `ModelManagementSection.tsx` 导出 `buildModelEntries`，使 `SettingsMessage` 与 `ModelManagementSection` 共享完全一致的停用模型过滤、偏好路由关联与 `host` 推导（`endpointHost ?? hostOf(baseUrl) ?? authType`）。
- 在 `matchModelManagementFilter` 中：
  - 先检查卡片通用关键词（`context window`、`thinking`、`provider`、`add model`、`上下文窗口`、`供应商`、`思考` 及当前语言本地化文案等），命中时返回 `{ kind: 'keyword', matchedCount }`，使 `ModelManagementSection` 展示全部符合条件的模型（不会过滤成 0 条）。
  - 否则按已配置模型的 `name`、`modelId`、`host` 匹配，命中时返回 `{ kind: 'model', matchedCount }`，并将 `externalQuery={searchQuery}` 传入 `ModelManagementSection`，即使模型总数 `<= FILTER_THRESHOLD` 也能立即只展示命中行，同时隐藏冗余的内置过滤输入框。
  - 若同时开启 `modifiedOnly`，先将候选模型收窄为已修改模型，避免搜索未修改模型时出现空白模型卡片。
- 在 `SettingsMessage.tsx` 的筛选结果视图中，将 `'model-management'` 从 `<FieldGroup>` 拆出独立渲染，并与同分类命中的常规设置 `<Card>` 清晰并排展示，同时严格遵守 `presentation` 的 `builtin:model-management` 隐藏策略。

### 2. 单模型偏好覆盖联动「仅显示已修改」与 `modifiedCount`（`ModelPreferencesSection.tsx`、`ModelManagementSection.tsx`、`SettingsMessage.tsx`）

- 在 `ModelPreferencesSection.tsx` 导出 `hasSavedModelOverride(model, scope)`：当 `model.values[scope]` 中至少存在一个未被策略锁定（`!model.locked.includes(...)`）的已保存字段（`contextWindow`，或在 `model.reasoning` 存在时的 `reasoning.enabled` / `reasoning.effort`）时返回 `true`（正确保留假值 `false`）。
- 在 `useModelDefaults` 中将 `modifiedKeys: ReadonlySet<string>` 计算为当前作用域下已保存覆盖模型与未保存脏编辑模型的并集：对已有覆盖又继续编辑的模型只计一次，且未保存的「恢复继承」在点击保存前仍保持可见。
- 通过 `useSettingsModelDefaults` 与无界面 `WorkspaceModelDefaultsBridge`（仅在 `builtin:model-management` 可见、存在 `modelPreferencesWorkspaceCwd` 且调用方未直传 `defaults` 时挂载）将偏好加载与草稿状态提升至 `SettingsMessage` 层：
  - 按 `(baseUrl, workspaceCwd)` 仅请求一次 `modelPreferences()`（对快照字段去重避免渲染循环），在任意设置分类页都能即时计入 `modifiedCount`。
  - 同步对齐 `defaultsState.scope` 与 `SettingsMessage` 的 `scope`，切换 `工作区` ↔ `用户` 时零帧闪烁。
  - 开启 `modifiedOnly` 后，`ModelManagementSection` 按 `defaults.modifiedKeys` 过滤可见行，`filteredTotalCount` 采用 `matchedCount`，保证无搜索词时 `filteredTotalCount === modifiedCount`。

### 3. 未保存草稿保护与跨作用域保留（`ModelPreferencesSection.tsx`、`ModelManagementSection.tsx`、`SettingsMessage.tsx`）

- 在 `useModelDefaults` 中抽取纯函数 `computeScopeChanges`，同时计算 `'user'` 与 `'workspace'`（`'workspace'` 受 `data?.workspaceWritable === true` 门控）两个作用域的差异，对外暴露 `dirtyCounts: { user: number; workspace: number }`、`totalDirty` 与 `discardAll()`。
- 由于 `useModelDefaults` 通过 `useSettingsModelDefaults` 持久挂载在 `SettingsMessage` 中并以 `defaultsController` 传入 `ModelManagementSection`，在 `工作区` ↔ `用户` 页签切换以及搜索/筛选切换期间双作用域草稿均完整保留，不卸载、不重复请求。
- 新增无障碍 `UnsavedIndicatorDot`（6px 琥珀色圆点 + `sr-only` 本地化文案，零布局抖动）：当 `totalDirty > 0` 时显示在「模型」分类导航按钮上，当 `dirtyCounts.workspace > 0` 或 `dirtyCounts.user > 0` 时分别显示在对应作用域页签上，使另一作用域存在未保存修改时一目了然。
- 新增 `useModelDraftLeaveGuard` 与 `ModelDefaultsDiscardDialog`（复用 `components/ui/alert-dialog` 的 Radix `AlertDialog` 原语，补齐 `en`、`zh-CN`、`zh-TW`、`ru`、`ar` 5 种语言文案）：
  - 拦截切换到除 `Model` 外的任意分类（`selectCategory`，含 Daemon 卡内「远程访问与连接」入口）。
  - 通过 `guardWorkspaceControl` 在有脏草稿时包装 `workspaceControl`（`SettingsWorkspaceSelector`）的 `onValueChange`（忽略同值重复选择）。
  - 拦截 `onOpenDaemonStatus`。
  - 当 `totalDirty > 0` 时注册 `window` 的 `beforeunload` 监听。
  - 确认放弃时同步清空待执行回调引用以防同 tick 双击重入；外部切换 `(baseUrl, workspaceCwd)` 时自动调用 `discardAll()` 清空旧工作区草稿。

## 约束与风险

- **文件行数棘轮**：`SettingsMessage.tsx` 现为 1,129 行，低于 2,000 行软目标（基线 1,015 行，净增 +114），因此 +80 行提示阈值对它并不生效。将模型偏好生命周期与确认弹窗放在 `ModelPreferencesSection.tsx` / `ModelManagementSection.tsx`、纯匹配函数放在 `settings-search.ts`，正是让编排组件不逼近该上限的原因。
- **不支持 `workspace_model_preferences` 的旧版 daemon**：`modelPreferencesWorkspaceCwd` 为 `undefined`，`WorkspaceModelDefaultsBridge` 不会挂载也不会调用 `useWorkspace()`；顶部搜索仍可正常匹配已配置模型与关键词，`modifiedCount` 增量为 `0`。
- **宿主级面板退出**：`App.tsx` 顶栏返回按钮与侧栏导航位于 `SettingsMessage` 外部，本切片按文件边界不修改 `App.tsx`，不在 S3 中拦截。

## 验证计划

1. **纯函数与多语言单测（`settings-search.test.ts`）**：验证 `matchesModelManagementKeyword`（中/英关键词与非关键词模型名）、`matchesModelEntryQuery`、`matchModelManagementFilter`（关键词 / 模型名 / `modifiedOnly` 交集）、`countFilteredCategoryItems` 以及 5 种语言（含 `zh-TW` 的 `SIMPLIFIED_ONLY_GLYPHS` 校验）的 5 个新增词条。
2. **组件 DOM 单测（`SettingsMessage.model-search-dirty.test.tsx`）**：
   - 通用关键词与模型名/ID/host 搜索、全宽渲染（不在 `<FieldGroup>` 内）、隐藏冗余内嵌搜索框、模型表与常规模型设置并存以及 `presentation` 隐藏策略。
   - 在 `General` 页通过 `WorkspaceModelDefaultsBridge` 加载偏好、`modifiedCount` 准确性（排除锁定字段、计入假值 `enabled: false`、不重复计数）、`modifiedOnly` 过滤与作用域切换、`modifiedOnly` + 未修改模型搜索返回 0 结果。
   - 分类与作用域页签未保存圆点、跨 `工作区` ↔ `用户` 与搜索清空保留草稿、分类切换 / `SettingsWorkspaceSelector` / `onOpenDaemonStatus` 弹窗拦截与 `beforeunload`、改回原值后免弹窗直接离开，以及外部切换工作区自动清草稿。
3. **回归与静态检查**：运行既有 `SettingsMessage.*`、`ModelManagementSection.dom.test.tsx`、`ModelPreferencesSection.dom.test.tsx`、`i18n.test.ts`、`raw-px-font-size-ratchet.test.ts`，以及 `npm run typecheck`、Prettier、Oxlint、ESLint 与 `ts-file-size-ratchet` 检查。

## 验收标准

- 搜索模型管理通用关键词（`context window`、`上下文窗口`、`thinking`、`供应商`、`add model`）时命中 `'model-management'`，并以独立全宽区块渲染 `ModelManagementSection` 展示全部模型。
- 搜索已配置模型的名称、`modelId` 或端点 host 时命中 `'model-management'`，并立即过滤表格仅展示匹配行。
- `modifiedCount` 与「仅显示已修改」准确计入当前作用域的未锁定单模型偏好覆盖（及当前未保存编辑且不重复计数），并遵守 `presentation` 排除与锁定字段约束。
- 未保存草稿在 `工作区` ↔ `用户` 切换及搜索/筛选切换时完整保留，在「模型」分类与有草稿的作用域页签上展示轻量指示点，并在切换分类、切换工作区、跳转 Daemon 状态及浏览器 `beforeunload` 时通过无障碍 Radix `AlertDialog` 确认保护。
