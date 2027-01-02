# Web Shell 声明式覆盖层栈与 Escape 分层注册表

[English](2026-12-17-web-shell-overlay-stack.md) | [简体中文](2026-12-17-web-shell-overlay-stack.zh-CN.md)

状态：已实现（切片 S2）

## 问题

Web Shell 的 Escape 关闭协调与 IME 组合态保护过去分散在各组件中逐步累加：

- `DialogShell` 仅针对嵌套弹窗维护了私有的模块级 `shellStack` 数组，并按实例在
  `window` 捕获阶段注册独立的 IME 掩码监听，以规避 Radix `DismissableLayer`
  误关弹窗。
- `App.tsx` 在全局 `window` `keydown` 监听中以命令式分支分别处理全屏右侧面板
  （`artifactPanelFullscreen`）和全屏视图面板（`activePanel`），又为浮动右侧
  抽屉复制了一份相同的 `window` 捕获 IME 掩码 `useEffect`。
- `usePreserveImeEscape` 为浮层组件（`BranchPickerPopover`、
  `WorkspaceSelector`、`ContextUsagePopover`、`GitModePopover`）第三次复制了
  同一套 IME 掩码逻辑。
- 缺少跨覆盖层类型的统一优先级模型导致若干隐患：跨层嵌套依赖偶然的监听顺序与
  DOM 启发式判断，低层 Radix/vaul 表面可能抢占高层非 Radix 覆盖层的 Escape；
  `document` 捕获阶段使用 `{ once: true }` 的 IME 恢复监听在重入按键或前置监听
  中止传播时会被提前消耗或残留；同时 `App.tsx` 这一超大文件的体积持续膨胀。

## 目标

- 新增零 daemon 耦合的统一覆盖层栈模块
  （`packages/web-shell/client/components/overlays/overlay-stack.ts`），提供
  确定性的 Escape 优先级分层与层内 LIFO 排序。
- 将三处重复的 IME Escape 掩码收敛为单一引用计数、无泄漏的
  `acquireImeEscapeMask()` 原语，由 `OverlayStack`、`DialogShell` 与
  `usePreserveImeEscape` 共享。
- 将 `DialogShell`、`usePreserveImeEscape`、`App.tsx` 中的浮动/全屏右侧面板
  （`drawer` 层）以及全屏 `activePanel`（`page` 层）迁移到声明式注册表，并确保
  `App.tsx` 严格净减行。
- 完整保留 `DialogShell` 既有焦点恢复（`modalRestoreFocusRef` /
  `previouslyFocused`）、`useListboxKeyboard` 顶层弹窗仲裁，以及全部覆盖层关闭
  后的聊天区双按 Escape 取消回合行为。
- 保持 `overlay-stack.ts` 零 daemon 运行时依赖，不破坏 `managed-host` 产物边界。

## 非目标

- 不替换 Radix UI（`Dialog`、`Popover`、`DropdownMenu`）或 `vaul`（`Drawer`）
  底层的 portal 与焦点陷阱机制。
- 不在单切片内强行迁移所有 popover、下拉菜单、移动端侧栏抽屉或托管宿主页面，
  这些表面将在后续切片渐进接入。
- 不改变用户可见的视觉样式、动画或双按 Escape 的时间窗口。

## 架构与分层模型

### 优先级分层

覆盖层按从高到低的五个固定 Escape 分层（`ESCAPE_BANDS`）注册：

| 优先级    | 分层       | 典型表面                                                 |
| --------- | ---------- | -------------------------------------------------------- |
| 1（最高） | `popup`    | Popover、Combobox、下拉菜单、斜杠/分支选择器             |
| 2         | `modal`    | `DialogShell` 模态弹窗与确认对话框                       |
| 3         | `drawer`   | 浮动右侧抽屉与全屏右侧面板                               |
| 4         | `page`     | 替换聊天区的全屏 `activePanel`（设置、会话总览、状态等） |
| 5（最低） | `fallback` | 最低优先级的全局 Escape 消费者                           |

同一分层内严格遵循 LIFO（后注册者在顶层）。用相同 `id` 重新注册会将其提升至目标
分层顶端，并通过每次注册独立的 `token` 自动使旧的注销句柄失效。

### Escape 派发与防穿透语义

`dispatchOverlayEscape(event)` 只对跨分层的唯一顶层条目生效：

1. 忽略已 `defaultPrevented`、`key !== 'Escape'` 或命中
   `isImeComposingEscape(event)`（`key === 'Escape' && (isComposing || keyCode === 229)`）的事件。
2. 取 `top = getTopEntry()`；栈空则返回 `false`。
3. 若 `top.dismissOnEscape === false`，直接返回 `false`，绝不向底层穿透。
4. 若 `top.onEscape` 未提供（由 Radix/vaul 外部托管），直接返回 `false`，既不调
   用 `canHandleEscape` 也不穿透。
5. 若 `top.canHandleEscape?.(event)` 返回 `false`（例如焦点在
   `[data-sidebar-shell]` 或可编辑输入元素内），返回 `false`，不调用
   `preventDefault()` 也不穿透。
6. 否则调用 `event.preventDefault()`、执行 `top.onEscape(event)` 并返回 `true`。

在 `App.tsx` 的全局 `window` 冒泡 `keydown` 监听中：

```ts
// 当 Radix/vaul 覆盖层已在 document 捕获阶段消费 Escape（defaultPrevented），
// 或仍有覆盖层打开时，解除已武装的双按取消态。
if (
  e.key === 'Escape' &&
  !e.isComposing &&
  e.keyCode !== 229 &&
  !isWebTerminalTarget(e) &&
  (e.defaultPrevented || hasOpenOverlay()) &&
  escArmedActionRef.current !== null
) {
  resetEscapeState();
}

if (
  e.defaultPrevented ||
  e.isComposing ||
  e.keyCode === 229 ||
  isWebTerminalTarget(e)
)
  return;
if (e.key === 'Escape' && (dispatchOverlayEscape(e) || hasOpenOverlay())) {
  if (escArmedActionRef.current !== null) resetEscapeState();
  return;
}
```

- 只要存在打开的覆盖层，顶层拒绝处理或外部托管的 Escape 都不会穿透到底层覆盖层，
  也不会误触发聊天区双按 Escape 取消回合。
- 若此前已进入双按取消的半武装态，覆盖层接管 Escape 时会立即解除武装，避免关闭
  覆盖层后下一次 Escape 直接误杀正在生成的回合。
- 当所有覆盖层全部关闭（`hasOpenOverlay() === false`）后，Escape 正常进入
  `decideEscapeIntent`，恢复双按取消/清空输入行为。

### 声明式 React 接入

- `useOverlayLayer(options)`：
  - 未显式传入 `id` 时为每个 hook 实例分配稳定对象引用作为默认标识。
  - 在 `[active, band, resolvedId, stack]` 变化时注册/注销；在
    `dismissOnEscape`、`preserveImeEscape` 或回调有无变化时原地 `stack.update`，
    不破坏同层 LIFO 顺序。
  - 通过稳定包装函数 ref 转发至 `latestRef.current`，内联回调变动不会导致重复注
    册，且仅切换 `band` 后后续属性更新不会被吞掉。
  - 兼容 React 18 / 19 `<StrictMode>` 双次挂载清理、条件开关切换（`active`
    `false -> true -> false`）以及 ErrorBoundary 异常卸载，无条目与监听残留。
- `useOverlayBandOpen(band?, stack?)`：
  - 基于 `useSyncExternalStore` 订阅布尔快照 `() => stack.hasOpenOverlay(band)`，
    无关分层变化不会引起多余重渲染。

### 与 Radix / vaul `DismissableLayer` 的协同

Radix `Dialog`（`DialogShell`）与 `vaul` `Drawer`（`DrawerContent`）通过
`@radix-ui/react-dismissable-layer` 在 `document` 捕获阶段监听 Escape。

- `DialogShell` 注册到 `'modal'` 分层（`preserveImeEscape: true`、
  `dismissOnEscape: dismissible`，并仅在 `dismissible` 为真时提供 `onEscape`
  回调，经最新的 `onCloseRef` 关闭），使后挂载的 Radix 层向上委托 Escape 时
  modal 顶层可被正常关闭。`DialogShell` 自身的 Radix `onEscapeKeyDown` 仍负责
  顶层正常关闭，并记录已处理事件，避免不可取消的合成 Escape 再经 `window`
  栈监听重复关闭。`dismissible` 为 false 时 `dismissOnEscape` 与 `onEscape` 均
  关闭，Escape 不关闭该 shell。
- `isTopDialogShellId(shellId)` 委托给 `isTopOverlay(shellId)`，使
  `DialogShell.onEscapeKeyDown` 与 `useListboxKeyboard` 在更高层 `'popup'` 或
  更新 `'modal'` 存在时均正确让渡。
- 在 `DialogShell` 与 `App.tsx` 的 `DrawerContent` `onEscapeKeyDown` 中：
  - `isImeComposingEscape(event)` 分支显式调用 `event.preventDefault()` 后返回，
    防止 Radix 随后触发 `onDismiss()`。
  - 当 `!isTopOverlay(layerId)` 时，调用 `delegateOverlayEscape(event)`（内部经
    `dispatchOverlayEscape(event)` 分发）：若委托已处理则调用
    `event.preventDefault()`；若更高层被锁定（`dismissOnEscape === false`）或经
    `canHandleEscape` 拒绝，同样调用 `event.preventDefault()`，确保低层
    Radix/vaul 覆盖层不会在高层背后自我关闭。只有更高层为外部托管（可关闭但
    未提供 `onEscape`）时，才把事件交还 Radix 原生关闭路径。
- `DialogShell` 完整保留挂载期捕获的 `modalRestoreFocusRef` /
  `previouslyFocused` 焦点恢复语义：最后一个 `'modal'` 关闭时恢复到触发源，嵌套
  弹窗关闭时将焦点回退到剩余顶层 `[data-keyboard-scope]` 面板。

## IME Escape 守卫契约

Radix 与 vaul 在 `document` 捕获阶段仅判断 `event.key === 'Escape'`，不检查
`event.isComposing` 或 `event.keyCode === 229`。为避免取消中文/日文输入法候选栏
时误关覆盖层或吞掉原生取消：

1. `acquireImeEscapeMask()` 维护模块级单一引用计数的 `window` 捕获 `keydown`
   监听（`activeImeMaskCount`）。多个打开的覆盖层与 `usePreserveImeEscape` 共用
   同一监听；释放函数幂等。
2. 当 `window` 捕获阶段收到 `isImeComposingEscape(event)` 时：
   - 对直接派发在 `window` 上的事件（`event.target === event.currentTarget || event.target === window`）
     直接跳过（此类事件不经过 `document` 捕获，同时兼容 jsdom Proxy `window`）。
   - 先检查 `event` 上既有 own `'key'` 属性描述符：若不可配置则安全跳过（避免抛出
     `TypeError`）；若为可配置 own 属性则保存并在恢复时原样还原。
   - 将 `event.key` 临时定义为 `'Process'`（`configurable: true`），使 `document`
     捕获阶段的 Radix/vaul 监听器忽略该事件。
   - 在目标所属 `ownerDocument`（兜底 `document`）捕获阶段追加非 `once` 恢复监听，
     仅当 `currentEvent === event` 时触发恢复并自我注销，防止重入 `keydown` 提前
     消耗外层事件的恢复机会。
   - 幂等 `restore()` 负责注销 `document` 监听并还原 `event.key`；同时通过
     `queueMicrotask(restore)` 与 `flushFinishedImeRestores()`（按
     `event.eventPhase === 0` 清理已结束派发的事件）兜底，即使前置捕获监听调用了
     `stopPropagation()` / `stopImmediatePropagation()`，也绝不残留永久改写的
     event 或泄漏的全局监听。

## 已迁移范围与后续切片

### S2 已迁移范围

- `packages/web-shell/client/components/overlays/overlay-stack.ts`（新增覆盖层栈
  内核、IME 掩码原语与 React hooks）
- `packages/web-shell/client/components/dialogs/DialogShell.tsx`（移除私有
  `shellStack` 与内联 IME 监听，接入 `'modal'` 分层、`isTopOverlay` 与高层让渡）
- `packages/web-shell/client/hooks/usePreserveImeEscape.ts`（薄封装委托至
  `acquireImeEscapeMask()`，保持 `BranchPickerPopover`、`WorkspaceSelector`、
  `ContextUsagePopover`、`GitModePopover` 兼容）
- `packages/web-shell/client/App.tsx`：
  - 浮动右侧抽屉与全屏右侧面板接入 `'drawer'` 分层（受 `!managedMode` 门控、
    基于 `composedPath()` 兼容 Shadow DOM，并在 `DrawerContent.onEscapeKeyDown`
    加 `isTopOverlay` 防低层抢占）。
  - 全屏 `activePanel` 接入 `'page'` 分层（`canHandleEscape` 安全处理
    `window`/`document` 事件目标与 Shadow DOM）。
  - 全局 `window` Escape 处理收敛为 `dispatchOverlayEscape(e) || hasOpenOverlay()`，
    并在 Escape 已被消费（`defaultPrevented || hasOpenOverlay()`）时先解除半武装取消态。

### 后续切片待迁移范围

- 移动端侧栏抽屉（`App.tsx` 捕获监听 + `mobileDrawerKeepsEscape`）
- 当前使用 `usePreserveImeEscape` 或独立 `onEscapeKeyDown` 的 Radix 浮层/菜单
  （`BranchPickerPopover`、`WorkspaceSelector`、`ContextUsagePopover`、
  `GitModePopover`、`OutputLanguageCombobox`）
- `SearchDialogShell`、`ChatEditor`、`ManagedSurfaceDecisionsDialog` 中遗留的独立
  IME Escape 掩码（尚未委托给 `acquireImeEscapeMask()`）
- `OverviewSideSessionPane`（`document` 冒泡监听）
- `waitingMinigameOpen` 覆盖层与 `[data-keyboard-scope]` 兜底表面
- 托管宿主 `useManagedEscapeCancel` 接入

## 风险与缓解

| 风险                                                                                          | 缓解措施                                                                                                        |
| --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| React 18/19 `<StrictMode>` 双次挂载或 ErrorBoundary 异常卸载导致栈条目或 IME 引用计数泄漏     | 注册/释放句柄全部幂等；单测直接覆盖 `<StrictMode>`、`active` 往返切换与异常卸载。                               |
| `DialogShell` 同时注册 `onEscape` 后，现有测试中不可取消的合成 `KeyboardEvent` 可能触发双关   | `DialogShell` 记录其 Radix `onEscapeKeyDown` 已处理的事件；随后 `window` 层栈委托同一事件时跳过，避免重复关闭。 |
| `window`/`document` 派发的 Escape 在 `canHandleEscape` 调用 `.closest` 抛错或 Shadow DOM 失准 | `App.tsx` 统一经 `event.composedPath()[0] ?? event.target` 取目标并校验 `instanceof Element`。                  |
| `managed-host` 产物误引入 daemon 耦合依赖                                                     | `overlay-stack.ts` 仅导入 `'react'`，由 `chat-core/boundary.test.ts` 与 `build:managed-host` 门禁守护。         |
| `App.tsx` 文件体积棘轮超限                                                                    | 移除重复 IME 掩码与命令式 Escape 分支后 `App.tsx` 严格净减行，由 `scripts/ts-file-size-ratchet.mjs` 验收。      |

## 验收标准

- `overlay-stack.ts` 严格执行 `popup > modal > drawer > page > fallback` 分层顺序
  与层内 LIFO；顶层不可关闭、外部托管或拒绝处理时绝不穿透到底层。
- `acquireImeEscapeMask()` 在 `document` 捕获阶段对 Radix/vaul 掩码 IME 组合态
  Escape，同时保证输入框、CodeMirror、重入按键、`window` 直派、传播中止与自定义
  `key` 描述符下事件完整恢复且零监听泄漏。
- 嵌套 `DialogShell`、浮动/全屏右侧抽屉、`activePanel` 与全部关闭后的聊天区双按
  Escape 取消回合按从顶到底顺序准确衔接。
- `oxlint`、`eslint`、`prettier --check`、`@qwen-code/web-shell` `typecheck`、
  `build`、`build:managed-host`、聚焦与扩展回归单测，以及
  `scripts/ts-file-size-ratchet.mjs`（`App.tsx` 严格净减行）全部通过。
