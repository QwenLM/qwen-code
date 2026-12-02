# Web Shell 输入框上方 Shell 任务悬浮指标

[English](web-shell-composer-shell-hover-metrics.md) | [简体中文](web-shell-composer-shell-hover-metrics.zh-CN.md)

状态：已实现（2026-12-02）

## 问题背景

Web Shell 对话输入框上方的 `ComposerTaskChips` 会以紧凑胶囊形式展示当前会话中尚未结束的后台任务（如 `1 个 shell`、`2 个 shell`）。现状存在两点不足：

- 当只有单个运行中的 shell 任务时，鼠标悬浮在胶囊上仅通过浏览器原生 `title` 属性显示原始命令字符串。用户不点开右侧 `ShellTaskDetail` 面板，就无法看到脚本已运行多久、占用了多少常驻内存，也无法判断是否仍在产出输出。
- 当有多个运行中的 shell 任务时，点击胶囊展开的列表行虽已展示耗时，但鼠标悬浮在某一行上仍然只靠原生 `title`，缺少常驻内存与输出活跃度诊断信息。

另一方面，内存与输出文件统计**不能**塞进每 3 秒一次的 `GET /session/:id/tasks` 列表轮询中：守护进程刻意把 `GET /session/:id/tasks/:taskId/runtime` 设计为按需接口，因为 `sampleProcessTreeRssBytes` 每次都会拉起操作系统进程探针（Unix 下为 `ps`，Windows 下为执行 `Get-CimInstance Win32_Process` 的 `powershell.exe`）并读取输出文件末尾。

## 目标

- 使用 Web Shell 共享的 Radix `Tooltip` 原语（`client/components/ui/tooltip.tsx`）替换单个 shell 胶囊及多 shell 展开列表行上的原生 `title`。
- 悬浮打开后立即可见：以紧凑的 LTR 等宽代码块展示命令（最多 3 行），并展示基于 `startTime` / `runtimeMs` 本地计算且实时跳动的运行状态与耗时。
- 悬浮停留片刻后，仅针对当前悬浮的这一个运行中 shell 按需请求 `GET /session/:id/tasks/:taskId/runtime`，拿到数据后静默补充：
  - 常驻内存（`memoryBytes`），以及
  - 输出活跃度（`outputBytes` 与 `outputModifiedAt`，尚未产生输出时显示“暂无输出”）。
- 防止高频划过触发请求风暴、跨会话缓存串味、`1 ↔ 2` shell 胶囊切换丢焦点以及 RTL 语言下的命令排版错乱。

## 非目标

- 不向 `GET /session/:id/tasks` 响应中增加 `memoryBytes` 或输出文件统计字段。
- 不修改 daemon 路由、ACP bridge 类型或 `sampleProcessTreeRssBytes` 采样实现。
- 展开多 shell 列表时**不**并发探测多行，任意时刻最多只探测当前悬浮/聚焦的单个 shell。
- 不替换非 shell 任务类型（`workflow`、`agent`、`monitor`、`session`、`scheduled`）的原生 `title`，也不对其增加运行时探针。
- 不新增移动端/触控专属悬浮交互；触控用户继续通过点击胶囊或列表行打开 `ShellTaskDetail`。

## 设计方案

### 1. 组件边界与数据接线

`ComposerTaskChips` 继续与 daemon SDK 解耦，只新增一个可选回调 prop：

```ts
onReadShellRuntime?: (
  taskId: string,
) => Promise<DaemonSessionShellTaskRuntime | null>;
```

在 `App.tsx` 中，基于 `[connection.status, connection.sessionId, daemonAvailable, sessionActions]` 构造并缓存 `readComposerShellRuntime`：

- 当 `daemonAvailable && connection.status === 'connected' && connection.sessionId` 成立时，调用 `sessionActions.getTaskRuntime(taskId)`，仅在 `result.sessionId === expectedSessionId` 时返回 `result.runtime`，否则返回 `null`。
- 当断连、daemon 不可用或无活跃会话时，`App.tsx` 传入 `undefined`，`ComposerTaskChips` 零网络请求，依然正常展示命令与实时耗时。

### 2. Tooltip 内容与格式

Shell Tooltip 外层使用 `TooltipProvider`（`delayDuration={300}`、`skipDelayDuration={0}`、`disableHoverableContent`），通过 `TooltipContent`（`side="top"`、`align="start"`、`sideOffset={6}`）渲染，自动接入 `useWebShellPortalRoot()` 并兼容 Shadow DOM 宿主。`.shellTooltip` 设置 `max-width: min(440px, calc(100vw - 24px))` 与 `pointer-events: none`，避免异步指标返回引起高度微调时遮挡触发按钮上的鼠标指针并导致 Tooltip 误关；同时给 `TooltipContent` 传入显式纯文本 `aria-label`，使 Radix 内部的 VisuallyHidden `role="tooltip"` 保持轻量而不克隆整棵 DOM 子树。

内容分为两段：

1. **命令块**（`.shellTooltipCommand`）：
   - 显式声明 `direction: ltr` 与 `unicode-bidi: isolate`（并在 `rtl-code-direction.css.test.ts` 中钉住），避免阿拉伯语 RTL 模式下命令参数与路径被 bidi 重排。
   - 等宽字体，最多显示 3 行超出省略，渲染前先按 600 字符上限截断，避免将数 KB 脚本全部写入 Tooltip DOM。
2. **紧凑指标行**（`.shellTooltipMeta`，启用 `tabular-nums`，按指标整体换行并以 `·` 分隔）：
   - **状态 + 耗时（始终即时展示）**：`tasks.running` + `formatRuntime(elapsedMs)`；只要展开列表或有 shell Tooltip 打开，通过 `useSharedNow(Boolean(openGroup) || Boolean(activeShellTask))` 每秒刷新。
   - **常驻内存（按需静默补显）**：仅在 `task.status === 'running'` 且 `runtime.memoryBytes` 为有限非负数时展示，使用共享的 `utils/formatBytes.ts` 与 `tasks.hover.memory` 格式化。
   - **输出活跃度（按需静默补显）**：
     - `outputBytes > 0` 且存在有限的 `outputModifiedAt`：
       - `now - outputModifiedAt < 1000` -> `tasks.hover.outputJustNow`
       - 其余情况 -> `tasks.hover.outputAgo`，并用 `formatRuntime(now - outputModifiedAt)` 使距今时间按秒/分/小时实时递增。
     - `outputBytes > 0` 但缺少 `outputModifiedAt` -> `tasks.hover.outputSize`。
     - `runtime !== null` 且 `outputBytes === 0`，或 `outputBytes === undefined` 且无 `outputError` -> 复用现有 `tasks.detail.outputEmpty`（“暂无输出”）。
     - 探针失败、`runtime` 为 `null`、或仅有 `outputError` 而无 `outputBytes` -> 静默省略内存/输出项（不显示加载中占位、不显示报错文案、不弹全局提示）。

共享字节格式化：将 `client/components/messages/TasksStatusMessage.tsx` 中的 `formatBytes` 抽离到 `client/utils/formatBytes.ts`，让 `ShellTaskDetail` 与 `ComposerTaskChips` 保持完全一致的单位格式。

### 3. 按需探测护栏

- **防划过风暴**：`delayDuration={300}` + `skipDelayDuration={0}` 拦截鼠标快速划过；Tooltip 打开后再加 `150ms` 探测防抖（`SHELL_RUNTIME_PROBE_DEBOUNCE_MS`），拦截键盘方向键快速扫过胶囊/列表行时拉起 OS 探针。
- **短 TTL 缓存**：在 `ComposerTaskChips` 内按 `taskId` 缓存 `SHELL_RUNTIME_CACHE_TTL_MS = 5_000`（5 秒）。命中未过期缓存时直接同步渲染，不等待防抖也不重复请求。
- **在途去重**：通过 `Set<string>` 记录每个 `taskId` 的在途请求，避免重叠触发两次 `ps` / `powershell.exe`。
- **失败阻尼**：请求失败或返回 `null` 时同样写入 5 秒负缓存，避免 daemon 暂不可用或进程刚退出时反复划过持续轰炸接口。
- **仅运行中探测**：仅对 `task.kind === 'shell' && task.status === 'running'` 发起 `onReadShellRuntime`。
- **会话切换与生命周期清理**：
  - 当 `onReadShellRuntime` 引用变化（含切换会话或断连）时，递增 epoch、清空缓存与在途集合，并丢弃上一 epoch 晚到的异步响应。
  - 当 `tasks` 更新时，及时清理已不在当前运行中 shell 列表里的缓存条目。

### 4. 焦点、DOM 节点身份与键盘交互保持

- **保持 `1 ↔ 2` 胶囊 DOM 节点与 ref 回调稳定**：shell 分组胶囊始终由同一个 `ShellTaskHoverTooltip`（`Tooltip` + `TooltipTrigger asChild`）包裹，胶囊按钮复用按类型缓存的稳定 ref 回调，避免每秒计时刷新触发 Radix `useComposedRefs` 反复解绑重绑；当 `multiple` 为 `true` 时受控 `open={false}` 且不渲染 `TooltipContent`，确保 `<button data-kind="shell">` 在 1 个与 2 个 shell 之间切换时绝不卸载重建，键盘焦点不丢失。
- **多 shell 展开初始聚焦不自动弹出**：展开多 shell 列表或选中任务聚焦回胶囊时的程序化 `.focus()` 会抑制 Tooltip 自动打开，避免点击胶囊后凭空闪出提示框。
- **消除双重提示框**：移除单 shell 胶囊与多 shell 列表行标签上的原生 `title` 属性；非 shell 胶囊与列表行保留原有原生 `title`。
- **键盘与指针契约不变**：完整保留 `ArrowLeft`/`ArrowRight` 导航、`ArrowDown`/`Escape` 返回输入框、`Escape` 从列表回到胶囊、展开列表期间 `mousedown` 的 `preventDefault()` 及 Shadow DOM 指针处理。

### 5. 国际化

在 Web Shell 全部 5 套语言目录（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）中新增 4 个键：

- `tasks.hover.memory`
- `tasks.hover.outputJustNow`
- `tasks.hover.outputAgo`
- `tasks.hover.outputSize`

复用已有 5 语键 `tasks.running` 与 `tasks.detail.outputEmpty`。

## 风险与缓解措施

| 风险                                             | 缓解措施                                                                                                                       |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Windows 上 `powershell.exe` 探针较慢拖慢悬浮显示 | Tooltip 立刻显示命令与耗时；运行时探针异步执行、带防抖和 5s 缓存，既不阻塞弹出也不展示报错噪音。                               |
| 包装 Tooltip 破坏 `1 ↔ 2` shell 胶囊焦点保持    | 无论单/多 shell，胶囊外层始终保持同一 `Tooltip` / `TooltipTrigger asChild` 结构，由既有及新增单测钉住节点身份与焦点。          |
| 切换会话后旧请求晚到导致跨会话指标串味           | `App.tsx` 按 `connection.sessionId` 绑定回调并校验 `result.sessionId`；`ComposerTaskChips` 在回调变更时递增 epoch 并清空缓存。 |
| 阿拉伯语 RTL 重排命令参数与路径                  | `.shellTooltipCommand` 显式设置 `direction: ltr; unicode-bidi: isolate;` 并在 `rtl-code-direction.css.test.ts` 中钉住。        |

## 验证计划

1. 单元测试：
   - `client/utils/formatBytes.test.ts`
   - `client/components/ComposerTaskChips.test.tsx`（单 shell 悬浮、多 shell 单行悬浮、不批量并发、耗时与输出距今时间实时递增、防抖、5s 缓存命中、在途去重、失败/null/`outputError` 静默降级、切会话失效、任务结束清缓存、`1 ↔ 2` 焦点保持、Escape/键盘契约、多语言渲染）
   - `client/components/messages/ShellTaskDetail.test.tsx`（抽离 `formatBytes` 后的回归验证）
   - `client/components/rtl-code-direction.css.test.ts`（`.shellTooltipCommand` 的 LTR 守卫）
   - `client/i18n.test.ts`（`tasks.hover.*` 五语完整性与繁中字形校验）
   - `client/App.test.tsx`（`App` 在已连接时下发 `onReadShellRuntime` 并委托 `sessionActions.getTaskRuntime`、拦截不匹配 `sessionId`、断连时下发 `undefined`）
2. 静态检查与构建：
   - 在 `packages/web-shell` 运行 `npm run typecheck`、`npm run lint`、`npm run format:check` 与 `npm run build`（以及必要的跨包校验）。
3. 真实浏览器验收：
   - 在无头 Chromium 中真实渲染单 shell 与多 shell 列表的 hover Tooltip（覆盖亮/暗主题、`zh-CN` / `en` / `ar` RTL），检查截图与几何布局。

## 验收标准

- 悬浮在单个运行中 shell 胶囊上时，立即显示带 LTR 等宽命令（最多 3 行）与实时推进状态/耗时的自定义 Tooltip，不再出现浏览器原生 `title` 重复提示。
- 在单个 shell 胶囊或展开的多 shell 列表行上停留后，按需（经防抖、去重、5s 缓存）请求一次运行时详情，可用时静默补显常驻内存与输出活跃度。
- 展开多 shell 列表本身不触发任何运行时探针，只有悬浮/聚焦到具体某一行时才探测该单行。
- 断连/不支持的宿主以及探针失败或返回空数据时，静默退回仅展示命令与耗时，无报错、无加载闪烁。
- 全部单元测试、RTL CSS 守卫、五语 i18n 校验、类型检查、lint、格式化及真实浏览器视觉检查均通过。
