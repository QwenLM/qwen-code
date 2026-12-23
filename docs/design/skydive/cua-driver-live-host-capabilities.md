# CUA Driver 与 Live Host 能力及 action 清单

审阅基线为当前仓库 `f010df00c3` 下的两个包。CUA Driver 的 Cargo workspace 与 TypeScript SDK 为 `0.27.0`，vendored 基线另记为上游 `cua-driver-rs-v0.20.0`。Live Host 包为 `0.0.5`，Host 协议为 v9。本文按源码注册、实现分支和仓库验收记录盘点。平台、应用、授权和输入方式决定具体调用是否可用。本文没有重跑真机验收。 [Driver Cargo](../../../packages/cua-driver/rust/Cargo.toml) · [vendored 基线](../../../packages/cua-driver/.vendored-from) · [Host 版本](../../../packages/live-host/package.json) · [Host 协议](../../../packages/live-host/src/shared/protocol.ts)

| 组件       | 主要能力                                                                                    | 调用边界                                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| CUA Driver | 应用与窗口发现、截图、可操作 AX/UIA/AT-SPI 树、键鼠、剪贴板、浏览器、轨迹记录与独立效果校验 | macOS、Windows、Linux X11。MCP、CLI、原生 SDK 和 Computer Use 门面各有自己的公开面                             |
| Live Host  | macOS 浮层、全局快捷键、麦克风、扬声器、摄像头、Appshot、显示器帧，以及记忆与后台任务界面   | Electron Host 通过回环 WebSocket 连接 Live daemon。独立 daemon 或 Web Shell 负责通话编排、模型、任务和持久记忆 |

## 1. CUA Driver

### 1.1 默认 Computer Use action

默认 `qwen-cua-driver mcp` 使用下面 19 项 Computer Use 契约。TypeScript 门面提供 camelCase 方法。应用模式优先从当前窗口的短元素 ID 或截图坐标寻址，该引用受当前会话与窗口观测约束。桌面模式的坐标来自当前会话最新的主显示器截图。窗口和显示器变化后重新观察。 [生成的 19 项接口](../../../packages/cua-driver/typescript/computer-use/interface.json) · [门面实现](../../../packages/cua-driver/typescript/computer-use/runtime.js) · [注册表投影](../../../packages/cua-driver/rust/crates/cua-driver-core/src/tool.rs)

| MCP 名称                      | TypeScript 方法                                   | 能力                                                         |
| ----------------------------- | ------------------------------------------------- | ------------------------------------------------------------ |
| `get_state`                   | `cua.getState`                                    | 枚举应用和窗口                                               |
| `get_app`                     | `cua.getApp`                                      | 解析应用并返回完整 AX 观测，唯一的已停止应用可为观测而启动   |
| `get_ax_state`                | `app.getAXState`                                  | 读取树文本，首次全量、后续差分，可强制全量和调整文本预算     |
| `get_screenshot`              | `app.getScreenshot` / `cua.desktop.getScreenshot` | 只截图，应用窗口或桌面主屏                                   |
| `get_ax_state_and_screenshot` | `app.getAXStateAndScreenshot`                     | 同一次取 AX 与窗口图像                                       |
| `click`                       | `click`                                           | 单击短元素 ID 或截图坐标，可附修饰键                         |
| `double_click`                | `doubleClick`                                     | 双击元素或坐标                                               |
| `right_click`                 | `rightClick`                                      | 右击元素或坐标                                               |
| `scroll`                      | `scroll`                                          | 对目标元素或坐标滚动                                         |
| `drag`                        | `drag`                                            | 在当前截图上从起点拖到终点，有后台投递限制                   |
| `type_text`                   | `typeText`                                        | 在光标处插入文字                                             |
| `set_value`                   | `app.setValue`                                    | 替换指定可写控件的值并读回                                   |
| `press_key`                   | `pressKey`                                        | 按键或附修饰键的组合                                         |
| `hotkey`                      | `hotkey`                                          | 执行组合键                                                   |
| `key_down`                    | `cua.desktop.keyDown`                             | 按住当前会话拥有的桌面键                                     |
| `key_up`                      | `cua.desktop.keyUp`                               | 释放当前会话持有的键                                         |
| `paste`                       | `app.paste`                                       | 临时剪贴板粘贴并恢复原内容。实际原生实现仅 macOS             |
| `select_text`                 | `app.selectText`                                  | 选中控件中唯一匹配的文字。实际原生实现仅 macOS               |
| `perform_secondary_action`    | `app.performSecondaryAction`                      | 执行已观测到的指定控件辅助动作，动作名和适用性由平台控件决定 |

`click`、`double_click`、`right_click`、`scroll`、`drag`、`type_text`、`press_key` 和 `hotkey` 同时有 `app` 与 `cua.desktop` 路径。持键归会话所有，正常重置、结束或运行时关闭会清理。进程被强杀时无法保证释放。兼容门面中列出某项动作，仍需原生目标能执行它。 `cua.getBrowser`、`cua.getTab`、`cua.createBrowserTab` 返回独立的 `@qwen-code/browser-use` 对象，走该 SDK 的扩展连接。它们与下文的原生 `browser_*` 是两条集成路径。 [门面说明](../../../packages/cua-driver/typescript/computer-use/README.md) · [浏览器门面源码](../../../packages/cua-driver/typescript/computer-use/browser.js) · [桌面持键](../../../packages/cua-driver/rust/crates/cua-driver-core/src/desktop_keyboard.rs)

### 1.2 完整 native 工具注册表

下表和下一节合计 **58 个跨平台注册名**，另有 macOS 2 个、Windows 1 个、Linux 4 个平台专属名。由 CLI 宿主额外注入的 `check_for_update` 单列。Linux 指可用的 X11 实现。原生工具可以通过完整列表或宿主启用的附加面暴露，实际枚举仍受策略、分发与宿主注册影响。原生表与 19 项门面有重名。 `contract/manifest.json` 的 **30 项**是共享类型契约，范围由 manifest 的逐项平台字段决定。 [macOS 注册](../../../packages/cua-driver/rust/crates/platform-macos/src/tools/mod.rs) · [Windows 注册](../../../packages/cua-driver/rust/crates/platform-windows/src/tools/impl_.rs) · [Linux 注册](../../../packages/cua-driver/rust/crates/platform-linux/src/tools/impl_.rs) · [共享注册与能力标签](../../../packages/cua-driver/rust/crates/cua-driver-core/src/tool.rs) · [生成的类型契约](../../../packages/cua-driver/contract/manifest.json)

| 能力             | 注册 action / tool                                                                                        | 平台或行为边界                                                                                                                                                        |
| ---------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 应用与窗口枚举   | `list_apps`、`list_windows`                                                                               | 三端。枚举运行中的应用与窗口，应用列表也包含可发现的已安装应用                                                                                                        |
| 应用与窗口控制   | `launch_app`、`kill_app`、`bring_to_front`、`set_window_frame`                                            | 三端。启动、终止、前置窗口、设置几何并读回。精确目标、资源授权和应用拒绝都影响结果                                                                                    |
| 本机菜单         | `invoke_menu`                                                                                             | 三端。按精确原生菜单路径逐层解析调用。可访问的菜单范围由应用和平台决定                                                                                                |
| 窗口观测         | `get_window_state`、`get_accessibility_tree`、`zoom`                                                      | 三端。窗口截图与树、独立结构化树、窗口区域截图；统一标注目标窗口和观测。原生独立 `screenshot` 已从常规注册移除                                                        |
| 桌面观测         | `get_desktop_state`、`get_screen_size`、`get_cursor_position`                                             | 三端。读取主屏画面、尺寸和指针位置；原生观测按平台和请求范围返回有界内容                                                                                              |
| 光标与鼠标       | `move_cursor`、`click`、`double_click`、`right_click`、`drag`、`scroll`                                   | 三端。窗口内可按 AX 元素或像素目标执行各自支持的动作。桌面模式是显式作用域                                                                                            |
| 持鼠标与并行拖动 | `mouse_button_down`、`mouse_drag`、`mouse_button_up`、`parallel_mouse_drag`                               | Linux X11 专属。按住、移动、释放与并行任务，依赖 X11 侧目标、输入能力与相应授权                                                                                       |
| 键盘与输入       | `type_text`、`press_key`、`hotkey`、`key_down`、`key_up`                                                  | 三端。文本插入、按键、组合键和会话级桌面持键。终端类应用有单独的键事件路径                                                                                            |
| 语义编辑         | `set_value`、`perform_secondary_action`                                                                   | 三端。改控件值或执行控件提供的次要动作，例如选择、展开或切换，实际集合由控件能力决定                                                                                  |
| 选中文本与粘贴   | `select_text`、`paste`                                                                                    | macOS 专属。唯一文字匹配的选择，或从临时剪贴板粘贴后恢复                                                                                                              |
| 系统剪贴板       | `clipboard_read`、`clipboard_write`                                                                       | 三端。读已有 MIME/类型及可选纯文本，写文本、图像或文件 URL                                                                                                            |
| Agent 光标       | `set_agent_cursor_enabled`、`set_agent_cursor_motion`、`set_agent_cursor_theme`、`get_agent_cursor_state` | 三端。会话级显隐、移动动画、主题和状态；macOS 另有窗口画中画预览。主题制作与安装属于本机 CLI                                                                          |
| 效果校验         | `verify_state`                                                                                            | 三端。精确窗口上的 1–8 个 AND 条件，检查存在、边界和元素值／启用／选中。元素存在条件不能用来断言不存在。支持有界轮询、稳定样本和可选末帧截图                          |
| 许可与诊断       | `check_permissions`、`health_report`、`get_config`、`set_config`                                          | 三端。报告许可、环境和探针，读取/更改驱动配置。各系统对许可字段的实现不同                                                                                             |
| 窗口诊断         | `debug_window_info`                                                                                       | Windows 专属的窗体诊断                                                                                                                                                |
| 会话             | `start_session`、`get_session`、`list_sessions`、`end_session`、`escalate_session`、`get_session_state`   | 三端。绑定所属 transport，会话结束清理状态。最后两项是旧采集范围兼容入口                                                                                              |
| 轨迹与回放       | `start_recording`、`stop_recording`、`get_recording_state`、`replay_trajectory`、`install_ffmpeg`         | 三端注册。记录会话动作、结果和可取到的前后截图/树。可选录制主显示器 H.264 MP4。macOS 15+ 走原生 ScreenCaptureKit，Windows/Linux 走 FFmpeg。回放复用工具分发与当次许可 |
| 兼容网页入口     | `page`                                                                                                    | 三端注册。包含下节的 7 个 action，平台实现和启动策略各有限制                                                                                                          |
| 版本查询         | `check_for_update`                                                                                        | CLI 宿主注册的只读工具，查询更新。仅使用基础嵌入式 SDK 时依赖宿主是否注入                                                                                             |

旧调用 `type_text_chars` 在分发时解析为 `type_text`，当前三端生产注册表均未将它作为独立工具列出。平台实现文件里的未注册结构、非目标平台 stubs、example 与测试 probe 也不计入。 `click` 等通用动作的 `ActionResult.effect` 有 `confirmed`、`partial`、`unverifiable`、`suspected_noop`、`refused`。任务级状态用 `verify_state` 验证，其状态为 `satisfied`、`unsatisfied`、`unknown`。对已送出但效果不明的输入，先观测再决定下一步。 [分发与别名](../../../packages/cua-driver/rust/crates/cua-driver-core/src/tool.rs) · [动作结果](../../../packages/cua-driver/docs/action-result-contract.md) · [版本工具](../../../packages/cua-driver/rust/crates/cua-driver/src/check_update_tool.rs) · [轨迹实现](../../../packages/cua-driver/rust/crates/cua-driver-core/src/recording_tools.rs)

### 1.3 原生浏览器与兼容 page

| 原生注册名                | Action / 能力                                                                                                                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `get_browser_state`       | 以进程和窗口绑定浏览器，枚举绑定中的标签页或取指定标签页快照。 `dom_refs_v1` 返回 DOM 引用，`semantic_v2` 联合 AX、DOM、布局和视口，支持按语义查询、局部读取和分页引用。可请求该标签页的视口 PNG |
| `browser_prepare`         | 检查已在运行且可确认归属的端点。支持创建临时或有名称的隔离 profile。已登录 profile 属于单独授权的策略分支                                                                                        |
| `browser_navigate`        | 精确标签页导航。导航使旧快照引用失效                                                                                                                                                             |
| `browser_click`           | 对当前引用或受支持的视口坐标单击，有 `trusted` 和 `dom_event` 投递路线，覆盖范围随绑定与平台变化                                                                                                 |
| `browser_type`            | 在可编辑引用上用 `insert_text` 或 `keystrokes` 输入，可选择替换或清空                                                                                                                            |
| `browser_pointer`         | `hover`、`right_click`、`double_click`、`scroll`、`drag`。按引用和输入路线验证，后台保持不了时返回拒绝                                                                                           |
| `browser_dialog`          | `inspect`、`accept`、`dismiss`。限网页 JavaScript 对话框，接收/关闭要求当前 ID。Linux 的关闭或确认需要显式前台投递                                                                               |
| `browser_set_input_files` | 给当前文件输入框关联已获准的本机文件，设备路径不回显                                                                                                                                             |
| `browser_download`        | 通过当前页面引用触发下载，落到明确授权的目录，回执不回显源链接或文件路径                                                                                                                         |

三端原生工具采用 CDP Chromium 路线。浏览器产品、协议和窗口／标签页归属必须由平台证明；支持列表不能仅从产品枚举推导。Firefox/Safari 的 typed native route 当前拒绝，旧 `page` 的读取或 Apple Events 连接是独立入口。 [浏览器注册和 schema](../../../packages/cua-driver/rust/crates/cua-driver-core/src/browser/tools.rs) · [指针](../../../packages/cua-driver/rust/crates/cua-driver-core/src/browser/pointer.rs) · [下载](../../../packages/cua-driver/rust/crates/cua-driver-core/src/browser/download.rs) · [浏览器引擎边界](../../../packages/cua-driver/docs/browser-engine-support-plan.md)

| `page.action`                    | 平台可用性和默认行为                                                                                                             |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `get_text`、`query_dom`          | 三端默认可用。Mac 有 Apple Events、CDP、AX 后端。Windows UIA 与 Linux AT-SPI 的读取是可访问性映射，支持的选择器范围比真实 DOM 窄 |
| `execute_javascript`             | 三端有后端。依赖实际浏览器或应用的 Apple Events / CDP 能力，默认受兼容写操作门限制                                               |
| `click_element`                  | macOS 和 Windows 有实现。Linux 默认返回未实现。受兼容写操作门限制                                                                |
| `insert_text`、`type_keystrokes` | macOS 提供 CDP 输入实现。Windows、Linux 保留未实现的默认后端。受兼容写操作门限制                                                 |
| `enable_javascript_apple_events` | macOS 专属的浏览器设置操作，默认受兼容写操作门限制，另需人类确认                                                                 |

[共享 `page` 分发](../../../packages/cua-driver/rust/crates/cua-driver-core/src/page.rs) · [macOS 后端](../../../packages/cua-driver/rust/crates/platform-macos/src/tools/page.rs) · [Windows 后端](../../../packages/cua-driver/rust/crates/platform-windows/src/tools/page.rs) · [Linux 后端](../../../packages/cua-driver/rust/crates/platform-linux/src/tools/page.rs)

### 1.4 SDK、运维和平台边界

| 接入面                                              | 能力                                                                                                                                                                                                                                                                                       |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@qwen-code/cua-sdk`、Python `cua_driver`、Rust SDK | 进程内 runtime 或显式连接 daemon。提供 metadata、available、工具发现、泛型调用、类型化 30 项契约、会话和关闭。支持受宿主监督、通过继承 stdio 通信的独立 worker。Rust 宿主另可接入自备认证通道，并注入授权与活动观察。SDK 门面有独立的取消/重连语义                                         |
| C ABI v1                                            | `abi_version`、`abi_is_compatible`、`buffer_free`、`create`、`destroy`、`is_available`、`metadata_json`、`list_tools_json`、`invoke`、`session_create`、`session_destroy`、`session_invoke`、`shutdown`、`operation_cancel`、`operation_release`，符号均有 `cua_driver_` 前缀和 `_v1` 后缀 |
| 发现与调用 CLI                                      | `mcp`、`mcp-config`、`list-tools`、`describe`、`call`、`manifest`、`dump-docs`                                                                                                                                                                                                             |
| 服务与会话 CLI                                      | `serve`、`status`、`stop`、`revoke`、`sessions list`。普通 MCP 和 SDK 调用可使用 transport 隐式会话。daemon 接受本机 socket 或 Named Pipe，并可选开启带认证的回环 HTTP MCP                                                                                                                 |
| 运行诊断和配置 CLI                                  | `doctor`、`diagnose`、`permissions status` / `permissions grant`（macOS）、`config show` / `get` / `set` / `reset`                                                                                                                                                                         |
| 记录与制品 CLI                                      | `recording start` / `stop` / `status` / `render`、`cursor-theme validate` / `build` / `inspect` / `preview` / `install` / `list` / `uninstall`                                                                                                                                             |
| 安装维护 CLI                                        | `update`、`check-update`、`channel status` / `set`、`autostart enable` / `disable` / `status` / `kick`（Windows）、`skills install` / `update` / `uninstall` / `status` / `path`                                                                                                           |
| 遥测 CLI                                            | `telemetry enable` / `disable` / `status` / `reset-id` / `inspect`。实现还有 `telemetry install-event` 安装事件分支。Qwen 分发默认关闭遥测                                                                                                                                                 |
| 权限与投递                                          | OS 许可与宿主启动选定的 `standard`、`bounded`、`unrestricted` 是两层。工具/资源清单约束浏览器、原生动作与受保护资源。普通调用依所属 transport 隐式建会话，受控释放、资源归属和动作回执由 runtime 持有                                                                                      |
| 坐标和能力标签                                      | 原生像素坐标及 Qwen 归一化约定。浏览器 CSS 坐标与原生转换分开。 `tools/list` 附输入/输出 schema、注解、能力和风险元数据。能力标签从类型契约和原生表补全，`input.delivery_mode` 以当前 schema 为准                                                                                          |

[SDK 和安装说明](../../../packages/cua-driver/README.md) · [SDK 实现](../../../packages/cua-driver/rust/crates/cua-driver-sdk/src/lib.rs) · [C ABI](../../../packages/cua-driver/rust/include/cua_driver_abi.h) · [CLI 解析及 manifest](../../../packages/cua-driver/rust/crates/cua-driver/src/cli.rs) · [授权策略](../../../packages/cua-driver/rust/crates/cua-driver-core/src/policy.rs) · [回环 HTTP MCP](../../../packages/cua-driver/rust/crates/cua-driver/src/mcp_http.rs)

| 平台      | 可复用能力和验收边界                                                                                                                                                                |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS     | AX 树、窗口截图、精确窗口或元素、语义与定向键鼠、背景交互、原生光标和 macOS 专属的选区/粘贴。屏录、AX 与负责的 App 身份绑定。动作矩阵显示后台拖拽、滚动及各应用表现存在差异         |
| Windows   | Win32 窗口、UIA 树和控件模式、WGC/窗口截图、具备条件时的键鼠投递。专属窗口诊断可见。UIAccess 有独立签名和安装条件。Richer schema 与注册不能替代目标完整性级别及具体前/后台组合验收  |
| Linux X11 | X11 + AT-SPI、主屏/窗口截图、应用、键鼠、剪贴板与 Linux 专属持鼠标动作。支持 XWayland 中的 X11 应用。原生 Wayland 路径已移除。Xvfb 结果只覆盖其测试条件，不能代表独立 Xorg 输入路由 |

源码中的平台注册结论与历史验收记录并列阅读。特别关注 `delivery_mode`、控件可操作能力、窗口遮挡、焦点、目标快照与已投递的未知效果。 [动作支持矩阵](../../../packages/cua-driver/docs/action-support.md) · [Qwen 平台移植记录](../cua-upgrade-platform-ports.md) · [Qwen 验收记录](../cua-upgrade-acceptance-2026-10.md)

## 2. Live Host

### 2.1 用户能力与 owner

| 能力             | Host 当前行为                                                                                                                                                                          |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 启用与生命周期   | macOS 原生签名 Electron 组件。装载已有 daemon 发现记录，通过回环 `/live/host` 完成版本和实例校验。未握手或断开时停用媒体与热键。首次原生服务全部就绪后可自动开始一次会话               |
| 悬浮界面         | 初始化授权窗、小球、麦克风音量、输入转写与回应字幕、错误/就绪状态。悬停工具区、按需设置、摄像头预览。拖动与位置记忆、屏幕可用区域限位、热插拔回收、可交互区域开关和 renderer 恢复      |
| 快捷键与菜单     | 默认 `Command+E`，受 daemon 配置控制。新快捷键注册成功后释放旧值，冲突保留原值。Tray 可显示悬浮窗、开始、开新对话、结束、退出                                                          |
| 通话             | 开始/切换、新对话、停止、独立输入/输出静音。状态包括 unavailable、idle、starting、listening、thinking、speaking、stopping、error。授权跳转可打开对应 Web Shell 会话                    |
| 麦克风           | 授权、自检、枚举和保存输入设备、失效时回退或重检、输入电平。AudioWorklet 输出单声道 16 kHz PCM16，静音释放输入 track 和 context                                                        |
| 扬声器           | 播放单声道 24 kHz PCM16，以系统输出设备时钟播放。按 epoch 和 outputId 排队与清理，支持开始/播完回执和协商式结束标记，流式重采样处理连续音频                                            |
| 前台窗口 Appshot | Screen + On Demand。原生模块选择可用的最前方非 Host 窗口，读取应用名、窗口标题、AX 文本和 PNG。需 AX 与屏录。多媒体传输用预览小图，实际资源可通过已授权资产路径移交                    |
| 单显示器采集     | Screen + Live Feed 或 daemon 请求的 Proactive 画面。可列举并选择一块显示器，跟随主屏或固定所选显示器。捕获其完整画面，排除 Host，需屏录。选定屏幕失联报告错误，切屏清除旧帧            |
| 摄像头           | Camera 单来源，镜像本地预览可单独隐藏。Live Feed 发送有界 JPEG，On Demand 获取单帧。较高分辨率静态图有单独资产链路，优先静态照，必要时变更采集约束后恢复，拿不到所需尺寸会报错         |
| 视觉模式与权限   | `screen` / `camera` 与 `on-demand` / `live-feed`。切换前验证目标来源授权，失败保留现有来源。Camera 需摄像头，屏幕模式按路径要求屏录和 AX。日常媒体设置有就绪回报、限流和旧请求失效处理 |
| 设置             | 语言 `zh-CN` / `en`，主题 `system` / `light` / `dark`，可打开已认证独立 daemon 的现有常规配置文件。主题与浮层位置由 Host 本地保存，语言看 daemon 能力协商                              |
| 记忆界面         | 连接支持 Memory 的独立 daemon 时可开关记忆/视觉记忆、选择/新建/改名库和换整理模型。切库、新建、换模型受通话锁定。状态和本地 SQLite 记忆属于 `qwen-live`                                |
| 子智能体面板     | 协商后提供摘要、分页、详情、任务状态与计数、委托/活动/计划/工具和结果。支持对单任务 Stop，对可验证的权限请求 Allow/Deny。关闭面板保留任务。独立 daemon 决定任务状态、权限和可停止性    |
| 故障与退出       | 自检、媒体链路、renderer 或就绪失败时暂停相关功能或停通话。 `Quit Host` 对支持的独立 daemon 请求带回执的关闭，传统 Web Shell 连接只停 Live；重连期间锁定原实例                         |
| 诊断与发布       | `--live-debug` 输出 Host 诊断；源码还有另行启用的本地输入/输出 PCM 诊断捕获，启用后会写入真实音频。原生模块随 Host 独立 macOS 发行包签名与发布                                         |

[Live Host README](../../../packages/live-host/README.md) · [Host main 入口](../../../packages/live-host/src/main/index.ts) · [Appshot 原生实现](../../../packages/live-host/src/native/appshot.mm) · [麦克风和播放](../../../packages/live-host/src/preload/audio-engine.ts) · [Camera](../../../packages/live-host/src/preload/camera-engine.ts) · [任务面板](../../../packages/live-host/src/main/subagents-windows.ts) · [Qwen Live daemon](../../../packages/qwen-live/README.md)

### 2.2 Renderer / preload action

| 接口                 | 分组                | 当前方法                                                                                                                     |
| -------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `LiveHostApi`        | 通话与权限入口      | `toggle`、`newConversation`、`stop`、`quit`、`openWebShellForPermission`、`requestPermission`                                |
| `LiveHostApi`        | 音频                | `setInputMuted`、`setOutputMuted`、`listInputDevices`、`setInputDevice`、`onInputLevel`                                      |
| `LiveHostApi`        | 视觉                | `setVisualSource`、`setVisualMode`、`setScreenDisplay`、`attachCameraPreview`                                                |
| `LiveHostApi`        | 设置                | `memoryAction`、`setLanguage`、`setTheme`、`setSettingsOpen`、`openConfig`、`onSettingsDismiss`                              |
| `LiveHostApi`        | 浮层与状态          | `setOverlayLayout`、`onOverlayOffset`、`dragOverlay`、`getState`、`onState`、`setSubagentsHover`、`setSubagentsKeyboardHeld` |
| `SubagentsWindowApi` | 单独面板            | `getState`、`onState`、`setHover`、`setKeyboardHeld`、`back`、`expand`、`close`、`openDetail`、`control`                     |
| `NativeAppshot`      | 进程内 native addon | `getPermissionState`、`requestAccessibility`、`requestScreenRecording`、`captureAppshot`、`listDisplays`、`captureDisplay`   |

`requestPermission` 可选 `microphone`、`camera`、`accessibility`、`screenRecording`。 `dragOverlay` 三阶段为 `start`、`move`、`end`，位置算法可以在工作区内自由拖动。进程内还有用于管理设备和回传数据的 IPC。音频 `live:audio:` 族包含 `initialize`、`deactivate`、`recheck`、`set-capture`、`set-output-muted`、`set-output-end-marker-mode`、`play`、`output-finished`、`clear`、`input`、`diagnostic`、`capture-ready`、`capture-error`、`self-check`、`output-error`、`playback-started`、`playback-completed`。相机 `live:camera:` 族包含 `set-capture`、`capture-once`、`deactivate`、`frame`、`ready`、`snapshot-result`、`capture-error`、`diagnostic`。 `live:pointer-interactivity` 汇报浮层当前可交互区域。 [主界面接口](../../../packages/live-host/src/shared/host-api.ts) · [子智能体窗口接口](../../../packages/live-host/src/shared/subagents-api.ts) · [主 preload](../../../packages/live-host/src/preload/index.ts) · [native addon 类型](../../../packages/live-host/src/main/native-appshot.ts)

### 2.3 Live Host ↔ daemon action

| 方向/接口     | 消息                                                                      | 行为或子 action                                                                                                                                                                   |
| ------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host → daemon | `host.hello`、`host.pong`、`host.shortcut_result`                         | 握手，心跳应答，快捷键改动结果                                                                                                                                                    |
| Host → daemon | `host.action`                                                             | `toggle`、`new`、`stop`、`mute`，最后一项含独立输入/输出状态                                                                                                                      |
| Host → daemon | `host.language_action`、`host.memory_action`                              | 换语言。记忆动作是 `set_enabled`、`set_visual_enabled`、`select`、`create`、`rename`、`set_model`                                                                                 |
| Host → daemon | `host.visual_settings`、`host.visual_frame`、`host.visual_capture_result` | 来源/模式/显示器和权限回报、持续 JPEG、单次截取结果或错误                                                                                                                         |
| Host → daemon | `host.playback_started`、`host.playback_completed`                        | 按 epoch / outputId 汇报设备播放状态                                                                                                                                              |
| daemon → Host | `host.welcome`、`host.state`、`host.subagents`、`host.error`              | 连接能力和就绪、通话/视觉状态、任务快照、错误                                                                                                                                     |
| daemon → Host | `host.language_result`、`host.memory_result`                              | 语言与记忆设置回执                                                                                                                                                                |
| daemon → Host | `host.ping`、`host.set_shortcut`、`host.capture_visual`                   | 心跳、注册/替换快捷键、请求采集当前选中视觉来源                                                                                                                                   |
| daemon → Host | `host.clear_output`、`host.output_audio_finished`                         | 清播放队列、指定输出流的结束标记                                                                                                                                                  |
| 双向二进制    | 输入 PCM16 / 输出 PCM16                                                   | 输入带 epoch，输出带 epoch 和 outputId。控制帧有 512 KiB 上限，入站麦克风 payload 上限 64 KiB，播放 payload 上限 256 KiB。输入图像 JPEG 上限 190 KiB，实时视觉限定在 1920×1080 内 |
| HTTP          | `POST /live/subagents`                                                    | `list`（含分页与当前任务）、`stop`（指定任务）、`permission`（指定请求，`allow` / `deny`）                                                                                        |
| HTTP          | `POST /live/quit`                                                         | 关闭认可的独立 daemon 实例，Host 等待匹配回执或已确认的原实例退出                                                                                                                 |

连接协商用 `outputAudioEndMarkerV1`、`displayCaptureV1`、`daemonShutdownV1`、`uiLanguageV1`、`subagentsV1`、`subagentsControlV1` 和可选记忆状态决定当前可用面。前台模型工具 `appshot` 由 Live daemon 注册，无参数、On Demand 才可调用。它返回选中来源的元数据与资产引用。需要视觉推理的图片可由 daemon 的 `handoff` 路径交给下游。Monitor、任务调度和记忆写入也是 daemon 能力，Host 提供采样或显示。 [v9 消息定义](../../../packages/live-host/src/shared/protocol.ts) · [回环连接和 HTTP](../../../packages/live-host/src/main/daemon-connection.ts) · [子智能体控制类型](../../../packages/qwen-live/src/subagents/types.ts) · [模型工具](../../../packages/qwen-live/src/tools/definitions.ts) · [模型对 Appshot 的输入约定](../../../packages/qwen-live/src/realtime/instructions.ts)

## 3. Skydive 审阅索引

| 拟议能力         | 现在有的实现证据                                                                      | 与 Skydive RFC 的接口差异                                                                       |
| ---------------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 桌面感知与动作   | Driver 有窗口树/截图、桌面状态、短 ID/元素 token、应用和键鼠、动作回执、独立效果校验  | Skydive 需要绑定所依据的视频帧、显示器代际与控制租约；复用前需核对当前工具的目标范围与回执适配  |
| Tree 与采屏      | Driver 三端窗口观测与差分，Host macOS 前台窗口 AX/图像和单显示器 JPEG 采样            | 两者没有暴露 Skydive 的高清主屏加副屏缩略图拼接协议；显示器选择与拼屏是独立能力                 |
| 热键、浮层和音频 | Live Host 有授权、全局快捷键、小球/窗口几何、音频输入输出、错误恢复和帧队列           | Live Host 的浮层自由拖动并记坐标；Skydive 的窗口跟随和左中右三态是新交互                        |
| 屏幕标注         | Driver 有会话光标、主题、动作反馈和 Mac 画中画。Live Host 有字幕、状态和子智能体面板  | 现有 action 表无箭头/文字的通用 `ink`、随窗口移动的用户标注以及 32 个独立 CanvasWindow 契约     |
| 传输与本地状态   | Driver 有本地 transport/SDK；Host 用回环 WS 送 PCM16/JPEG，由 daemon 持有 SQLite 记忆 | Driver 的 H.264 用于录制文件。Skydive 的远端 WebRTC/H.264、帧关联和本机任务 SQLite 属于拟议链路 |

[Skydive 架构 RFC](skydive-desktop-rfc.zh-CN.md) · [Skydive 交互 RFC](skydive-interaction-rfc.zh-CN.md)
