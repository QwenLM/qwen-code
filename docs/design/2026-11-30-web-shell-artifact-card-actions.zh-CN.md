# 会话尾部产物卡片操作区自定义

[English](2026-11-30-web-shell-artifact-card-actions.md) | [简体中文](2026-11-30-web-shell-artifact-card-actions.zh-CN.md)

## 问题陈述

`@qwen-code/web-shell` 目前已支持宿主对会话轮次尾部的产物做两类有限定制：

1. 通过 `filterArtifact` 过滤产物卡片的显示与否。
2. 通过 `artifact.renderImage`（`WebShellArtifactCustomization`）替换左侧图标，以及通过 `onRightPanelOpen` 拦截点击后的右侧面板打开行为。

但 `TurnOutputs` 中每张 `ArtifactCard` 右侧的操作区域目前仍固定渲染内置按钮（可下载的工作区产物显示 `Download`，以及主操作 `Open` / `Preview`）。嵌入宿主无法在该区域追加业务按钮（如分享、导出、发布到外部系统），无法替换任一或两个内置按钮并复用操作回调，也无法对只读产物隐藏右侧操作区。

## 现状

- `packages/web-shell/client/customization.tsx` 中的 `WebShellArtifactCustomization` 当前仅包含 `renderImage?: ArtifactImageRenderer`。
- `packages/web-shell/client/components/artifacts/TurnOutputs.tsx` 中的 `ArtifactCard` 固定渲染 `<div className={styles.actions}>`：
  - 当 `canDownloadArtifact(artifact)` 为 true 且 `workspaceActions` 可用时，渲染工作区下载 `<button>`，内部维护 `downloading` 状态并将错误上报给 `onError`。
  - 始终渲染 `.openButtonWrapper` 包裹的主操作（外链产物为 `<a target="_blank">`；其余为 `Preview` 或 `Open` `<button>`），点击触发 `openArtifact`（受 `onRightPanelOpen` 拦截）或 `useExternalLinkOpener`。
- `TurnOutputs` 通过 `WebShellCustomizationContext` 统一服务于主会话、Split View 分屏、嵌套会话以及 `WebShellTranscript`。

## 目标

- 允许外部宿主自定义 `TurnOutputs` 中 `ArtifactCard` 右侧的操作区域，覆盖主会话、分屏、嵌套会话和 `WebShellTranscript`。
- 同时支持三种常见组合方式：
  1. 保留完整内置按钮并前后追加或包裹自定义控件（`defaultActions`）。
  2. 独立拼装单个内置按钮（`defaultDownloadAction`、`defaultOpenAction`）。
  3. 完全替换为自定义 UI，同时复用内置的打开/下载动作（`open`、`download`）及状态信息。
- 支持返回 `null` / `false` 显式隐藏右侧操作区，且不残留空白列或多余间距。
- 保持返回 `undefined` 时自动回退内置默认按钮，方便按产物类型局部覆写。
- 保证列表与卡片渲染性能，不引入多余的重渲染或闭包抖动。

## 范围边界

- **范围内**：仅限对话轮次尾部 `TurnOutputs` 中的 `ArtifactCard`。
- **范围外**：
  - `TurnOutputs` 中的文件变更卡片与定时任务卡片。
  - 右侧 `ArtifactPanel` 与 `EnvironmentPanel` 中的产物列表。
  - 禁止在 `TurnOutputs` 中引入 `@qwen-code/web-shell/daemon-react-sdk` 运行时导入（必须保持 managed-host 零 daemon 打包兼容）。

## 方案设计

### 1. 公开类型（`customization.tsx` 与 `index.tsx`）

在 `WebShellArtifactCustomization` 上扩展 `renderActions?: ArtifactActionsRenderer`，并从 `@qwen-code/web-shell` 导出 `ArtifactActionsRenderInfo` 与 `ArtifactActionsRenderer`：

```ts
export interface ArtifactActionsRenderInfo {
  artifact: DaemonSessionArtifact;
  turnId: string;
  sourceSessionId?: string;
  workspaceCwd?: string;
  canOpen: boolean;
  openBlockedReason?: string;
  isPreview: boolean;
  externalUrl?: string;
  canDownload: boolean;
  isDownloading: boolean;
  open?: () => void;
  download?: () => Promise<void>;
  defaultDownloadAction: ReactNode | null;
  defaultOpenAction: ReactNode;
  defaultActions: ReactNode;
}

export type ArtifactActionsRenderer = (
  info: ArtifactActionsRenderInfo,
) => ReactNode | undefined;

export interface WebShellArtifactCustomization {
  renderImage?: ArtifactImageRenderer;
  renderActions?: ArtifactActionsRenderer;
}
```

### 2. 返回值语义

| 返回值            | 语义                     | DOM 行为                                                                                                     |
| ----------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `undefined`       | 不干预，沿用内置默认按钮 | 渲染 `.actions` 与 `defaultActions`                                                                          |
| `null` 或 `false` | 显式隐藏右侧操作区       | 不渲染 `.actions` 节点，卡片应用 `.artifactSummaryNoActions`（`grid-template-columns: 36px minmax(0, 1fr)`） |
| 其他 `ReactNode`  | 使用宿主返回内容         | 渲染 `.actions` 与宿主返回的节点                                                                             |

### 3. 行为与布局细节

- **外部链接处理**：`defaultOpenAction` 对 `externalUrl` 产物继续渲染原生 `<a target="_blank" rel="noopener noreferrer">` 并走 `useExternalLinkOpener`。若宿主使用自定义按钮调用 `info.open?.()`，`handleOpen` 在桌面壳环境调用 `openExternalUrl(externalUrl)`（失败时弹出 toast），在普通浏览器中调用 `window.open(externalUrl, '_blank', 'noopener,noreferrer')`。
- **不可用产物**：当工作区产物不可用（`!canOpenWorkspaceArtifact(artifact)`）时，`canOpen` 为 `false`、`open` 为 `undefined`，且 `openBlockedReason` 提供本地化不可用提示。
- **多按钮换行与窄屏适配**：操作列最多占摘要区可用宽度的 55%，按钮在列内换行，标题保留独立空间。卡片宽度为 420px 或更窄时，操作区移到标题下方。
- **与既有 API 的协作**：`filterArtifact` 先于 `ArtifactCard` 渲染执行，被过滤的产物不会调用 `renderActions`。`onRightPanelOpen` 与 `hostOwnsArtifactPreview` 继续同时作用于 `isPreview`、`defaultOpenAction` 与 `info.open()`。
- 只读 `WebShellTranscript` 接收 `turnArtifacts`，键为开始每轮对话的 transcript block ID。产物未变化时复用同一个 map，更新时传入新的 map。只读模式可以打开外部链接。工作区和托管产物在该组件中没有内置面板，宿主可以提供自定义操作。文档模式忽略产物映射。

## 设计决策与依据

1. **挂载在 `WebShellArtifactCustomization` 下而非新增顶层 prop**：与 `artifact.renderImage` 保持一致，避免 `WebShellProps` 和 `WebShellTranscriptProps` 继续膨胀，并天然通过 `WebShellCustomizationContext` 透传到主会话、分屏、嵌套会话及 `WebShellTranscript`。
2. 宿主可以通过 `defaultActions` 在内置控件前后添加操作，或整体包裹内置控件。独立的 `defaultDownloadAction` 和 `defaultOpenAction` 支持在两个按钮之间插入控件，也支持替换其中任意一个按钮，并保留另一个按钮的图标、提示、禁用状态和链接行为。
3. **区分 `undefined` 与 `null` / `false`**：与 `renderImage`（图标位始终需要兜底）不同，产物卡片存在「不展示任何操作按钮」的合理诉求。让 `undefined` 表示回退默认，能避免宿主只定制部分产物时遗漏兜底分支；让 `null` / `false` 表示隐藏，无需再引入额外开关字段。

## 性能设计

- **`artifact` prop 浅记忆化**：`App` 与 `WebShellTranscriptContent` 在写入 `WebShellCustomizationProvider` 前使用 `useShallowMemo` 处理 `artifact`。只要 `renderImage` 与 `renderActions` 引用稳定，宿主传入内联字面量 `artifact={{ renderImage, renderActions }}` 也不会在父组件每次重渲染时触发 Context 失效和全量卡片重渲染。
- **`ArtifactCard` 记忆化与回调稳定化**：`ArtifactCard` 使用 `React.memo` 包裹。`TurnOutputsComponent` 共享一个绑定到已提交轮次和工作区的记忆化打开回调，并直接传递 `workspaceActions`。切换文件变更卡片展开态或点击某张卡片下载时，不会连带触发同轮其他 `ArtifactCard` 重渲染或重调 `renderActions`。
- **产物过滤结果记忆化**：`TurnOutputsComponent` 使用 `useMemo([allArtifacts, filterArtifact, turnId, sourceSessionId])` 缓存 `filterArtifact` 结果。
- 未传入 `renderActions` 时，`ArtifactCard` 跳过构造 `ArtifactActionsRenderInfo` 对象和 `defaultActions` 组合节点。
- **并发下载防重入**：`ArtifactCard` 在 `downloading` 状态之外增加同步的 `downloadingRef` 守卫，防止宿主按钮在 React 尚未提交状态前被连续点击而触发重复下载。

## 约束与风险

- 宿主仍应保持 `renderActions` 函数本身引用稳定（如使用 `useCallback` 或模块级函数）；若每次渲染都生成新的 `renderActions` 函数引用，仍会触发已挂载 `ArtifactCard` 重渲染。
- `.actions` 中的宿主自定义节点渲染在消息列表 DOM 中，消息区不启用 Shadow DOM 隔离；宿主需自行维护局部样式或复用 Web Shell CSS 变量（`--border`、`--foreground`、`--accent`）。

## 验证计划与验收标准

### 验证计划

- 在 `packages/web-shell/client/components/artifacts/TurnOutputs.dom.test.tsx` 中补充完整单测与性能测试：
  - 未传入 `renderActions` 时默认渲染保持不变。
  - 三态返回值语义：`undefined` 回退默认按钮；`null` 与 `false` 均隐藏 `.actions` 并添加 `.artifactSummaryNoActions`。
  - 使用 `defaultActions`、`defaultDownloadAction`（不可下载时为 `null`）与 `defaultOpenAction` 的各种组合与排序。
  - 传入 `ArtifactActionsRenderInfo` 的全部元信息与状态字段校验（含 `turnId`、`sourceSessionId`、`workspaceCwd`、`isPreview` 与 `hostOwnsArtifactPreview`、`canOpen`、`openBlockedReason`、`externalUrl`、`canDownload`、`isDownloading`）。
  - `open()` 在工作区/托管产物（`onOpenRequest`）、浏览器外链（`window.open`）及桌面端外链（仅调用桌面打开器，失败时弹出 toast）下的行为。
  - `download()` 的执行、状态切换、防连点重入与 `onError` 错误传递。
  - 与 `filterArtifact` 联动：被过滤产物不调用 `renderActions`。
  - 切换文件列表展开态或下载同轮的另一张产物卡片时，未受影响的卡片不会再次调用 `renderActions`。
- 验证 `App` 与 `WebShellTranscript` 在浅比较相等的更新中保留产物定制对象的引用，并验证 `App` 会透传变更后的渲染函数。
- 分别用只读和文档模式渲染含产物的对话记录。在工作区切换挂起时打开可见卡片，在桌面打开外链失败前移动焦点，并验证 420px 断点附近多按钮布局的标题宽度。
- 执行包级及全仓类型检查、ESLint、Prettier、`npm run build` 与 `build:managed-host` 零 daemon 校验。

### 验收标准

- `packages/web-shell` 新增与既有测试全部通过。
- `npm run build && npm run typecheck && npm run lint` 全部通过且无报错。
- `build:managed-host` 通过且保持零 daemon 依赖。
- 中英文设计文档与 `packages/web-shell/README.md` 同步完成。
