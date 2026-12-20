# Web Shell 关怀模式 ↔ 字号缩放跨片联动

[English](web-shell-care-font-sync.md) | [简体中文](web-shell-care-font-sync.zh-CN.md)

状态：已实现并完成本地验证（2026-12-17）

## 问题背景

Web Shell 适老化与字号可读性第一批切片合入后（`#20460` 字号缩放核心、`#20462` 对比度与次级排版缩放、`#20455` 一键关怀模式），仍存在跨片联动断层：

1. **关怀模式与 `FontScaleProvider` / xterm 的跨片联动断层**：`care-mode.css` 仅对少量手写选择器应用 `--web-shell-care-font-scale: max(var(--web-shell-font-scale, 1), 1.2857)`，而 `FontScaleProvider` 未感知关怀模式状态。用户单独开启关怀模式（字号偏好保持默认 `standard` = `1.0`）时，写入 `[data-web-shell-root]` 与 `[data-web-shell-portal-root]` 的 `--web-shell-font-scale` 仍为 `1`、`--web-shell-text-base` 仍为 `14px`，导致 S1/S2 覆盖的工具卡片、弹窗、增强表格、顶栏上下文、右侧面板、Tailwind 控件和 `TerminalSurface`（xterm 终端）全部停留在 `1.0x`。
2. **第一批的 2 条 P3 遗留**：
   - `web-shell.care-mode.spec.ts` 中 `if (afterMetrics.thinkingBtnHeight !== null)` 在轮次未展开时会静默跳过断言。
   - `ManagedAgentWebShell` 缺少对真实组件（非 mock）在 `StandaloneContext.Provider value={true}` + 持久化 `preference='system'` 下的直测，未直接验证 root 与 portal-root 的变量下发。

## 目标

1. **打通关怀模式 ↔ 字号缩放 / xterm 全量联动**：
   - 在 `packages/web-shell/client/care-mode/care-mode.ts` 导出统一常量 `CARE_MODE_MIN_FONT_SCALE = 1.3`，并同步 `care-mode.css` 中的 `--web-shell-care-font-scale: max(var(--web-shell-font-scale, 1), 1.3)`，与 `xlarge`（`1.3` / `18.2px` 正文）完全对齐，杜绝双重放大或落差。
   - 让 `FontScaleProvider` 通过 `useCareMode({ override: careModeEnabled })` 感知关怀模式状态，按 `effectiveScale = careModeActive ? Math.max(baseScale, CARE_MODE_MIN_FONT_SCALE) : baseScale` 计算有效倍率。
   - **不改写用户持久化的 `preference`**（`standard` / `system` / `large` 等）：关闭关怀模式后无缝恢复原有偏好；当用户显式选择更大档位（`xxlarge` `1.5`）或系统根字号倍率 > `1.3` 时，更大值优先生效。
   - 同步 `step`、`cycle`、`canDecrease`、`canIncrease` 在 `1.3` 下限下的边界语义：开启关怀模式且 `preference='standard'` 时点击 `A+` 直接推进到 `xxlarge`（`1.5`），不会停在仍被 `1.3` 托底的 `large`（`1.15`）造成“点了一下没变化”；处于下限时 `A-` 正确禁用且调用 `step(-1)` 不覆盖原偏好。
   - 通过 `FontScaleRootSync` 将 `effectiveScale` 同步下发到 `[data-web-shell-root]`、`[data-web-shell-portal-root]` 和 ShadowRoot host，自动驱动 `TerminalSurface.syncFontScale()` 重算 xterm `fontSize` 并执行 `fit()` 与 PTY resize。
2. **收口上述 2 条第一批 P3 遗留**（`web-shell.care-mode.spec.ts` 硬断言与真实 `ManagedAgentWebShell` 直测）。

## 范围边界

- **本片范围**：本设计覆盖关怀模式 ↔ 字号缩放同步；8 个交互卡片面的排版缩放与防裁切改造作为配套切片记录在 [web-shell-interactive-cards-typography.zh-CN.md](web-shell-interactive-cards-typography.zh-CN.md)。
- **与切片 5（S5）严格正交**：不修改 `packages/web-shell/client/styles/secondary-typography.test.ts`，也不修改 S5 负责的弹窗/二级面板样式表。
- **不新增 i18n 文案键**：避免增加 `web-templates` 文档运行时体积。
- **壳层接线极简**：仅在 `ManagedAgentWebShell.tsx` 中透传 1 行 `careModeEnabled={props.careMode}`（未传 prop 时保持对外层 `FontScaleProvider` 的 pass-through 复用，传入受控 `careMode` 时精准覆盖；`App.tsx` 无 `careMode` override prop，无需改动，直接经 `FontScaleProvider` 订阅本地 Care Mode 状态）。
- **标准许可文件头**仅添加在本片确有改动的关怀模式文件上；未改动关怀模式文件上的纯文件头改动已移除以保持评审 diff 聚焦。

## 方案与设计决策

### `font-scale.ts` 与 `font-scale-context.ts` 中的关怀模式托底

- `CARE_MODE_MIN_FONT_SCALE = 1.3` 单点定义于 `client/care-mode/care-mode.ts`，由 `font-scale.ts`、`font-scale-context.ts` 与 `FontSizeQuickSwitcher.tsx` 共同引用。
- `resolveFontScale(preference, { standalone, careMode })` 先按 `preference` 计算基础倍率（仅在 `standalone` 且 `preference === 'system'` 时读取 `documentElement` 根字号），开启 `careMode` 时返回 `clampFontScale(Math.max(baseScale, CARE_MODE_MIN_FONT_SCALE))`。
- `stepFontScalePreference`、`canStepFontScale` 与 `cycleFontScalePreference` 新增可选参数 `minScale`（默认 `FONT_SCALE_MIN = 1`）。当 `minScale > 1` 时基于 `effectiveScale = max(resolvedScale, floor)` 推进：
  - `direction > 0`：跳到首个严格大于 `effectiveScale` 的预设档位（在关怀模式 `1.3` 托底下，`standard`/`large`/`xlarge` 均一步跳到 `xxlarge` `1.5`）。
  - `direction < 0`：跳到满足 `< effectiveScale` 且 `>= floor` 的最大预设档位（`xxlarge` 退回 `xlarge`；在 `1.3` 下限时 `canDecrease` 为 `false`，`step(-1)` 直接无操作，避免改写用户原有的 `standard`/`large` 偏好）。
  - `cycle`：在关怀模式下从 `xxlarge` 回绕到首个 `>= floor` 的档位（`xlarge`）而非 `standard`，使折叠态 `Aa` 按钮的提示文案与点击结果一致。
- `FontScaleProvider` 新增可选 prop `careModeEnabled?: boolean`，并在 `FontScaleProviderParentContext` 中同时记录 `standalone` 与 `careModeEnabled`。嵌套 Provider（如 `ManagedStandaloneApp` 包裹 `ManagedAgentWebShell`）仅在 `careModeEnabled` 未指定或与父层一致时透传；若子壳显式传入受控 `careMode` override，则建立独立状态层以确保宿主覆盖必然生效。
- `useSyncFontScaleToElements` 的兜底 `useEffect` 同时检查 `data-web-shell-font-scale` 与 `--web-shell-font-scale`，保证在仅切换关怀模式（`scale` 变化但 `preference` 不变）时若 layout effect 早于 ref 挂载仍能正确补同步。

### 第一批 P3 遗留收口

- **`web-shell.care-mode.spec.ts`**：在采集 `afterMetrics` 前主动展开折叠的轮次摘要行，消除 `if (afterMetrics.thinkingBtnHeight !== null)` 静默跳过，改为硬断言 `expect(afterMetrics.thinkingBtnHeight).not.toBeNull()` 与 `>= 43.5`。同时新增关怀模式开启（`preference='standard'`）下对 root/portal `--web-shell-font-scale >= 1.29`、`--web-shell-text-base >= 18`、不写脏 `qwen-code-web-shell-font-scale`、关闭后恢复 `1.0` / `14px`，以及 `DialogShell` 弹窗真实计算字号放大的断言。
- **真实 `ManagedAgentWebShell` 直测**：新增 `packages/web-shell/client/typography/managed-shell-font-scale-system.test.tsx`，直接渲染非 mock 的 `ManagedAgentWebShell`，在 `StandaloneContext.Provider`（`true` 与 `false`）+ 持久化 `preference='system'` + 受控 `careMode={true}` 覆盖下验证 `[data-web-shell-root]` 与 `[data-web-shell-portal-root]` 的 CSS 变量同步。

## 风险与缓解

- **`care-mode.css` 双重放大风险**：`care-mode.css` 使用 `--web-shell-care-font-scale: max(var(--web-shell-font-scale, 1), 1.3)`，而 `FontScaleProvider` 写入 `--web-shell-font-scale: 1.3`（或更高），两者取最大值而非相乘，在独立关怀模式下严格保持 `18.2px`、在 `1.5x` 组合下严格保持 `21px`，已由单测与 Playwright 真实计算字号双重验证。
- **既有测试回归风险**：关怀模式组件、托管同步、构建产物、字号缩放、快捷切换、`ManagedStandaloneApp` 与终端界面相关测试均在新下限下回归验证。

## 验证计划与验收标准

1. 工作区 `npm run build` 与 `npm run typecheck` 全部通过。
2. 定向 Vitest 套件全部通过：
   - `client/typography/font-scale.test.ts`
   - `client/typography/font-scale-care-mode-sync.test.tsx`
   - `client/typography/managed-shell-font-scale-system.test.tsx`
   - `client/typography/FontSizeQuickSwitcher.test.tsx`
   - `client/typography/FontSizeSettingsControl.test.tsx`
   - `client/care-mode/*.test.{ts,tsx}`
   - `client/components/terminal/terminal-surface.test.ts`
   - `client/ManagedStandaloneApp.test.tsx`
3. 真实 Chromium Playwright 对生产 `vite preview` 产物验证（`web-shell.care-mode.spec.ts`、`web-shell.font-scale.spec.ts`，并在 `/data/tmp/ws-a11y-s4-shots/` 保存前后对比截图）。
4. `prettier --experimental-cli --check`、增量 ESLint/Oxlint、diff-scoped TS 与测试体积门禁全部通过。
