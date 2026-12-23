# Daemon 与 Managed Web Shell 共享终端表面层

[English](terminal-surface-sharing.md) | [简体中文](terminal-surface-sharing.zh-CN.md)

状态：已在本 PR 实现（Managed/Daemon 右栏统一工程的 S8 切片）。

## 问题陈述

Web Shell 有两个终端面板：

- `packages/web-shell/client/components/terminal/TerminalPanel.tsx` —— Daemon
  终端标签页，通过 bearer 子协议连接 daemon 的 `/terminal` WebSocket，并受共享
  可用性控制器门控。
- `packages/web-shell/client/components/managed/ManagedTerminalPanel.tsx` ——
  Managed 终端对话框，通过按连接签发的 ticket 连接 Managed relay，并带准入拒绝
  分类。

两者内嵌了逐行复制的同一套 xterm 表面逻辑：终端创建与挂载、主题应用、
fit/resize 观察、输入接线、控制帧解析（`snapshot` / `exit` / `error`）、本地化
提示、快照回放及其后的终端替换、协议不匹配分支。约 180 行重复。主题、i18n、
resize 行为或回放语义的每次修复都要改两遍，而且两份副本已经漂移（例如 Managed
侧只在快照送达后重置重连退避、替换时容忍回放后的 socket 关闭；Daemon 侧在
socket 打开时重置退避、替换要求同一条活 socket）。

统一工程（S1–S8）要求一套 UI 加两套数据适配器。S8 负责终端：共享终端 UI 与
交互层，保留两套独立的传输与 PTY 生命周期。

## 现状

- 今天已共享：`components/terminal/terminal-protocol.ts`（控制帧前缀、重连
  上下界、不可重试关闭码、xterm 主题、daemon 子协议常量）。Managed 面板已经从
  它导入。
- 上游已抽取：xterm runtime 经 `use-terminal-runtime.ts` /
  `terminal-runtime.ts` 懒加载（构造器加内联样式），加载中与加载失败态由各面板
  渲染。该拆分保留；表面层不得静态导入 xterm，否则会把库拉回急切加载的 chunk。
- 重复：上文列出的表面机制，分别在两个面板的挂载 effect 里。
- 刻意不同（且有测试钉住）：传输/鉴权、重连策略、释放投递、标签页 vs 对话框
  外壳、焦点与输入门控。
- `managed-terminal-protocol.ts` 重复声明了 `terminal-protocol.ts` 已导出的
  `qwen-ws` / `qwen-bearer.` 常量。

## 目标

1. 两个面板共用一份 xterm 表面层（渲染 + 交互）实现。
2. 两侧行为零变化：今天存在的每处差异，要么本来完全一致而共享，要么通过窄
   选项保留。
3. `TerminalPanel` 与 `ManagedTerminalPanel` 的公开 props 不变，S1 的组合接线
   （`App.tsx`、`ArtifactPanel.tsx`、`ManagedSessionsPage.tsx`）不受影响。

## 范围边界

- 不改 `App.tsx`、`ArtifactPanel.tsx`、`ManagedSessionsPage.tsx`（入口接线归
  S1）。本切片不引入新的组合模块。
- 不改 daemon 或 relay API；不改鉴权与租户隔离。
- 不新增用户可见功能；这是一次保持行为平价的去重。

## 方案

### 新共享模块：`components/terminal/terminal-surface.ts`

`TerminalSurface` 类持有 xterm 渲染与交互层：

- 终端创建（选项、FitAddon、primary-DA CSI 处理器）与挂载到面板容器；
- 创建时与 `setTheme` 时的主题应用；
- 输入接线（`onData`）带活跃度门控，回放替换后重新接线；
- `sendResize()`（socket 打开时发 resize 控制帧）、`fit()`、`refresh()`、
  `focus()`、`blur()`；
- 防抖 ResizeObserver；
- 控制帧解析与本地化提示（重连中、已丢失、已退出、错误、协议不匹配）；
- 快照回放恢复：构建后继终端、回放、在守卫下替换、销毁前任、重新 fit 与
  聚焦；
- 协议不匹配分支（release 帧、提示、close 4002）；
- `ended` 标志，以及供面板使用的 `armSnapshot()` / `abortRestore()` /
  `dispose()` 生命周期钩子。

表面层从不创建 WebSocket、从不签发 ticket、从不决定重连或释放策略。它通过
`runtime` 选项接收 xterm 构造器（其余仅类型导入），也从不导入 xterm CSS；
`runtime.styles` 注入与加载中/加载失败态仍由各面板负责。它接收一个窄选项
对象：

| 选项                     | 用途                  | Daemon                | Managed         |
| ------------------------ | --------------------- | --------------------- | --------------- |
| `runtime`                | 懒加载的 xterm 构造器 | 已加载 runtime        | 已加载 runtime  |
| `container`              | 挂载目标              | 标签页 div            | 对话框表面 div  |
| `theme`                  | 初始 xterm 主题       | 当前主题              | 当前主题        |
| `translate()`            | 实时 `t` 访问器       | `tRef.current`        | `tRef.current`  |
| `getSocket()`            | 当前活 socket         | `wsRef.current`       | `wsRef.current` |
| `sendInput(data)`        | 传输层输入发送        | ws 二进制发送         | ws 二进制发送   |
| `isActive()`             | 输入/焦点门控         | `activeRef.current`   | 省略（恒 true） |
| `allowRestoreAfterClose` | 替换守卫接受空 socket | false                 | true            |
| `onSnapshot()`           | 退避重置钩子          | 省略                  | 重置重连延迟    |
| `onProtocolMismatch()`   | 后端标志钩子          | 置 `releaseRequested` | 省略            |

### 面板保留各自的传输与 PTY 生命周期

- 两侧共同：懒加载 runtime 门控（`useTerminalRuntime`）、内联样式注入、加载中
  与加载失败指示。
- Daemon：可用性门控（`waitUntilAvailable`、订阅即关闭、关闭时 check）、
  `enabled` 门控与脱离释放回调注册表、bearer 子协议与 URL 构造、带 `release=1`
  的释放专用 socket、打开时重置退避、严格替换守卫、`active` 标签页 effect、
  初始 fit 重试。
- Managed：带 Escape/外部交互守卫与焦点恢复的 Dialog 外壳、ticket 签发与
  `admissionRefused` 分类、快照送达时重置退避、容忍空 socket 的替换守卫、丢失
  提示、专用释放连接（ticket + release 帧、4004 确认、三次有界重试），以及
  `releaseRequested` / `releaseDelivered` / `connectStarted` 的卸载逻辑。

### 行为平价表（保留的差异）

| 方面         | Daemon                              | Managed                         |
| ------------ | ----------------------------------- | ------------------------------- |
| 鉴权         | `getDaemonToken()` 的 bearer 子协议 | 按连接 POST ticket              |
| 连接门控     | 共享可用性控制器                    | 准入拒绝分类                    |
| 退避重置     | socket 打开时                       | 快照送达时                      |
| 回放替换守卫 | 要求同一条活 socket                 | 也接受空 socket                 |
| 丢失提示     | 无（静默停止）                      | 显示并覆盖重连中提示            |
| 释放传输     | `release=1` socket，感知可用性      | ticket + release 帧，4004，3 次 |
| 不匹配副作用 | 置 `releaseRequested`               | 仅 `ended`                      |
| 焦点 / 输入  | 按活动标签页门控                    | 恒开                            |
| 外壳         | 标签页（`enabled` / `active`）      | 带关闭守卫的对话框              |

### 协议常量去重

`managed-terminal-protocol.ts` 不再重复声明 `qwen-ws` / `qwen-bearer.`，改用
`terminal-protocol.ts` 的 `WS_AUTH_SUBPROTOCOL` /
`WS_BEARER_SUBPROTOCOL_PREFIX`。ticket 仍原样提供（不再编码）；
`newManagedTerminalId` 仍归 Managed 专有。

## 设计决策与理由

- **用类，不用 hook。** 两个面板都在挂载 effect 内用自己的 ref 与定时器驱动
  表面层；在该 effect 里创建的普通类实例与现有代码一一对应，且让共享层不沾
  React。
- **用选项，不用继承。** 上表的后端差异都是小钩子，不是两个子类；继承会把
  表面层重新拆成两半。
- **生命周期留在面板。** 重连与释放策略正是两个后端真正不同、且现有测试钉住
  行为的地方；把它们搬进共享层会迫使刻意不同的语义合并，改变 Daemon 体验。
- **不新增合成表面层套件，改用定向钉住。** 两个面板套件以不同选项组合（严格 vs
  容忍空 socket 的守卫、门控 vs 恒开的输入、两套提示）执行被搬移的机制，但变异
  探针表明它们并未触达每条被搬移的行（主题切换、语言活性、snapshot 退避重置、
  release 次数/次序）。这些缺口用既有套件内的定向用例加一个 URL 构造器小单测
  补齐，而不是用合成套件重复面板；视觉证据由复现生产挂载的夹具提供。
- **两侧都用活性翻译（R1-1）。** 共享 `translate` 契约承诺活性；基线 Daemon
  面板因 effect 不随语言切换重跑而把提示冻结在挂载时语言。现两侧都传
  `tRef.current`，契约成立、提示跟随界面语言。这是相对基线唯一刻意的行为差异
  （属语言修复，非终端机制变化）；终端机制平价不变。
- **`ended` 在表面层之外只读。** 面板经 `markEnded()` 标记终端态；表面层在
  exit/mismatch 帧时自行置位。

## 风险

- 挂载 effect 是精密状态机；守卫放错位置可能泄漏 PTY 或丢掉回放。缓解：生命
  周期语句按原顺序留在面板里，两个现有套件（约 45 条用例）加页面级能力 dips
  用例必须原样通过。
- 共享提示可能意外改变 Daemon 输出字节。缓解：Daemon 从不调用丢失提示路径，
  不匹配提示在两侧保持无颜色原形。

## 验证计划

1. 单测：`TerminalPanel.test.tsx`、`ManagedTerminalPanel.test.tsx`、
   `managed-terminal-protocol.test.ts`，以及 `ManagedSessionsPage.test.tsx` 内
   的终端用例（仅回归，不改该文件）——改前改后全绿。
2. 新钉住用例：Daemon 标签页失活不得释放或关闭 PTY；Daemon 重连提示跟随连接中
   的语言切换；Daemon 主题切换不重挂载即落到活终端；Managed 会话/终端 id 变化
   恰好一次、且在 close 之前释放旧 PTY 并签发新 ticket；Managed 收到 snapshot
   后退避回到下限；夹具 URL 构造器对裸 origin 与尾斜杠 origin 解析一致。
3. 仓库根 `npm run build`、`npm run typecheck`、`npm run bundle`；改动文件定向
   lint/format。
4. 真实浏览器（Chromium，桌面与移动视口）对接由本分支 bundle 启动的真实
   daemon：打开终端、执行命令、切走标签页再切回（内容保留、无释放）、关闭标签
   页（观察到释放）。Managed 面板以生产组件挂载，provider 的 ticket 端点是本地
   桩、WebSocket URL 指向同一个真实 daemon 终端端点（本机没有 Managed relay）；
   Escape/背景点击不得关闭、关闭控件必须释放、换会话必须释放旧 PTY。夹具复现
   生产挂载（作用域 Web Shell 根、portal-root provider、主题类、全局样式表、
   viewport meta），控件在模态对话框打开时仍可点击；daemon 须以
   `--allow-origin <页面 origin>` 启动、夹具 URL 须带 `cwd`。夹具边界在 E2E
   报告中如实披露。

## 验收标准

- 两个面板都经由 `TerminalSurface` 渲染；面板文件里不再残留重复的表面机制。
- 全部现有终端用例原样通过；新增钉住用例通过。
- build、typecheck、bundle 全绿。
- 真实浏览器证据：两侧切换标签页都保留活 PTY；失焦（Escape/背景/非活动标签
  页）从不释放；真正关闭与换会话恰好释放一次。
- 公开 props 与 S1 归属文件未被改动。

## 开放问题

- S8 无。接入共享右栏容器的入口接线随 S1 落地；本 PR 保持两个面板的导出与
  props 稳定以供其使用。
