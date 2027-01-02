# Web Shell 模型选择对话框交互优化（切片 S5）

语言：[English](./web-shell-model-dialogs-polish.md) | 中文版

## 动机

`ModelDialog` 与 `ModelFallbacksDialog` 是 **设置 → 模型**（及 `/model` 命令）中最高频的两个模型选择对话框。当用户配置多个服务商、自定义端点及多类辅助角色（`fast`、`vision`、`voice`、`compaction`、`image`、`advisor`）时，现有对话框存在以下体验短板：

1. **缺少搜索过滤**：模型数量较多时，两个对话框均只能线性滚动查找。
2. **行内信息辨识度不足**：候选行仅显示 `[authType] label`，同名多端点或视觉/音频能力必须逐行悬停查看底部详情才能分辨。
3. **辅助角色清空/恢复默认不一致**：`compaction` 提供「使用主模型」、`image` 提供「不启用」，而 `fast`、`vision`、`voice` 缺少弹窗内的重置默认项。
4. **回退链无法直接调序**：在 `ModelFallbacksDialog` 中调整回退优先级必须先取消勾选再重新点选，且按裸模型 ID 去重后无法看出背后的服务商/端点路由。
5. **`ModelFallbacksDialog` 字号未接入缩放体系**：样式表内仍有 6 处裸 `px` 字号未响应 `--web-shell-font-scale`，停留在历史棘轮白名单中。

## 范围与设计决策

### 1. `ModelDialog` 升级

- **阈值触发的输入法安全搜索（`> 6` 项）**：
  - 复用 `useFilterInput`，避免中文等 IME 组合输入期间高频重排。
  - 支持按显示名、`baseModelId`、`id`、`authType` 与非 OAuth/订阅端点的 `host` 不区分大小写过滤（通过 `new URL(baseUrl).host` 自动剥离 URL 凭据）。
  - 条目数 `<= 6` 时不渲染搜索框，保持小列表打开即聚焦 `[role="listbox"]` 的轻盈交互。
  - 与 `useListboxKeyboard` 协同保持 `ArrowUp`/`ArrowDown`/`Enter` 与 `role="combobox"`、`aria-controls`、`aria-activedescendant` 同步；清空搜索词后高亮恢复到当前模型（未命中目录的固定值则恢复为 `-1`）。
- **紧凑单行元信息**：
  - 行尾以单行紧凑组展示自定义端点 `host`（OAuth/订阅路由不展示）与关键能力标签（`视觉`、`音频`；`voice` 模式下省略冗余的 `音频` 标签），不抬高行高。
  - 不可用的固定行和空 ID 默认行不展示主机与能力标签；除 `advisor` 外，选中空 ID 默认行时隐藏底部详情区。
- **统一的默认/清空项（`defaultOptionLabel`）**：
  - 为 `ModelDialog` 新增可选 `defaultOptionLabel?: string`，仅在 `!loading && !error`、列表非空（或存在当前值）且尚未包含 `id: ''` 行时前置 `{ id: '', label: defaultOptionLabel }`。
  - `App.tsx` 接线：
    - `fast`：当 `modelSettingScope === 'user' || !fastUserScopeSet` 时传入 `t('model.useMain')`（与 `compactionCanUseMain` 语义一致），选择 `''` 时经 `unsetModelSettingForTarget` 清理。
    - `vision`：传入 `t('model.autoVision')`，经 `handleVisionModelSelect('')` 写入 `''`，使核心恢复同服务商自动选择。
    - `voice`：传入 `t('model.disabled')`，经 `handleVoiceModelSelect('')` 写入 `''`（符合 `workspace-settings` schema 校验，运行时 `readVoiceModel` 视为空即禁用）。
  - 非 `main` 辅助模式未显式传入 `currentModelId` 时不再回退到 `connection.currentModel`。
  - 刻意不改动 `model-setting-target.ts` 中的 `advisorModels`（归属兄弟切片 S1）。

### 2. `ModelFallbacksDialog` 升级

- **常驻可见的已选顺序链与调序按钮**：
  - 在 `!loading && !error && selected.length > 0` 时，在搜索框与候选列表上方展示有序回退链（`1`、`2`、`3`），每项配备无障碍的**上移**、**下移**与**移除**图标按钮（`ArrowUpIcon`、`ArrowDownIcon`、`XIcon`）。
  - 即使已达到最大数量 `max` 或候选列表处于搜索过滤状态，仍可直接调整已选回退顺序。
- **阈值触发的输入法安全搜索（`> 6` 项）**：
  - 支持按 `label`、`baseId`、`providerHint` 过滤候选模型；零匹配时显示 `settings.models.noMatches`（`role="status"`），不丢失上方已选链。
- **服务商/端点路由提示**：
  - 在 `model-setting-target.ts` 提取纯函数 `buildFallbackModelOptions`，按 `baseId` 去重并汇总同裸 ID 下的全部去重路由摘要（`authType · host`，省略 OAuth/订阅主机、剥离 URL 凭据、3 条及以上折叠为 `route1, route2 +N`）写入 `providerHint`。
- **字号缩放规范合规**：
  - 将 `ModelFallbacksDialog.module.css` 中全部裸 `px` 字号替换为 `--web-shell-text-*` token（1 倍缩放 `>= 12px`、无单位 `line-height`、按比例缩放的序号徽章），并将该文件从 `raw-px-font-size-ratchet.json` 移除。

### 3. 国际化

- 在 `settings/messages.ts`（`en`、`zh-CN`、`ru`、`ar`）与 `i18n-zh-tw.ts`（`zh-TW`）同步新增 7 个词条：`model.autoVision`、`model.capability.vision`、`model.capability.audio`、`settings.models.fallbacks.selectedOrder`、`settings.models.fallbacks.moveUp`、`settings.models.fallbacks.moveDown`、`settings.models.fallbacks.remove`。
- 复用既有词条 `settings.models.filter`、`settings.models.noMatches`、`model.useMain` 与 `model.disabled`。

## 约束与边界

- 改动严格限定在 `ModelDialog`、`ModelFallbacksDialog`、`model-setting-target.ts`（不含 `advisorModels`）、`App.tsx` 最小接线（确保符合 `ts-file-size-ratchet` 行数不增）、i18n 词典、字号棘轮基线及同目录单测。
- 不修改 `SettingsMessage.tsx`、`ModelManagementSection.tsx`、`ModelPreferencesSection.tsx`、`workspace-settings.ts` 或 `workspace-models.ts`。

## 验收标准

1. `ModelDialog` 在条目 `> 6` 时显示搜索框，支持按显示名/`baseModelId`/`id`/`authType`/主机过滤且不泄露凭据，键盘导航与 `aria-activedescendant` 保持一致，行内展示主机与简洁能力标签。
2. `ModelDialog` 为 `fast`、`vision`、`voice` 提供统一的默认/清空项，选中时不展示虚假详情元信息，加载/错误态不伪造清空项。
3. `ModelFallbacksDialog` 支持搜索候选模型（`> 6` 项）、在已选链中直接上移/下移/移除回退项，并在候选行展示汇总的 `providerHint` 路由提示。
4. `ModelFallbacksDialog.module.css` 裸 `px` 字号清零并已从 `raw-px-font-size-ratchet.json` 移除。
5. 全部 5 种 Web Shell 语言通过 `i18n.test.ts`，且 `zh-TW` 无简体专用字形。
