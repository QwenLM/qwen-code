# Web Shell 在不支持平台上的底栏入口

[English](2026-12-10-web-shell-mobile-footer-entries.md) | [简体中文](2026-12-10-web-shell-mobile-footer-entries.zh-CN.md)

> 状态：在本变更中实现。范围仅限 Web Shell 客户端（`packages/web-shell/client`）。
> 不改动 daemon、协议或桌面中继安装器。

## 1. 问题

侧边栏底栏（以及 rail 布局下的「更多」菜单）在所有非桌面壳平台上默认暴露两个
浏览器本地桥：

- **本地文件**（`LocalFilesControl`，`localFiles`）通过 File System Access API
  （`window.showDirectoryPicker`）把查看者本机的一个目录挂载给会话。
- **使用这台电脑**（`DesktopRelayControl`，`desktopRelay`）通过
  `node-repl-mcp desktop-relay install` 安装的回环中继
  `http://127.0.0.1:47821`，把查看者自己的桌面借给会话。

在大多数手机上，这两个入口都无法工作：

- iOS/iPadOS 浏览器（全系 WebKit）以及未提供 `window.showDirectoryPicker` 的移动
  浏览器无法挂载真实用户目录，因此本地文件总是落在 `unsupported-browser`（纯 http
  下则是 `insecure-context`）。现有文案让用户「使用 Chrome 或 Edge」，在手机上
  不可办——iOS Chrome 同样是 WebKit。（而在安全源上实际暴露 `window.showDirectoryPicker`
  的移动浏览器，如 Chrome for Android 132+，必须保留这一可用入口。）
- 桌面中继安装器仅支持 macOS（`packages/node-repl/src/desktop-relay/cli.ts`
  对 `process.platform !== 'darwin'` 直接拒绝），且 iOS 无法运行 Node + launchd
  回环服务，也无法授予跨 App 屏幕控制。手机上该入口会一直探测
  `127.0.0.1:47821`，并展示一条永远跑不通的 macOS `npx … install` 命令。
  Windows 与 Linux 桌面同样装不上中继，存在相同的死入口。

桌面壳已经隐藏了这两个入口，因为它自己的回环 daemon 直接就能访问本地磁盘与桌面。
同样的「不要渲染死入口」推理从未扩展到移动端或非 macOS 桌面。

## 2. 现状（已在父提交核实）

- `WebShellSidebar.tsx` 导出 `DEFAULT_FOOTER_ITEMS` 与
  `DESKTOP_DEFAULT_FOOTER_ITEMS`（后者过滤掉 `localFiles` 与 `desktopRelay`）。
  内部 `footerItems` memo 使用
  `footer?.items ?? (isDesktopShell() ? DESKTOP_DEFAULT_FOOTER_ITEMS : DEFAULT_FOOTER_ITEMS)`。
- `main.tsx`（独立壳）**显式物化完整默认列表**并作为 `sidebar.footer.items`
  传入，因此部署应用走的并不是侧边栏内部兜底分支。
- 嵌入式 `App` 把缺失的 `footer.items` 归一化为文档约定的 `['collapse']`
  安全网。它与独立壳的完整列表有意不同：嵌入宿主逐项开启底栏功能，部分
  sidebar 配置不能替宿主额外开启设置、主题、状态视图或桥接。宿主显式条目
  保持优先。§19 取代了原先「两处构造点共享平台过滤」的要求：嵌入兜底只有
  collapse，不含任何受平台门控的条目，对它做过滤是空转（§4.2）。
- `DesktopRelayControl` 由 `window.isSecureContext`、daemon 的
  `client_mcp_over_ws` 特性与工作区路由计算 `blocker`，并在弹层打开或连接存活时
  按间隔轮询 `probeDesktopRelay()`。`deriveDesktopRelayStatus` 把 blocker 映射为
  `phase: 'unavailable'`。
- `LocalFilesPanel` 是 prop 驱动的；`LocalFilesControl` 与
  `ManagedLocalFilesControl` 都渲染它。insecure-context 阻断提供复制
  `ssh -L …` 隧道命令。
- 本地文件文案位于全局 i18n 目录（`i18n.tsx` 的 EN，加上 `i18n-zh-cn.ts`、
  `i18n-zh-tw.ts`、`i18n-ru-part3.ts`、`i18n/ar-interactive.ts`）；
  `LOCAL_FILES_MESSAGE_KEYS` 驱动 en↔zh 平价测试。桌面中继文案是
  `DesktopRelayControl.tsx` 内部按语言内联的 `COPY` 记录。

## 3. 目标与非目标

目标：

- 在功能永远无法工作的平台上，默认不渲染本地文件与使用这台电脑。
- 当宿主在不支持的平台上显式强制某入口时，用准确的阻断态降级，而不是给出误导命令，
  并停止无意义的探测。
- 保持既有的显式 `footer.items` 覆盖契约不变。

非目标：

- 不改 daemon/协议，也不做跨设备「该会话已绑定中继」的可见性（手机查看一个 Mac
  中继已在别处批准的会话）。那是独立功能。
- 不改中继安装器、File System Access 桥、工具面、信任门禁或工作区路由。
- 不用视口宽度或 `(pointer: coarse)` 来隐藏：桌面窄窗口或触摸屏 Windows 笔记本
  必须保持桌面行为。

## 4. 提议的变更

### 4.1 平台检测（新增 `utils/platform.ts`）

对 `navigator` 的小型读取，测试提供平台夹具：

全部读取通过同一共享 helper（`getNavigatorPlatform()`，`LocalFilesControl`
也复用它来派生按 shell 区分的 daemon 启动命令）解析平台字符串：优先取非空的 UA-CH
`userAgentData.platform`，否则取 `navigator.platform`（空的 UA-CH 平台
按「缺失」处理，而不是当作空白答案）。

- `isMobilePlatform()`：iPhone/iPad/iPod 或 Android UA、
  `userAgentData.mobile === true`、明确的 iPhone/iPad/iPod/Android 平台
  字符串，或 `Macintosh`/`Mac OS X` UA 且 `maxTouchPoints > 1`、同时平台
  字符串为空或为 Mac 类（iPadOS 桌面模式 Safari 报告 `MacIntel`）时为真。
  明确的非 Mac 平台会挡住该 Mac-UA 触控启发式，因此带 Mac 类 UA 的触控
  Linux/Windows 桌面不会被判为手机。不会仅凭匿名的 ARM Linux 与触控信息
  就推断为手机，因为这些信号也可能描述 ARM Linux 桌面。证据不足的输入会
  保留本地文件，而不硬判为手机。
- `isDesktopMacPlatform()`：仅当非移动端且平台为 macOS（`Mac` 平台字符串）
  时为真。`Macintosh`/`Mac OS X` UA 只作为缺少平台字符串时的回退；非空的
  非 Mac 平台信息优先于该 UA。

检测键于 OS/浏览器，绝不键于布局，因此桌面触摸笔记本与窄窗口不受影响。
渲染期间需要结果的组件用 memo 捕获一次；平台变化不会在无关重渲染时静默
改变已挂载面板，或重启中继探测。

### 4.2 单一默认底栏解析器（`footerDefaults.ts`）

把 `DEFAULT_FOOTER_ITEMS` 移入新增的 `components/sidebar/footerDefaults.ts`，
并在那里新增 `resolveDefaultFooterItems()`。此抽取让 `WebShellSidebar.tsx` 保持在
其 TS 行数棘轮上限之下（棘轮只允许上限下调，并要求超限文件抽取 helper）。侧边栏
重新导出这两个名字。原先导出的 `DESKTOP_DEFAULT_FOOTER_ITEMS` 在父提交上有两个
消费者——独立壳显式物化的底栏列表，以及侧边栏自身的内部兜底——本次改动把两处都
改接 `resolveDefaultFooterItems()`，此后该常量再无读取方。它从来不在包的公开
`exports` 之列，因此已被移除（§11）；重新导出面即剩下的两个值名字，外加
`WebShellSidebarFooterItem` 类型（§19）。桌面壳规则位于
`resolveDefaultFooterItems()` 内部，而不是一个单独的常量。

`resolveDefaultFooterItems()` 过滤传入的默认列表，独立壳与直接挂载的侧边栏都提供
完整列表。桌面壳移除两个桥接入口（即便存在 `window.showDirectoryPicker`），移动端
在缺少 `typeof window.showDirectoryPicker === 'function'` 且来源不是不安全上下文
（`window.isSecureContext === false`）时移除本地文件，非 macOS 平台移除使用这台电脑。

嵌入式 `App` 归一化刻意**不**作为调用方：它保留固定的 `['collapse']` 兜底（§19）。
解析器的每条谓词都只针对 `localFiles` 或 `desktopRelay`，因此传入 `['collapse']`
永远不可能改变参数——只会在一个必须保持固定的位置平添五次环境读取与一次新数组分配。
过滤同样绝不会向更小的列表添加条目。

两个移动端例外都是为了保住可用路径。选择器例外在 Chrome for Android 132+ 等
安全源自带目录选择器的移动浏览器上保留可用入口。不安全来源例外之所以必要，是因为
`window.showDirectoryPicker` 仅在 `[SecureContext]` 下暴露：在二维码配对所用的
明文 HTTP 局域网来源上，选择器缺失的原因是部署而非浏览器，
`detectLocalFilesCapability()` 也正是为此刻意「先诊断来源，再诊断浏览器」。
在那里隐藏入口会把面板的 HTTPS 恢复指引（§4.5——移动端仅展示指引文字，不渲染 SSH
复制按钮）一并藏掉，属于对基线本来渲染的恢复路径的回归。用 `=== false` 而非 `!window.isSecureContext`，可让从未
设置该标志的调用方（jsdom、SSR）保持安全来源下的既有行为。两个例外都完全不改变
非 Chromium 桌面浏览器的既有行为。

宿主显式传入的 `footer.items` 绕过该解析器并继续优先，与今天完全一致。
`WebShellSidebarFooterItem` 定义在 `footerDefaults.ts` 并由 `WebShellSidebar.tsx`
重新导出（§19），依赖严格为组件 → helper，模块图完全无环——连「首个值导入就会变成
真环」的纯类型回边也不复存在。

### 4.3 Managed 本地文件保持能力门控

Managed 控制面 relay 只改变传输，不改变目录授权：浏览器 hook 仍调用
`pickDirectoryHandle`，并使用共享的 `showDirectoryPicker` 能力探测。既有
Managed 设计同样要求用户显式选择目录，并把 Safari 缺少 File System Access
支持列为阻断条件。

因此 Managed 入口不再只因 OS 分类而消失。没有目录选择器的移动浏览器中，
共享面板按实际的 `unsupported-browser` 能力阻断展示移动端恢复文案，且不提供
连接动作。桌面 Chromium 行为与 transport 可用性守卫保持不变。

### 4.4 桌面中继 unsupported-platform 阻断（`DesktopRelayControl.tsx`）

- 给 `DesktopRelayBlocker` 增加 `'unsupported-platform'`，在
  `!isDesktopMacPlatform()` 时最先选择（平台根本无法承载中继，比安全上下文或
  daemon 特性检查更根本）。
- 该阻断下把探测间隔强制为 `0`，不发出任何 `127.0.0.1:47821` 请求。
- 给每个内联语言增加 `desktopRelay.blocker.unsupportedPlatform` 文案：中继只在
  macOS 桌面运行，请使用 Mac。由于 phase 为 `unavailable`，面板本就只渲染阻断
  段落——不会进入 `missing`/`unknown` 的安装与断开命令块。

### 4.5 本地文件移动端文案（`LocalFilesPanel.tsx` + 目录）

在移动端（`isMobilePlatform()`），两个能力/上下文阻断分别采用准确文案，取代不可办的
桌面指引：

- `unsupported-browser`：渲染 `localFiles.blocker.mobileUnsupported`（「当前移动
  浏览器无法挂载本地目录。请在桌面电脑上使用 Chrome 或 Edge 打开 Web Shell。」），
  并复用现有的「未连接」状态标签，不再在建议改用桌面的正文上方显示永久的
  「当前环境不可用」。
- `insecure-context`：渲染 `localFiles.blocker.mobileInsecureContext`（「当前页面
  不是安全上下文，浏览器不会授予本地文件访问权。请在 Android 上使用 Chrome 132+
  通过 https 打开 Web Shell，或在桌面电脑上使用 Chrome 或 Edge（iOS 浏览器不支持目录
  访问）。」），保持「当前环境不可用」状态与 tooltip，并隐藏 SSH 隧道复制按钮（手机上
  不可办）。直接点名 Android 上的 Chrome 132+ 并明确说明 iOS 浏览器不支持目录访问，
  避免引导 iOS 或低版本 Android 用户走无效的 HTTPS 重试，同时为 Android Chrome 132+
  指明有效恢复路径，且不提及已隐藏的 SSH 按钮。

其他阻断（`unsupported-daemon`、`workspace-ineligible`、`workspace-resolving` 与
`cross-origin-frame`）保持既有文案与恢复动作——`cross-origin-frame` 只在安全上下文且
存在 `window.showDirectoryPicker` 时才由 `detectLocalFilesCapability()` 产生，因此
「在新标签页中打开」正是有效的恢复路径。两个新键均加入 EN 与全部四个非 EN 语言
（在 `i18n.tsx` 与 `i18n-zh-cn.ts` 中通过 `import.meta.env.MODE === 'transcript'`
从只读导出产物裁剪，使交互专用文案对导出渲染器零字节增量），不新增会话阶段或平行
状态标签。平台结果与其他新增渲染期读取一样使用 memo。

## 5. 受影响文件

- `packages/web-shell/client/utils/platform.ts`（新增）+ `platform.test.ts`（新增）
- `packages/web-shell/client/components/sidebar/footerDefaults.ts`（新增）
- `packages/web-shell/client/components/sidebar/WebShellSidebar.tsx`
- `packages/web-shell/client/main.tsx`
- `packages/web-shell/client/App.tsx` —— 已不再改动：§19 恢复了其嵌入式
  `['collapse']` 字面量，该文件与 main 逐字节一致
- `packages/web-shell/client/components/ManagedLocalFilesControl.tsx`
- `packages/web-shell/client/components/DesktopRelayControl.tsx`
- `packages/web-shell/client/components/LocalFilesControl.tsx`
- `packages/web-shell/client/components/LocalFilesPanel.tsx`
- `packages/web-shell/client/i18n.tsx`、`i18n-zh-cn.ts`、`i18n-zh-tw.ts`、
  `i18n-ru-part3.ts`、`i18n/ar-interactive.ts`
- 测试：`App.custom-sidebar.test.tsx`、`main.test.tsx`、
  `build-artifact.test.ts`（main 上已存在；§17 新增 transcript 裁剪用例）、
  `WebShellSidebar.local-files-footer.test.tsx`、
  `DesktopRelayPanel.test.tsx`、`LocalFilesControl.test.tsx`、
  `LocalFilesPanel.test.tsx`、`ManagedLocalFilesControl.test.tsx`
  （早期轮次曾下调 `scripts/ts-file-size-ratchet.json` 中 `WebShellSidebar.tsx`
  的实测上限；main 合入 `#20227` 将该文件缩至 11,305 行后，§18 已将该文件恢复为
  main 版本，本 PR 不再触碰全局共享棘轮文件）

另有两套未改动但受影响的套件计入 §11/§12/§14–§18：`i18n.test.ts` 语言平价套件，
其 `localFiles.*` 扫描由 EN 目录推导，因此自动纳入新增的
`localFiles.blocker.mobileUnsupported` 与 `localFiles.blocker.mobileInsecureContext`
两键——该扫描比对的是 en 与 zh-CN，而移动端文案的五语言门禁是已改动的
`LocalFilesPanel.test.tsx` 中两个 `WEB_SHELL_LANGUAGES` 用例——以及独立的
`local-files/capabilities.test.ts` 目录选择器能力套件。它们与上面列出的九个改动
测试文件共同构成十一个受影响套件（§17 把 `build-artifact.test.ts` 纳入受影响集合
前为十个）。

## 6. 验证

带桩 `navigator` 的确定性 vitest 门禁覆盖：检测、默认解析器在 mac 桌面 / 非 mac
桌面 / 移动端 / 桌面壳 / 显式覆盖各形态、中继阻断与不探测行为，以及五种已发布
语言的移动端文案。通过嵌入式 `App` 的集成测试覆盖仅收起的默认值与显式条目
优先级，而不是只调用解析器。重复渲染夹具钉住 memo 化平台快照，Managed 控件
覆盖其移动端能力阻断路径。既有桌面中继控制测试桩一个 macOS 桌面，使其探测
断言仍然承重。真实浏览器验证仍需独立与嵌入 harness；真机 iPhone、macOS 与
Windows 检查保持手工。

## 7. 待定问题

维护者已批准在所有非桌面 macOS 平台隐藏 `desktopRelay`，并在从 `origin/main`
切出的干净分支上实施。

仍有一项待人工签核：§10 披露的匿名 ARM 覆盖边界（评审线程 R1-1/R6-1）。保守限缩
是用户的明确决定，本次改动刻意不覆盖该形态，而不是仅凭 ARM + 触控就猜成手机；
该披露边界仍需维护者接受。机器人 resolve 这两条线程不等于已获批准。

## 8. 行内评审的跟进修正

平台分类现在把底层设备/平台名称与 User-Agent 分开读取。`Macintosh` UA 与
触屏共同存在时视为移动端证据，而不是 macOS 桌面证据；桌面 Mac 的判定同样
优先排除移动端分类。因此 Windows 触屏笔记本不会仅因有多个触控点就被当作
手机。如果设备同时伪造了全部识别信号，宿主仍可显式配置自己的底栏项；
平台识别是易用性护栏，而不是安全边界。

独立壳测试现在直接核对其真实 `StandaloneApp` props：请求桌面网站的 iPhone
不获得两个本地桥接入口，而 macOS 桌面会保留两者。嵌入宿主的最小底栏兜底
仍不替换为完整独立菜单，显式 `footer.items`（包括空数组）保持优先。棘轮
上限下调到实测的 12104 行，不为文件抽取消耗留下隐蔽的行数余量。

macOS 上出现 insecure HTTP 访问时，仍保留可操作的 secure-context/SSH 指引，并允许正常
探测；非 mac 平台只给出 macOS 限制说明，且不发起探测。新优先级测试明确
检查两个方向，而不是只凭条件表达式目测为正确。

本轮的平台分类、独立壳接线与中继优先级三个测试文件共执行并通过了 78
条测试。对抗式变红/恢复验证分别证明：回退平台修复、用旧常量替换 resolver、
删除 Android 平台提示识别、移除独立壳的 memo 化、以及把 insecure-context
放到最高优先级，都会使对应的目标测试失败。之后逐文件恢复并核对字节。
浏览器 harness 还覆盖桌面版 iPhone（Macintosh UA、iPhone
平台、5 个触点），并禁用 `showDirectoryPicker`，避免桌面 Chromium 意外提供
与移动端不符的能力。记录中会同时保留分类器结果与中继面板文案。这些是
Chromium/WebKit 模拟环境，不等同于实机 iOS、macOS 或 Windows 验证。

## 9. 独立对抗验证后的跟进

独立验证发现，非空的 Linux `navigator.platform` 与 Macintosh UA 并存时，
UA 回退仍把平台判作 macOS 桌面。该问题不是仅阅读测试名推断出来的：验证器
以真实 Linux WebKit 中的浏览器信号调用生产分类函数并计算底栏解析结果，观察到
中继入口被保留。新增夹具同时约束两个分类函数，并在旧实现上让
`isDesktopMacPlatform()` 获得目标失败（`AssertionError: expected true to be false`）。
现在以明确的非 Mac 平台信息优先，仅在没有平台信息时才用 UA 回退；明确的
Macintosh 平台仍可识别。

浏览器矩阵新增了真实 WebKit 上的 Linux 平台 / Macintosh UA 冲突场景，以及
真实 Chromium 上的 Android 桌面版网站场景。两者都记录浏览器中实际观察到的
navigator 信号，以其调用生产分类函数，并检查独立壳默认入口：Linux 冲突场景保留
本地文件而隐藏中继；Android 桌面版网站隐藏两个入口。移动标志独立于桌面 UA
断言，避免 UA-CH 缺失或 `mobile:false` 定义错误而静默绕过目标场景。

## 10. 匿名平台信号的边界与共享面板输入

后续评审要求在缺少 UA-CH 时把 ARM Linux 和多点触控当作 Android 回退信号，
但这些信号同样可能来自触屏 ARM Linux 桌面上的 Firefox，无法可靠区分。
用户明确选择保守处理：**不作无依据的推断**。因此 `isMobilePlatform()` 对这类
模糊输入不判为手机，默认菜单仍保留本地文件；桌面中继则仍要求明确的
Mac 证据。已有明确 iPhone、Android 信号的行为保持原样。

这些模糊输入仍保留桌面浏览器指引与可恢复的 insecure-context SSH 指引。
因此，提议的 ARM 回退只能作为**已记录的覆盖边界**，不能宣称所有缺少
UA-CH 的 Android/Firefox 环境都已被识别。此处返回桌面状态是刻意不区分
设备，并不证明这类手机一定能够挂载目录。平台检测依然是易用性启发式
判断，而不是操作系统身份证明或权限边界。

`LocalFilesPanelProps.mobile` 现在是可选的平台状态输入。两个容器传入已经为
tooltip 计算好的值，因此触发器与面板主体不再各自作出不同的操作系统判断。
面板接受显式 `false`，而不是回退成手机分类。省略该字段时，面板仍保留首次
挂载时的 navigator 回退快照，不向公共接口新增必填参数。面板测试使用 iPhone
平台并传入 `mobile={false}` 断言桌面指引；独立控件测试断言手机上真实的
「未连接」tooltip。

分别为没有其他识别信号的 mobile UA-CH 标志、平台字符串为空的 macOS UA，
以及保留桌面默认项的歧义 ARM 触控输入补充了独立夹具。目录选择器能力由
local-files 能力套件覆盖，而不是这些 resolver 夹具。删除相应守卫或去掉
tooltip 实参后，都观察到了目标断言失败。此边界下三个直接受影响的测试文件共通过 **159 条**测试。
浏览器验证还覆盖普通与显式 insecure-context 的匿名 ARM 输入，确认保留桌面恢复
文案与 SSH 复制操作，而不是声称识别出无法证明的 Android。浏览器中的
`secureContext: false` 是刻意注入的值，因此该场景验证的是实际 UI 分支，而不是
真实的 LAN/HTTP 配对。模拟 Firefox UA 及其他输入也不等于验证了真实
Firefox、手机硬件或目录授权对话框。

另有一处文案边界在此披露而非修复。`localFiles.blocker.mobileUnsupported` 只说移动
浏览器无法挂载目录并指向桌面 Chrome/Edge；与其兄弟键 `mobileInsecureContext` 不同，
它没有给出 Android 上升级到 Chrome 132+ 这条路径。对安全来源下的 pre-132 Android
浏览器，该陈述为真但不完整。该形态经独立壳默认底栏不可达——选择器缺失且来源安全时
`localFiles` 已被隐藏（§4.2）；但经宿主显式 `footer.items`、以及无平台门的
`ManagedLocalFilesControl` 渲染面板时可达。收口需要改写全部五种已发布语言的该键，
故记录为延后的 Suggestion，不在本次改动中扩大范围。

## 11. 跟进：显式平台优先与空 UA-CH 平台值

对抗审计复现了两类独立于已披露匿名 ARM 边界的分类缺陷。Macintosh UA 加多点触控
曾覆盖明确的非 Mac `platform`，导致桌面 Local files 被隐藏；现在 Mac 触控回退仅在
所选平台为空或为 macOS 时生效。此外，UA-CH 允许以 `platform: ''` 表示不提供该值。
空字符串不再遮蔽有效的旧式 `navigator.platform`，分类器会回退读取它。因此，明确的
Android 平台会被判为移动端，明确的非 Mac 平台不会保留 Desktop Relay 或发起回环探测，
而桌面模式的 iPad 行为保持不变。Android 上 Local files 是否真被隐藏，还取决于
§14 与 §17 后加的选择器与不安全来源两个例外；此处原先记录的「Android 隐藏
Local files」平铺措辞早于那两个例外。§8 的 12104 行上限属于那一轮的历史测量快照；合并
main 曾把 WebShellSidebar 短暂抬到 12105 行，删除无消费者的
`DESKTOP_DEFAULT_FOOTER_ITEMS` 重新导出后又回到 12104 行，下一次合并 main（设置/会话树
功能）使其落在 12100 行，pin 随之下调到实测值——仍低于 main 的 12124 上限，并非新增余量。

新增四个分类用例，其中三个回归用例在修复前失败；桌面模式 iPad 则是验证既有行为不变的
正对照。真实继电器控件用例与 Windows 启动命令用例也都在修复前失败。分别删除两个分类
守卫中的任意一个，都会独立重现其目标失败，包括真实的「不发起回环探测」控制。启动命令
路径现在采用同样的空 UA-CH 回退，因此 Windows 仍复制 PowerShell，而非无法解析的 POSIX 前缀。
九个 PR 套件即八个改动的测试文件（§5）加上未改动的 `i18n.test.ts` 语言平价套件，
在该轮 head 共通过 **396 条**测试；独立的 `local-files/capabilities.test.ts` 套件
再通过 6 条，十个受影响套件合计 **402 条**。R1-1 已披露的匿名 ARM 边界保持不变。

## 12. 跟进：钉住空平台 Mac 触控分支；与 main 调和

更细粒度的变异评审发现：Mac 触控启发式中的 `!platform` 析取项（空 `platform` +
Macintosh UA + 多点触控）是承重的，但没有任何单测钉住它——只删除 `!platform`（保留
`/mac/i`）时套件仍全绿。现新增一个专门用例——空平台、Macintosh UA、`maxTouchPoints: 5`、
期望判为移动端——将其钉住（在该细粒度变异下变红，在 head 为绿）。

分支也与 main 调和（评审者「Update branch」合并 + 本地合并）：侧边栏棘轮 pin 落在实测的
12100；Session.ts 的行数违规已由 main #20036 在上游解决（该提交收缩了文件），因此本分支不
携带 Session.ts pin 改动。加入新用例后，九个 PR 套件（八个改动的测试文件加
`i18n.test.ts`）通过 **399 条**测试，十个受影响套件（再加
`local-files/capabilities.test.ts`）合计 **405 条**，在 head d36f77c3240 实测。
该 head 的逐套件计数：platform 37、i18n 133、main 29、App.custom-sidebar 18、
DesktopRelayPanel 27、LocalFilesControl 61、LocalFilesPanel 67、
ManagedLocalFilesControl 9、WebShellSidebar.local-files-footer 18、capabilities 6。
在 `packages/web-shell` 下可重跑复现：

```bash
npx vitest run client/utils/platform.test.ts client/i18n.test.ts \
  client/main.test.tsx client/App.custom-sidebar.test.tsx \
  client/components/DesktopRelayPanel.test.tsx \
  client/components/LocalFilesControl.test.tsx \
  client/components/LocalFilesPanel.test.tsx \
  client/components/ManagedLocalFilesControl.test.tsx \
  client/components/sidebar/WebShellSidebar.local-files-footer.test.tsx \
  client/local-files/capabilities.test.ts
```

分类器与解析器仍与已实测的 069f6633d656 逐字节一致；调和后 head 的真实浏览器
A/B 保持 Chromium 42 obs / 342 checks、WebKit 28 / 239，零失败。R1-1 已披露的匿名 ARM 边界
保持不变，仍待维护者签字。

## 13. 跟进：双语同步、可复现计数与 main 调和

沙箱验证在 head 9108f996dc4（run 48914021749）报告了两处文档缺陷，本轮修复：
中文 §4.2 在英文更正后仍声称重新导出面不变；§11/§12 给出套件总数却没有点名
第九个（`i18n.test.ts`）与第十个（`local-files/capabilities.test.ts`）套件，
计数无法从文档自列的清单复现。现在两种语言的 §4.2 都镜像移除说明，§5 点名
两套未改动但受影响的套件，§12 给出逐套件计数与可重跑命令。§11/§12 的总数
仍保留为各自轮次的历史实测值。

评审者「Update branch」合并再次与 main 调和，带入 #20065（acp-bridge shutdown
用例对齐，清除 main 继承的 Linux unit shard 2/2 红）与 #20052（managed-agent
EventTransport 软降级）。两者都不触碰本 PR 的面：整个 web-shell client 与已
浏览器实测的 d36f77c3240 逐字节一致，真实浏览器 A/B 证据原样承接。十个受影响
套件在调和后 head 复测 **405/405**。R1-1 已披露的边界保持不变，仍待维护者签字。

## 14. 跟进：保留移动端可用目录选择器（R7-1）、覆盖加固与真实浏览器 A/B

第 7 轮评审指出一处回归（R7-1）：`resolveDefaultFooterItems()` 无条件按
`isMobilePlatform()` 隐藏 `localFiles`，会在安全源上实际暴露
`window.showDirectoryPicker` 的移动浏览器（如 Chrome for Android 132+）上隐藏
本来可用的目录选择器。现在 `resolveDefaultFooterItems()` 检查
`hasDirectoryPicker()`（`typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function'`），
仅在移动端缺少该选择器时才移除 `localFiles`。桌面壳无论是否存在选择器仍隐藏两个
桥接入口；桌面浏览器（含非 Chromium 的 Firefox/Safari）既有行为完全不变。

本轮同时修复了四项补充评审发现：

- `utils/platform.ts` 导出 `getNavigatorPlatform()`，`LocalFilesControl` 直接复用
  它派生按 shell 区分的 daemon 启动命令，不再内联重复空 UA-CH 回退逻辑。
- 收紧 `DesktopRelayPanel.test.tsx` 与 `main.test.tsx` 的类型标注与收窄，使两份
  测试文件在严格 `tsc` 下零错误（此前因 `tsconfig.json` 排除 `*.test.tsx`，
  `scenario.emptyUaData` 与 `footer?.items` 上的 `TS2339` 被掩盖）。
- `platform.test.ts` 新增单触点（`maxTouchPoints: 1 → false`）与双触点
  （`maxTouchPoints: 2 → true`）Mac-UA 用例精确钉住 `maxTouchPoints > 1` 阈值，
  并补充 `getNavigatorPlatform()` 与移动端选择器门控矩阵（有效函数、非函数、
  缺失以及桌面壳优先）。
- `LocalFilesPanel.test.tsx` 补充验证其余四个非能力阻断（`unsupported-daemon`、
  `workspace-ineligible`、`workspace-resolving`、`cross-origin-frame`）在移动端
  均保留原有状态标签、文案与恢复按钮，不替换为 `mobileUnsupported`。

分支已与最新 `origin/main`（`70e88c1acd5`）调和；`WebShellSidebar.tsx` 实测
12099 行，棘轮 pin 由 12100 下调至 12099（低于 main 的 12124 上限）。覆盖分类器、
解析器、面板谓词、中继优先级、不探测守卫与 R1-1 阳性对照的 14 项定向变异全部
击杀（**14/14 KILLED，0 SURVIVED**）。当前 head 下九个 PR 套件通过 **416 条**
测试，十个受影响套件合计 **422 条**（platform 45、i18n 135、main 31、
App.custom-sidebar 18、DesktopRelayPanel 27、LocalFilesControl 61、
LocalFilesPanel 71、ManagedLocalFilesControl 9、WebShellSidebar.local-files-footer 19、
capabilities 6）；棘轮 9/9 通过，全仓 build、typecheck、ESLint、Oxlint 与 Prettier
全部干净。

基于新 merge-base（`70e88c1acd5`）的真实浏览器 A/B 零失败通过：真实 Chromium
**42 observations / 351 checks**（覆盖保留原生 `window.showDirectoryPicker` 的
Android Chrome 132+ 格保留本地文件并打开 `Connect a directory…`、无 picker 移动
对照格隐藏、以及带原生 picker 的桌面壳格仍隐藏双桥）与容器 `hooks19964-wk:r6`
（Debian 12 / `webkit-2311`）内的真实 Playwright WebKit **28 observations / 239 checks**
（注明 Linux Playwright WebKit 与真机 iOS Safari 在原生 `maxTouchPoints` 与
`-webkit-touch-callout` 上的差异；真机 iOS/macOS/Windows 核验保持手工）。
R1-1 / R6-1 已披露的匿名 ARM 保守边界保持不变，继续开放待维护者签字。

## 15. 跟进：移动端 insecure-context 的 HTTPS 指引（verify Finding 2）

在 `96b32dba9b0`（run 48952012922）与 `ee9c5b0d83e` 上的沙箱验证提出 Finding 2
（Suggestion）：R7-1 放行 HTTPS 下支持 `window.showDirectoryPicker` 的移动浏览器
（如 Chrome for Android 132+）之后，当宿主显式配置 `footer.items: ['localFiles']`
且页面处于明文 HTTP（`insecure-context`）时，继续复用
`localFiles.blocker.mobileUnsupported` 会误称「移动浏览器无法挂载本地目录」，而没有
指明安全上下文 / HTTPS 要求。（该文案当时只在宿主显式配置时可达；§17 起默认移动端
路径同样可达。）

现在 `LocalFilesPanel.tsx` 通过 `localFilesBlockerKey()` 与
`isMobileUnsupportedBlocker()` 区分两个移动端阻断：

- 移动端 `unsupported-browser` 渲染修订后的 `localFiles.blocker.mobileUnsupported`
  （「当前移动浏览器无法挂载本地目录…」），保持「未连接」状态与 tooltip。
- 移动端 `insecure-context` 在全部五种已发布语言（EN、zh-CN、zh-TW、ru、ar）中
  渲染新增键 `localFiles.blocker.mobileInsecureContext`，说明当前页面不是安全上下文、
  提示在支持的浏览器中通过 https 打开或在桌面使用 Chrome/Edge，保持「当前环境不可用」
  状态与 tooltip，同时继续隐藏手机不可办的 SSH 隧道按钮（避免直接复用提及已隐藏
  SSH 按钮的桌面文案导致自相矛盾）。

本 head 验证结果：8 项新增面板守卫变异全杀（**8/8 KILLED，0 SURVIVED**）；九个
PR 套件通过 **422 条**测试，十个受影响套件合计 **428 条**（platform 45、i18n 135、
main 31、App.custom-sidebar 18、DesktopRelayPanel 27、LocalFilesControl 61、
LocalFilesPanel 77、ManagedLocalFilesControl 9、WebShellSidebar.local-files-footer 19、
capabilities 6）；`web-shell` + `web-templates` 构建通过，导出渲染器实测 2,196,294
字节（低于 2,196,589 硬上限）；棘轮 9/9、typecheck、ESLint、Oxlint 与 Prettier 全净。
基于 `70e88c1acd5`（在 `packages/web-shell` 下与当前 merge-base `606a27023cc`
逐字节一致）的真实浏览器 A/B 零失败通过：真实 Chromium **44 observations / 378 checks**
（含新增 `pixel-insecure` A/B 格：base 展示 SSH 文案+按钮并探测 relay，head 展示无 SSH
按钮的 HTTPS 指引且 0 次探测）与容器 `hooks19964-wk:r6` 真实 Playwright WebKit
**30 observations / 266 checks**（含新增 `iphone-insecure` A/B 格）。R1-1 / R6-1
已披露的匿名 ARM 保守边界保持不变，继续开放待维护者签字。

## 16. 跟进：明确点名 Android Chrome 132+（verify 第 13 轮 Finding 2）、导出产物裁剪与 main 调和

在 `19fcaee2110` 上的第 13 轮沙箱验证（run 48963260406）确认前 11 项非 R1-1
历史发现全部修复（13/13 变异全杀、428/428 测试、抖动门 8×5 全绿），并提出一条新
Suggestion（Finding 2）：`Open Web Shell over https in a supported browser` 会让
iPhone 与低版本 Android 用户再撞一次 HTTPS 死路（全系 iOS 与 Chrome <132 Android
均无 `showDirectoryPicker`）。现在五种语言均明确点名 `Chrome 132+ on Android` 并
保留桌面 Chrome/Edge 指引，`LocalFilesPanel.test.tsx` 在全部五种 `WEB_SHELL_LANGUAGES`
中钉住该文案。

已与最新 `origin/main`（`50676a58b59`）无冲突合并：

- 上游令 `WebShellSidebar.tsx` 净增 4 行（`12099 → 12103`），棘轮 pin 同步更新为
  实测的 `12103`（仍低于 main 上限 `12124` 21 行）。
- 参照上游 `#20085`，在 `i18n.tsx` 与 `i18n-zh-cn.ts` 中将两个交互专用的
  `localFiles.blocker.mobile*` 键包进 `import.meta.env.MODE === 'transcript'`：实测
  `dist/transcript.js` 零命中，standalone app 与 lib 产物完整保留五语言。在合并后
  的树 `b3cd8e6a` 上，`Document export renderer JS` 实测 **2,195,834 字节**，低于该树
  2,196,589 硬上限 755 字节。§15 记录的 2,196,294 是在合并前的树 `19fcaee2110` 上测得，
  并非同树对照：在 `b3cd8e6a` 上同时删除两处裁剪实测 2,196,599 字节，反而**超出**该上限
  10 字节。因此这一对裁剪对上限是承重的，而单独任一语言的裁剪都仍在上限之内
  （EN 2,196,204 / zh-CN 2,196,229）——这正是 §17 为裁剪本身补仓库断言、而不依赖字节
  预算去发现单语言回归的原因。

本 head 验证结果：全仓 `npm run build`（`0`）与 `npm run typecheck`（`0`）；ESLint /
Oxlint（22 文件 0/0）、Prettier（25 文件）、`ts-file-size-ratchet` **9/9**、
`check-test-file-size` **0 RED**；10 个受影响套件 **428/428**（9 个 PR 套件 **422**
＋ `capabilities.test.ts` **6**）；**10/10** 对抗变异全杀（`0 SURVIVED`，含 EN/ZH
`Chrome 132+ on Android` 回退变异）。基于最新 merge-base `50676a58b59` 的真实浏览器
A/B 零失败通过：真实 Chromium **44 observations / 378 checks**、容器 `hooks19964-wk:r6`
真实 Playwright WebKit **30 observations / 266 checks**（均在 `pixel-insecure` 与
`iphone-insecure` 格实证 `Chrome 132+ on Android` 且不含 `in a supported browser` /
`SSH`）。R1-1 / R6-1 已披露的匿名 ARM 保守边界保持不变，继续开放待维护者签字。

## 17. 跟进：明文 HTTP 下保住移动端 HTTPS 恢复路径（评审 R7-1 由修复引入）、为 transcript 裁剪补仓库门、与 main 调和

在 `b3cd8e6a` 上的评审新开一条 Critical（R7-1，由修复引入）：闭合早先 R7-1 的
选择器门槛，同时在**所有明文 HTTP 来源**上隐藏了「本地文件」。
`window.showDirectoryPicker` 仅在 `[SecureContext]` 下暴露，因此在二维码配对所用的
明文 HTTP 局域网来源上，选择器缺失的原因是部署而非浏览器。
`detectLocalFilesCapability()` 正是为此「先诊断来源，再诊断浏览器，再诊断框架」，
解析器却把该顺序倒置，藏掉了承载 `localFiles.blocker.mobileInsecureContext` 的入口。
于是 §15/§16 的文案在默认移动端路径上不可达，而基线本来渲染该入口并给出桌面
insecure-context 指引——这是恢复路径的回归，而不是移除死入口。

`resolveDefaultFooterItems()` 现在在移动端「来源不安全
（`window.isSecureContext === false`）」或「选择器存在」时都保留 `localFiles`。
用 `=== false` 而非 `!window.isSecureContext` 是承重的：本仓 jsdom 下该标志为
`undefined`，取反写法会翻转所有既有安全移动端夹具（实测 7 条变红，含 iPhone
「drops both bridges on a phone」用例）。桌面壳与非 macOS 中继规则不受影响，安全来源且
无选择器的移动端仍然失去该入口。保留入口不带来 bridge 副作用：blocker 非空时
`useLocalFilesBridge` 停在 `unavailable`，其 restore 路径只读本地句柄库以命名已存
授权，从不触达 `startBridge`。

已与 `origin/main` `01c3f7fa17b`（53 提交）调和。唯一冲突在 `WebShellSidebar.tsx`
的 import 块：上游新增 `isExternalOpenUrl`，本分支新增 `resolveDefaultFooterItems`，
两者都保留。`DEFAULT_FOOTER_ITEMS` 与上游逐字节一致。侧边栏实测 12106 行，棘轮 pin
同步为 12106（main 上限 12124）。

verify 第 14 轮另提两条 Suggestion，本轮一并处理：

- **Finding 2 — transcript 裁剪没有仓库门。** `MODE === 'transcript'` 分支在测试
  模式下不可达，且没有任何已提交测试从 `dist/transcript.js` 读这两个移动端键。
  `build-artifact.test.ts` 现在断言两个键字面量与 EN/ZH 两条文案在 transcript 产物中
  缺失、在交互产物中存在，并以桌面 `localFiles.blocker.insecureContext` 键作阳性
  对照，证明目录本身仍在依赖图内。
- **Finding 3 — §16 的「由」数字跨树。** §16 现在写明 2,196,294 是在合并前的树
  `19fcaee2110` 上测得，并给出 `b3cd8e6a` 的同树对照值。

本合并树的渲染器预算（`MEASURED_DOCUMENT_RUNTIME_BYTES` 现为 2,196,089，警告线
2,196,802，硬上限 2,197,802）：head **2,197,036 字节**，低于上限 766、高于警告线
234，构建退出 0 并打印告警。同树裁剪扫描：删 EN 裁剪 2,197,406；删 zh-CN 裁剪
2,197,431；两处全删 **2,197,801**——仍低于上限 1 字节。因此在本树上字节预算
**既抓不到单语言回归、也抓不到成对回归**，这正是已提交断言成为唯一门的原因。
`dist/transcript.js` 移动端键命中数：head 0、删 EN 2、删 zh-CN 2、全删 4。

本 head 验证结果：11 个受影响套件 **489/489**——§15/§16 的 10 个套件现为 **438**
（platform 52、i18n 137、main 31、App.custom-sidebar 18、DesktopRelayPanel 27、
LocalFilesControl 61、LocalFilesPanel 77、ManagedLocalFilesControl 9、
WebShellSidebar.local-files-footer 20、capabilities 6；i18n 在合并中带入上游 2 条
新键），加上新受影响的 `build-artifact.test.ts` **51**。全仓 `npm run build` 与
`npm run typecheck` 退出 0；web-shell client 与 lib `tsc` 0 错；ESLint / Oxlint
23 文件 0/0；Prettier 净；`ts-file-size-ratchet` 通过；`check-test-file-size`
**0 RED**（`App.custom-sidebar.test.tsx` 1 条非阻断 advisory）。三个改动测试文件另用
纳入它们的项目上下文配置编译：11 条错误，其错误签名集合与 **pristine 文件完全一致**
——全部落在既有 postcss 与 React 类型行，本轮零新增。**14/14** 变异全杀（12 项源码
变异 + 2 项依赖构建的 transcript 裁剪变异，后者先证明变异到达 `dist/`（移动端键命中
2）再断言失败）。

基于新 merge-base `01c3f7fa17b` 的真实浏览器 A/B 零失败通过：真实 Chromium
**46 observations / 406 checks**、容器 `hooks19964-wk:r6` 真实 Playwright WebKit
**32 observations / 294 checks**。两臂运行的 `packages/web-shell` 代码 diff sha256 为
`6489971910bd9610978e41a4ec246ae3b19bcd77ae3a7e4acc467d7f6cc77e44`，与提交携带的代码
diff 相同（浏览器跑完后唯一再编辑的文件是本设计记录本身，它不进入所服务的产物）。本轮新增
**独立壳默认底栏**的明文 HTTP 格（Chromium `pixel-insecure`、WebKit
`iphone-insecure`）。既有 insecure 格走显式 rich `footer.items`，绕过解析器，因而
抓不到该回归。新格中 base 臂渲染入口并给出桌面 SSH 文案、SSH 按钮数 1；head 臂渲染
入口并给出「…不是安全上下文…请在 Android 上使用 Chrome 132+ 通过 https 打开…」、
SSH 按钮数 0、tooltip `Local files — Unavailable here`。另有一条同格回归见证闭合
证据链：把 `footerDefaults.ts` 还原为 `b3cd8e6a` 的内容后重新编译生产产物，只重跑该
格，真实 Chromium 得到 `Local files: false`（入口消失、点击超时）；而修复后的源码
得到 `Local files: true` 与移动端 HTTPS 文案。同一 rig、同一格、同一夹具，只有解析器
不同。`isSecureContext: false` 是刻意注入（rig 服务回环地址，本身属安全上下文），故
这些格验证的是真实 UI 分支而非真实局域网/HTTP 配对；真机 iOS/macOS/Windows/Android
核验保持手工。R1-1 / R6-1
已披露的匿名 ARM 保守边界保持不变。评审 bot 依据设计 §10 的披露边界把这两条线程判为
fixed；那是 bot 的裁定，不是维护者批准，人工 approval gate 仍未通过。

## 18. 跟进：与 `#20227` sidebar-core 调和、补齐 iOS 说明（verify Finding 2）与评审延后覆盖缺口

分支通过干净快进合并（`b6b3f034b4e8` 与 `50145d8f4662`，`--remerge-diff` 均为空）
更新至 `origin/main` `99c39a4a6d0d`，带入 `#20227`（`sidebar-core` 侧边栏组件共享）
以及 `#20196` / `#19943`。

- **恢复全局棘轮文件**：`#20227` 将 `WebShellSidebar.tsx` 缩至 11,305 行（低于 main
  上限 12,124 达 819 行），本 PR 对该文件净减 18 行（`+9 / -27`）。因此将
  `scripts/ts-file-size-ratchet.json` 恢复为 `99c39a4a6d0d` 版本，不再触碰全局共享
  棘轮文件；`node scripts/ts-file-size-ratchet.mjs` 通过。
- **`#20227` 底栏与双端一致性核查**：`ManagedStandaloneSidebar.tsx` 不渲染
  `localFiles` 或 `desktopRelay`，`WebShellSidebar.tsx` 保持
  `resolveDefaultFooterItems` 接线不变，`#20227` 新增的三个侧栏底栏/parity 套件
  （`SidebarFooter.test.tsx`、`parity.test.tsx`、`ManagedStandaloneSidebar.test.tsx`）
  **28/28** 通过。
- **verify 第 16 轮 Finding 2（Suggestion）— 移动端 `insecure-context` 补充 iOS
  说明**：五种已发布语言（`i18n.tsx`、`i18n-zh-cn.ts`、`i18n-zh-tw.ts`、
  `i18n-ru-part3.ts`、`i18n/ar-interactive.ts`）现均在 Android Chrome 132+ 与桌面
  Chrome/Edge 指引旁明确注明 iOS 浏览器不支持目录访问。`LocalFilesPanel.test.tsx`
  红先验证 7/7 失败 → 77/77 全绿。由于 EN 与 zh-CN 仍在 `import.meta.env.MODE ===
'transcript'` 裁剪块内，对导出文档渲染器体积增量为 **0 字节**（修改前后均实测
  **2,197,132 字节**，低于 2,197,802 硬上限 670 字节，构建退出 0 带 >2,196,802 告警）。
- **第 9 轮评审延后项同 PR 闭环**：
  - `platform.test.ts` 新增三条独立决定性夹具（`UA-only iPhone with blank
platform → true`、`UA-only Android with blank platform → true`、
    `Non-Macintosh UA with blank platform and multi-touch → false`），闭合此前未
    被单独钉住的两处移动分类子句。
  - `DesktopRelayPanel.test.tsx` 新增五语言 `it.each(WEB_SHELL_LANGUAGES)` 用例，
    钉住 `desktopRelay.blocker.unsupportedPlatform` 的多语言渲染（断言非 EN 语言不
    会回退为英文阻断句）。
  - `LocalFilesControl.test.tsx` 与 `ManagedLocalFilesControl.test.tsx` 在挂载后、
    打开弹层前把 `navigator` 切为桌面 Linux，证明两个容器确实将各自 memo 化的
    `mobile={mobile}` 快照转发给延迟挂载的 `LocalFilesPanel`。
  - §4.2 明确指出移动端 `insecure-context` 面板渲染的是纯指引文案（无 SSH 按钮）；
    §5 补全全部 11 个受影响套件（含 `build-artifact.test.ts`）并说明已恢复棘轮文件；
    PR 正文 Risk 段移除过期的 `12105` 上限描述（verify 第 16 轮 Corrections）。

本轮新增变异见证：**10/10 全杀，0 存活**——此前评审延后清单指向的 5 项变异（`D1` 删
iOS UA 正则、`D2` 删 Android UA 正则、`D3` 删 Mac UA 合取、`D4` 删
`LocalFilesControl` 的 `mobile={mobile}`、`D5` 删 `ManagedLocalFilesControl` 的
`mobile={mobile}`）在补测试前实测 **5/5 SURVIVED**，补测试后 **5/5 KILLED**；EN/zh-CN
iOS 文案回退（`D6`/`D7`）与 `DesktopRelayControl` zh-CN 回退英文（`D8`，经收紧断言
从整块面板不等改为不含英文阻断句后击杀）**3/3 KILLED**；EN 与 zh-CN 构建级
transcript 裁剪撤除变异（`M13`/`M14`）**2/2 KILLED**（先证明到达 `dist/` 且命中
`distHits=2`，还原重建后归零）。

本 head 验证结果：全部 **11 个受影响套件 497/497 通过**（platform 55、i18n 137、
main 31、App.custom-sidebar 18、DesktopRelayPanel 32、LocalFilesControl 61、
LocalFilesPanel 77、ManagedLocalFilesControl 9、WebShellSidebar.local-files-footer
20、local-files capabilities 6、build-artifact 51），在 `packages/web-shell` 下可重跑：

```bash
npx vitest run client/utils/platform.test.ts client/i18n.test.ts \
  client/main.test.tsx client/App.custom-sidebar.test.tsx \
  client/components/DesktopRelayPanel.test.tsx \
  client/components/LocalFilesControl.test.tsx \
  client/components/LocalFilesPanel.test.tsx \
  client/components/ManagedLocalFilesControl.test.tsx \
  client/components/sidebar/WebShellSidebar.local-files-footer.test.tsx \
  client/local-files/capabilities.test.ts client/build-artifact.test.ts
```

全仓 `npm run build`（`0`）与 `npm run typecheck`（`0`）；ESLint / Oxlint（23 文件
0/0）；Prettier 净；`ts-file-size-ratchet` 通过；`check-test-file-size` **0 RED**
（保持 `App.custom-sidebar.test.tsx` 1 条非阻断 advisory）。

基于新 merge-base `99c39a4a6d0d`（含 `#20227`）的真实浏览器 A/B 双引擎零失败通过：
真实 Chromium **46 observations / 406 checks**、容器 `hooks19964-wk:r6` 真实
Playwright WebKit **32 observations / 294 checks**，两者运行的 `packages/web-shell`
代码 diff sha256 同为
`348bfae25f1b2bebda623971934f98c7d9b9f205c42643e18872080263bf6762`，与本提交携带的代码
diff 一致（浏览器跑完后仅追加了本设计记录）。两引擎均在独立壳默认底栏明文 HTTP
移动端格实证渲染出包含 `Chrome 132+ on Android` 与 `iOS browsers do not support
directory access` 的文案、0 个 SSH 按钮以及 tooltip `Local files — Unavailable
here`。真机 iOS/iPadOS/macOS/Windows/Android 核验保持手工，Linux Playwright WebKit
不等于 iOS Safari。R1-1 / R6-1 已披露的匿名 ARM 保守边界（§10）保持不变，继续开放待
人工维护者签字。

## 19. 跟进：维护者评审——移除空转的嵌入解析器调用、反转类型回边、删除子集用例

维护者评审（`yiliang114`，review `6320051543`）确认了平台门控、中继的不探测行为与
五语言文案，并提出一条阻断项与两条非阻断项，本轮全部处理。

**P1（阻断）——行数棘轮**：某次 main 合并把 `App.tsx` 顶到上限，本 PR 自己的
`+9/-1` 使其越界：在 head `9516fb9999a9` 实测 31372 行对上限 31354（评审者在
`323dca3b` 测得 31362，两者都是各自基线上的同一 `+8` 净增）。已用
`node scripts/ts-file-size-ratchet.mjs` 本地复现。

修法采用评审者的建议，且是简化而非绕过：`resolveDefaultFooterItems(['collapse'])`
**永远不可能改变参数**。解析器的每条谓词都只针对 `localFiles` 或 `desktopRelay`
（见 `footerDefaults.ts`），因此对 `['collapse']` 三条全部空转——该调用只是在一个
本就必须保持固定的位置做了五次环境读取并分配一个新数组。故 `App.tsx` 恢复基线字面量
`options.footer?.items ?? ['collapse']` 并删除该导入。该文件现与 main **逐字节一致**，
完全退出本 PR 的改动面（24 个文件，原为 25）。

`App.custom-sidebar.test.tsx` 的断言由 `toHaveBeenCalledWith(['collapse'])` 翻转为
`not.toHaveBeenCalled()`，钉住更强的契约：嵌入归一化根本不咨询平台解析器。三条显式
优先用例保留其 `not.toHaveBeenCalled()` 与渲染按钮断言。

**非阻断 1——模块图回边**：`WebShellSidebarFooterItem` 现定义于 `footerDefaults.ts`
并由 `WebShellSidebar.tsx` 重新导出，依赖严格为组件 → helper。此前 helper 从 11k 行
的组件反向导入该类型，仅因 `import type` 被擦除才运行时安全，首个值导入就会让环成真。
公开面不变：`index.tsx` 与底栏测试仍从 `WebShellSidebar` 导入该类型，后者改为再导出。
`WebShellSidebar.local-files-footer.test.tsx` 新增守卫，读取 helper 源码、剥掉块注释
与行注释，再断言剩余代码中不含 `./WebShellSidebar` 说明符，因此单行与多行回边都
无法通过，而被注释掉的回边也不能满足它。其初版按行首锚定扫描 `import`/`export`
语句，会漏掉多行形式；下方对抗审计记录了该缺陷与重写。

**非阻断 2——子集用例**：`platform.test.ts` 的
`keeps ambiguous ARM touch input in the Local files defaults` 是其下方
`does not classify ambiguous ARM touch input as desktop macOS` 的严格子集（同夹具、
同两条断言，后者多一条 `isDesktopMacPlatform()`），且它位于 `isDesktopMacPlatform`
describe 内却不断言该函数。已删除；ARM 启发式变异仍由留存的兄弟用例击杀。

已与 `origin/main` `5a176891176e` 调和（干净合并、无冲突），该合并同时带入此前阻塞
轮次的两处上游构建断链修复（`acp-bridge` 的 `sessionStatsCache`、
`cli/src/serve/routes/session.ts` 的 `errorMessage`）。

本 head 验证结果：**14 套件 533/533**——11 个 PR 受影响套件合计 **505**
（platform 54、i18n 142、main 34、App.custom-sidebar 18、DesktopRelayPanel 32、
LocalFilesControl 61、LocalFilesPanel 77、ManagedLocalFilesControl 9、
WebShellSidebar.local-files-footer 21、capabilities 6、build-artifact 51），
另加 `#20227` 的三个 sidebar-core 套件作交叉验证（SidebarFooter 7、parity 14、
ManagedStandaloneSidebar 7 = 28）。全仓 `npm run build`（`0`）与
`npm run typecheck`（`0`）；Oxlint / ESLint 22 文件 0/0；Prettier 净；
`ts-file-size-ratchet` **通过**；`check-test-file-size` 0 RED（一条非阻断 advisory）。
本轮 head 上导出文档渲染器实测 **2,196,549 字节**，低于当时的 2,196,802 警告线与
硬上限。两条阈值都由 pin 住的 main 测量值派生、随 main 增长而移动，故该数字是
快照而非长期声称：后续合并 main 之后渲染器实测 **2,198,643 字节**，对应 2,198,557
警告线与 2,199,557 硬上限——超警告线 86 字节、距硬上限尚余 914 字节，门禁仍 exit 0。

**7/7 变异全部符合预期**，各有指名见证：重新引入空转的解析器调用击杀两条嵌入兜底
用例（`N1`）；重新引入类型回边击杀新增方向守卫（`N2`）；**被注释掉的**回边保持绿
（`N3`）；删除子集用例后 ARM 启发式仍被击杀（`N4`）；三条既有底栏钉子——不安全例外、
`=== false` 写法、选择器门——仍全部变红（`N5`–`N7`）。

**随后对抗审计在该新增守卫自身中发现了一处缺陷。** 其初版按行首锚定扫描
`import`/`export` 语句，因此多行回边——`import type {\n  X,\n} from
'./WebShellSidebar'`，正是 Prettier 对长类型导入产出的形式——会把模块说明符放在
不以 `import` 开头的行上，从而**绕过检查**。在改动工作树前先用只读探针实测：单行
可捕获、多行 import 漏掉、多行 re-export 漏掉。守卫现改为剥离块注释与行注释后，
断言剩余代码中不含该说明符，既更简单也严格更强。五种形态复验 **5/5 符合预期**：
单行（`G1`）、多行 import（`G2`）、多行 re-export（`G3`）全部击杀；行注释（`G4`）
与块注释（`G5`）的回边正确保持绿。本轮合计 **12 次变异运行，全部符合预期**。

基于 merge-base `2b4c3bed86b6` 的真实浏览器 A/B 双引擎零失败：真实 Chromium
**46 observations / 406 checks**、容器 `hooks19964-wk:r6` 真实 Playwright WebKit
**32 observations / 294 checks**，两者运行的 `packages/web-shell` 代码 diff sha256
同为 `48181a6ce5637ebc72087fb8f98bacf2d94e83c919a301805009d4c8ebb53367`，与提交携带
的代码 diff 一致（跑完后仅编辑本设计记录）。两引擎仍在独立壳默认底栏的明文 HTTP
移动端格渲染含 `Chrome 132+ on Android` 与 `iOS browsers do not support directory
access` 的指引、0 个 SSH 按钮以及 tooltip `Local files — Unavailable here`。导出
文档渲染器实测 2,198,643 字节，对 main 重新测定的 2,197,844 基线（警告 2,198,557、
上限 2,199,557）：超警告 86、距上限 914，构建退出 0；裁剪使本 PR 自身贡献保持零字节。

**harness 需要一处适配，且首轮的红不是本 PR 回归。** main 已把手机端 rail 的底栏
移入 _Main navigation_ 抽屉（`data-web-shell-navigation-trigger`），harness 旧的
「More」路径在移动端因此完全找不到底栏。在动任何代码之前，负向控制已定性：失败仅
限于五个移动端独立壳格、**两臂都出现**，且 base 侧更多（Chromium base 25 / head
15；WebKit base 14 / head 10）——本 PR 的回归不可能让 base 臂失败得更厉害。DOM
dump 证实抽屉渲染的是 `_railLayout_`，在导航抽屉打开前不存在
`[data-web-shell-sidebar-footer]`。harness 现在在手机布局下点击导航触发器，此后
两引擎全绿。

**`96bdf8ba0c55` 的 CI：一个根因、两处级联。** `Lint & Static` 失败在
`check-lint-gate-freshness`，**不是**棘轮——棘轮步骤日志为
`passed: 4329 production files measured, 35 pinned`。该门报告 `eslint.config.js`
在本分支上次并入 main 之后又变更（`270bb760acf6`，`#20220`），要求合并。
`Test (ubuntu-latest)` 与 `Integration Tests (no-AK)` 纯属级联：两者日志均为
`BUILD_RESULT: success` 且 `SHARDS_RESULT: skipped`，即分片根本没跑。已合并
`origin/main` `2b4c3bed86b6`（16 提交，干净、无冲突）；`eslint.config.js`、
`.oxlintrc.json` 与 `.github/workflows/ci.yml` 现与 main 逐字节一致，`App.tsx`
同样保持逐字节一致（31,210 行），棘轮仍通过。

该合并还引入了新工作区包 `@qwen-code/sdk-protocol`。合并后首次构建在
`sdk-typescript` 报约 40 条 `TS2305`/`TS2459`/`TS2307`——而这些文件**全部与 main
逐字节一致**，据此把原因定位到 diff 之外：本 worktree 的 `node_modules` 早于该包，
`@qwen-code/sdk-protocol` 根本没有被链接。执行
`corepack pnpm install --frozen-lockfile` 恢复链接后，全仓 build 与 typecheck 均
退出 0。无需也未做任何源码改动。

## 20. 跟进：审计延后评审清单——修正八处虚假设计声称、删除死数据

在 head `2fc5fefe0d06` 重新枚举：无新评论（最新一条仍是第 15 轮的归因）、无新
评审、`mergeable: true` 且无冲突，`origin/main` 仍为 `04c661548333`（0 待合入提交）。
继承的 `Build unit-test tree` 红仍在，因为上游 `#20394` 尚未合入；`Test` 与
`Integration Tests` 仍是其级联。本 PR 不夹带任何 SDK 构建修复。

最后一份评审（`6323074259`，锚定 `fc36d9299502`）列出 8 条已报告建议与 6 条延后项。
本轮逐条按当前树复核，而不是照单接受。

**实测为真，不改。** §14 声称严格 `tsc` 在 `DesktopRelayPanel.test.tsx` 与
`main.test.tsx` 上零错误——已实测：临时配置继承包内 `tsconfig.json`、只纳入这两个
文件与环境声明，exit 0、0 错误。此前两次临时调用是无效测量，已丢弃：一次报
`TS5112`（命令行指定文件会抑制 `tsconfig.json`），改用 `--ignoreConfig` 后报的 343 条
`TS2307`/`TS2882` 全部是缺失 CSS module 环境声明，不是类型缺陷。解析器 JSDoc 已不再
点名被删除的嵌入宿主调用方，该项此前即已闭合。

**双语同步修正（八处声称）。**

1. §4.2 称 `DESKTOP_DEFAULT_FOOTER_ITEMS`「已无消费者」。在父提交上它有两个——独立壳
   显式物化的底栏列表与侧边栏内部兜底——本次改动把两处都改接，此后才无读取方。
   影响面现归因于本 PR，而不是描述成原本就存在。
2. §5 把 `build-artifact.test.ts` 记为 §17「新增」。稳健证据是该文件不在本 PR 的
   新增文件集合里：`git diff --name-status origin/main...HEAD` 报 `M`，与历史简化
   无关。在本完整克隆中 `git log --diff-filter=A` 指名 `13385f5c6d5d`（`#19681`，
   2026-12-10），其对该路径的 stat 正是整份 1,066 行的新增；§17 只是新增了一条
   用例。某浅克隆 verify 车道报了另一个新增提交（`4bbf319f`，`#19837`）——该提交
   是单亲提交，在本克隆里根本未触碰该路径，故应依据 `M` 状态，而不是对历史
   简化敏感的 `--diff-filter=A` 输出。
3. §5 把两个新移动端键的五语言门禁归给 `i18n.test.ts` 平价套件。该扫描由 EN 目录
   推导，但只比对 en 与 zh-CN；真正的五语言门禁是 `LocalFilesPanel.test.tsx` 中两个
   `WEB_SHELL_LANGUAGES` 用例。
4. §2「两处默认列表构造点共享平台过滤」的要求已被 §19 取代：嵌入兜底只有 collapse，
   对其过滤是空转，故保持不过滤。
5. §7 写「待定问题：无」，而 §10 的匿名 ARM 边界仍待人工签核。§7 现点名这一项
   （R1-1/R6-1），并说明机器人 resolve 线程不等于已获批准。
6. §11「明确的 Android 平台会隐藏 Local files」的平铺措辞早于 §14 选择器与 §17
   不安全来源两个例外。现改为 Android 被判为移动端，并指向那两个例外。
7. §19 修复清单把方向守卫描述为按行首锚定扫描 `import`/`export`。实际守卫剥注释后
   断言说明符不存在；该条现已对齐，被取代的初版留给其下方的对抗审计段落。
8. §19 渲染器数字原为现在时「现已低于警告线」。现锚定到那一轮的 head，并记录当前
   实测：**2,198,643 字节**，对应 2,198,557 警告线与 2,199,557 硬上限——超警告线
   86 字节、距硬上限余 914 字节，门禁 exit 0。

**删除死数据。** `DesktopRelayPanel.test.tsx` 的场景表在三行里都声明并赋值了
`probeExpected`，却从未读取——断言按 `scenario.mac` 分支。该字段与 `mac` 完全等价，
故删除。探测断言未变且仍承重：下方 M1 能击杀它们。

**披露而非修复。** `mobileUnsupported` 文案缺口现已连同可达性分析记入 §10：经独立壳
默认底栏不可达，经宿主显式 `footer.items` 与无平台门的 `ManagedLocalFilesControl`
可达。收口需改写五种语言，故保持为延后 Suggestion，不在本轮扩大改动。

**无方向与对抗审计，无进一步发现。** 独立复核：抽取保真（`DEFAULT_FOOTER_ITEMS` 与
`WebShellSidebarFooterItem` 联合经机械比对与父提交逐字节一致）；`packages`、`scripts`
与非设计类 `docs` 中再无被删常量的引用；`main.tsx` 已不再使用 `isDesktopShell`，故
移除该导入安全；`getLocalFilesTooltip` 的每个生产调用点与每个 `<LocalFilesPanel>`
渲染点都传了 `mobile`，且 `packages/web-shell` 之外无消费方，故新增可选参数不是死
开关；`getLocalFilesDotClass` 对 `unavailable` 返回 `null`，移动端「未连接」标签不会
与警告色点矛盾；`canConnect` 在 `unavailable` 时为 false，无死连接按钮；中继的
安装/断开块以 `unknown`/`missing` 为门，在 `unsupported-platform` 下不可达；
`isDesktopShell()` 有 `typeof window === 'undefined'` 守卫，故解析器全链路 SSR 安全；
五种语言的 `mobileInsecureContext` 均为纯字符串，故移动端不传 `localPort` 变量袋是
正确的；嵌入 spy 委托真实解析器，故 `not.toHaveBeenCalled()` 非空转；transcript 裁剪
断言保留其正对照。

**验证。** 14 套件 **533/533**；`ts-file-size-ratchet` 通过（4352 个生产文件测量、
35 个 pin）；按当前 merge-base 本地运行 `check-test-file-size` evaluator：**0 RED**，
一条既有非阻断 advisory（`App.custom-sidebar.test.tsx`，按门禁自己的
`countLogicalLines` 为 **1,093** 行；本节早先草稿写 1,094，是因为本地驱动用
`split('\n').length` 计数，把结尾换行多算了一行）；Oxlint 与 ESLint
**22 文件 0/0**；Prettier 净；全仓 `npm run build`（`0`）与 `npm run typecheck`
（`0`），两份日志中 `error TS` 行数均为 0。

**8/8 变异符合预期。** M1 移除中继 `unsupported-platform` 探测间隔守卫，击杀*改过的*
`DesktopRelayPanel.test.tsx` 中两条不探测用例，证明删死字段没有削弱它；M2 让
`localFilesBlockerKey` 忽略 `mobile`，击杀移动端文案面板用例；M3 重新启用移动端
SSH 按钮，击杀 insecure-context 面板用例；M4 删不安全来源例外、M5 把 `=== false`
改成取反形式、M6 删选择器门，
各自击杀 `platform.test.ts` 中对应的钉子；M7 多行类型回边击杀方向守卫；M8 被注释掉
的回边正确保持绿。M5 首次报 `ANCHOR_ERROR count=0`，因为驱动锚点漏了 `return`；已
修正并重跑。每个变异体都已还原并逐字节校验。

**真实浏览器终门，双引擎全绿。** 真实 Chromium **46 观测 / 406 检查**、容器
`hooks19964-wk:r6` 真实 Playwright WebKit **32 观测 / 294 检查**，零失败，两臂相等
（Chromium 23/23、WebKit 16/16），运行于工作树 diff sha256
`dc2afcc6623ecc68104e5fe9f62e4050ac37226c293e7364eac940afaf5e7863` 与 harness 夹具
sha256 `55b6b10c0d6e449fd5984d5eb0bdac0fb4d9abc0aae026daf69ada1c598b8116`。
`packages/web-shell` 的**生产** diff（排除测试文件）在本 head 与上一 head 完全相同，
sha256 为 `4e14278170dc056d3be4c64b736d42601be389fb359fdaaab68d11e8826d551b`，故这两次
运行所验证的生产行为与上一轮完全相同。含测试文件的 `packages/web-shell` 全量 diff
哈希确有变化（`48181a6ce563…` → `c81f212cd741…`），因为本轮唯一的代码改动就是删掉
测试文件里的死字段：自上一 head 以来改动的三个文件是两份设计记录与
`DesktopRelayPanel.test.tsx`。

首次 Chromium 尝试 exit 1，触发的是 rig 自己的**产物陈旧守卫**，不是 UI 断言：变异
驱动改写并还原了五个源文件，使其 mtime 比 `dist` 新。当时基线臂 185 条检查全部通过，
head 臂根本没跑。重建 `@qwen-code/web-shell`（exit 0，源码与代码 diff 哈希未变）后
重跑，得到上面干净的 406 检查结果。守卫起了作用，不涉及任何产品缺陷。

## 21. 跟进：答复 verify 第 24 轮、承接已落地的上游修复、渲染器基线重定

一份新的沙箱 verify 报告（`issuecomment-7685073394`，run `49195150753`，head
`54e64d1d4e3a`）在上一轮枚举之后到达，判定 **findings**：脚本断言 123/124、14 套件
550/550、抖动门 9 文件 × 5 轮无分歧。其唯一失败项指向本设计记录，不是行为。

**F1 不复现，引用成立。** 报告称 `13385f5c6d5d` 不存在、`build-artifact.test.ts`
由 `4bbf319f`（`#19837`）新增。用文件存在性取证即可决定性判定，且不依赖历史简化：
在 `4bbf319f^` 时该文件**已存在**，故该提交不可能是新增者；在 `13385f5c6d5d^` 时
**不存在**、在 `13385f5c6d5d` 时存在，其 stat 正是整份 1,066 行新增。`4bbf319f`
是单亲提交，根本未触碰该路径。两者都是 `origin/main` 的祖先。§20 第 2 条现以
稳健证据领先——`git diff --name-status` 报该文件为 `M` 而非 `A`——并记录浅克隆
分歧，不再依赖 `--diff-filter=A`。

**Corrections 的行数 off-by-one 是真的，已修。** §20 原写
`App.custom-sidebar.test.tsx` 为 1,094 行。门禁自己的 `countLogicalLines` 返回
**1,093**（base 993、净增 100）；本地驱动此前用 `split('\n').length`，把结尾换行
多算一行。双语现均写 1,093 并点名计数规则。改用 `countLogicalLines` 重跑 evaluator
得 **0 RED**、一条 1,093 行的 yellow advisory，与报告完全一致。F2、PF-2、PF-4 即
同一条既有 advisory 与已披露的 §10 边界，报告本轮不要求动作。

**上游修复已落地，故继承构建红是承接而非夹带。** `#20394` 于
`2026-12-14T02:21:24Z` 合入（`87934284a4e4`）。已合并 `origin/main`
`df70e3c5edd9`（19 提交、干净、无冲突；`--remerge-diff` 无手写 hunk）。
`packages/sdk-typescript/scripts/build.js` 中两条
`rmSync(join(daemonDir, 'types-sync.d.ts'…))` 已消失，且 `#20394` 是本 head 的祖先。
该合并还把三份清单里的 `@qwen-code/sdk-protocol` 由 `link:` 改为 `file:`，故重建前
先跑 `corepack pnpm install --frozen-lockfile`（exit 0）。本 PR 触碰的每个生产文件
——`platform.ts`、`footerDefaults.ts`、`LocalFilesPanel.tsx`、
`DesktopRelayControl.tsx`、`main.tsx`——合并前后逐字节一致，`App.tsx` 仍与 main
逐字节一致（24 改动文件）。

**另一条继承红取代了它。** `ts-file-size-ratchet` 现在红在
`packages/sdk-typescript/src/daemon/types.ts`：6,854 行对 6,846 上限。该文件、
`scripts/ts-file-size-ratchet.json` 中的 pin、以及棘轮脚本本身**全部与 main 逐字节
一致**，且该文件不在本 PR 的 diff 中；它由 `e6d355704580`（`#20296`）增长。故这是
main 自身的棘轮红，本分支只是继承——只归因，不在此修复。

**渲染器告警条件在那一轮的 head 上已消失。** main 把
`MEASURED_DOCUMENT_RUNTIME_BYTES` 重定为 **2,198,703**，恰等于 `be2311d0d63a`
当时的实测：增量 **0 字节**，距 2,199,416 警告线 713、距 2,200,416 硬上限 1,713，
门禁不打印告警。`build.mjs` 与 main 逐字节一致。该三元组是那个 head 的快照而非
长期声称——main 会随自身增长重新标定基线，下一次移动记在 §22。唯一残留的构建
告警是 `sdk-typescript` 的浏览器 daemon SDK 体积（347,935 字节超 221,184 警告线），
该包不在本 PR 改动面。

**本 head 验证。** `corepack pnpm install --frozen-lockfile`（`0`）、全仓
`npm run build`（`0`）与 `npm run typecheck`（`0`），两份日志 0 条 `error TS`；
14 套件 **533/533**（按 §20 的清单；报告的 550/550 用了更大的交叉核对集合，两个
总数不可直接比较）；`check-test-file-size` evaluator **0 RED**，仅那条 1,093 行
advisory。

**真实浏览器终门按新 merge-base 重跑，双引擎全绿。** 真实 Chromium **46 观测 /
406 检查**、容器 `hooks19964-wk:r6` 真实 Playwright WebKit **32 观测 / 294 检查**，
零失败，两臂相等（Chromium 23/23、WebKit 16/16），基线 `df70e3c5edd9`，两者同跑于
工作树 diff sha256
`8982b9dc4575ef7759d56fda27b9f995e93b6aac81c37035c3745acc7c6fe18f`。因合并移动了
基线，本次是**重跑**而非承接上一轮证据。

本轮踩到两处 rig 故障，如实记录而非抹平。基线臂构建先是两次失败且无任何断言失败：
harness 给该构建的上限是 600 秒，而新 merge-base 需要更久（依赖工作区之后还有三次
vite、`tsc` 与 notices）。在基线树里手工跑同一条 `build:steps` 退出 0，据此把原因
定位到时限而非代码，遂把本地 harness 上限提到 1,800 秒。随后一次运行 404/404 检查
全过，但有一个 **base** 臂单元格（`embedded:rich:arm-no-hints`，等中继弹层 30 秒）
报 harness 级 `TimeoutError`。base 臂是纯 main，不可能是本 PR 回归；完整重跑一次
即得 46/406 且无 harness 错误——属瞬时，不归因于本改动。

## 22. 跟进：verify 第 26 轮的过期数字发现，以及一次在写回正文前被拦下的陈旧产物测量

一份新的沙箱 verify 报告（`issuecomment-7690321577`，run `49226985258`，head
`5313ba116eb6`）判定 **findings**：脚本断言 204/205、28 个文件 504/504 定向测试
（报告抬头自写 507／4 套件，但其分项 357 + 106 + 41 合计 504，与其覆盖节一致）、
抖动门 9 文件 × 5 轮无分歧、13 行变异矩阵全 KILLED。其唯一失败项针对 PR 描述，
不是行为。

**F1 确认并已修。** main 再次把 `MEASURED_DOCUMENT_RUNTIME_BYTES` 重定为
**2,200,117**（警告线 2,200,830、上限 2,201,830）；`build.mjs` 自己的账本把这次
移动归给 `e6d3557045`（相对该提交单独测得的 2,198,703 增加 1,414）。描述里仍带
上一组三元组，故在本 head 上是错的。现已改为写明 pin 值、实测值与两侧余量。

**一次陈旧产物测量在写回前被拦下。** 本机首次测得 **2,198,703**——那是**合并前**
的值——因为 worktree 已 `--ff-only` 同步到 `5313ba116eb6` 却没重建
`packages/web-shell/dist`（dist 构建于 12:14，合并提交于 14:26，多个合并后的源文件
比 dist 新）。重建 `@qwen-code/web-shell`（exit 0）后重跑 templates 构建得
**2,200,606 字节**：高于 pin 基线 489、距 2,200,830 警告线 **224**、距 2,201,830
上限 1,224，exit 0 且不打印体积告警，与报告自己的实测完全一致。这 +489 属 main
自身漂移而非本 PR——五个移动端文案键仍被 transcript 裁剪，`build.mjs` 与 main
逐字节一致。

**增量分类独立复核。** 本 PR 改动的 13 个生产文件中，8 个与上轮已验证树逐字节
相同，5 个被 main 改过（`WebShellSidebar.tsx`、`i18n.tsx`、`i18n-zh-cn.ts`、
`i18n-zh-tw.ts`、`i18n/ar-interactive.ts`）。对这 5 个逐一在两次有效 diff
（`87934284..e4e183a1` 对 `aae61c15..5313ba11`）中哈希本 PR 自己的新增行集合，
**5 个全部一致**，故外部合并只是把同样的 hunk 重新表达在 main 的新内容上。本 head
棘轮通过（4,379 生产文件、35 pin），advisory 文件按门禁自己的 `countLogicalLines`
为 1,093 行。

**真实浏览器终门在本 head 重跑，双引擎全绿。** 真实 Chromium **46 观测 / 406
检查**、容器 `hooks19964-wk:r6` 真实 Playwright WebKit **32 观测 / 294 检查**，
零失败且零 harness 错误，两臂相等（Chromium 23/23、WebKit 16/16），基线
`aae61c15ae26`。因 main 动进了本 PR 的面，故重跑而非承接。首次 Chromium 尝试
402/402 检查全过，但一个 **head** 臂单元格（`embedded:rich:empty-uach-linux`，
等中继弹层 30 秒）报 harness 级 `TimeoutError`；完整重跑一次即得 46/406 且无
harness 错误，故记为瞬时，不归因于本改动。

**本 head 的 CI。** 继承的棘轮红已消失（#20441 已在本 head）。剩余的
`web-shell E2E Smoke` 红是 shard 1/2 在 75 分钟 job 时限处被 **cancelled**，其中
`web-shell.navigation-rail.spec.ts:275` 60s 超时；按本 merge-base 做双臂 A/B
（13 个生产文件全部还原、两个新增文件删除）后，**base 臂**复现了该 60s 超时
（63.0s，重试 50.1s 通过），head 臂 57.2s 通过。随后重跑该失败车道即通过：
28 项 pass、0 fail，仅 `Approval gate` pending。另有一次 A/B 因宿主污染被丢弃
（inotify 已用 5,716/8,192，Vite dev server 崩溃，重试 `ERR_CONNECTION_REFUSED`），
加 `CHOKIDAR_USEPOLLING=true` 重跑才得到可用数字。

## 23. 跟进：第二次外部合并同时移动了体积门与渲染器基线

评审者的「Update branch」合并把 head 推进到 `d75d6cbaaf89`（本 PR 的
`84fb5b3c5cb1` 仍是其祖先），并带来两处上游变更——它们使数字失效，而非行为失效。

**体积门换了形态。** #20461 把 TypeScript 文件体积门收窄到 PR diff，并删除
`scripts/ts-file-size-ratchet.json`。不带 `--base` 运行时，脚本走无 `BASE_SHA`
分支并打印「0 changed production file(s)」——那是空跑通过，不是判定。显式传入
当前 merge-base 后，它评估 **8 个改动生产文件，全部在限内**。今后报告该门必须
写明所给的 base。

**渲染器基线再次下移**到 **2,142,430**（警告线 2,143,143、上限 2,144,143）。
重新构建实测 **2,142,499**：高于 pin 69、距警告线 644、距上限 1,644，exit 0
且不打印体积告警。

**零字节归因现在是实测而非沿用。** 早先几轮由 transcript 裁剪断言零增量。因 pin
再次移动，该声称被重新 A/B 检验：把 13 个生产文件全部还原到 merge-base
`408495f4d14c`、并删除两个新增文件后重建，得到**完全相同的 2,142,499 字节**。
head、base 与还原后的重建三者一致，故本 PR 增量为 **0**，相对 pin 的 +69 属
main 相对另一宿主所测基线的自身漂移。每臂结束后均逐字节还原并以 `git status`
复核干净。

**浏览器矩阵在本 head 重跑。** main 再次动过 13 个生产文件中的 6 个
（`WebShellSidebar.tsx` 与五个 i18n 目录）；对两次有效 diff 哈希本 PR 自己的
新增行集合得 **6/6 MATCH**。真实 Chromium **46 观测 / 406 检查**、容器
`hooks19964-wk:r6` 真实 Playwright WebKit **32 观测 / 294 检查**，零失败且零
harness 错误，两臂相等（23/23 与 16/16），基线 `408495f4d14c`。生产 diff sha256
为 `88c0174efdb338c667ee5da47e4873ba21493639ca502b520efaee8418497d4c`。
