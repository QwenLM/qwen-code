# RFC：Qwen Code Skydive 交互设计

[English](skydive-interaction-rfc.md) | [简体中文](skydive-interaction-rfc.zh-CN.md)

状态：提案。进程、信任边界与模型协议见 [Skydive 架构 RFC](skydive-desktop-rfc.zh-CN.md)。逐行命令、增量执行、抢控回执和实时 Ink 的实现提案见[流式动作 RFC](skydive-streaming-actions-rfc.zh-CN.md)。

## 1. 从 Web Shell 启动

在 Qwen Desktop 的 Web Shell 输入框工具区增加一个 Skydive 图标按钮。鼠标悬停或键盘聚焦时，用 Web Shell 现有 Tooltip 在按钮 **上方**显示 **Open Skydive**，键盘可以用 Enter 或 Space 激活。按钮的可访问名称同为 `Open Skydive`。点击时进入原生授权流程。已有会话时，重复点击只显示该会话的悬浮条。热键可打开入口或停止，首次授权和重新启用仍从桌面按钮发起。 [Web Shell Tooltip](../../../packages/web-shell/client/components/ui/tooltip.tsx)

附图提供了四个交互线索。图 1 展示带麦克风的紧凑输入条，图 2 展示独立关闭控件，图 3 展示工具区图标入口，图 4 展示上置提示。Qwen 使用自己的图标、色彩与原生控件样式。悬浮条常驻显示关闭按钮和麦克风状态，并在共享或暂停时给出可辨识的状态文字。

## 2. 首次授权与语音

```mermaid
flowchart TD
  Click["点击 Open Skydive"] --> Check{"有可用 WebRTC 实时视频模型？"}
  Check -->|"否"| Setup["打开模型配置或显式选择图片模式"]
  Setup -->|"模型可用且已选择模式"| Explain
  Check -->|"是"| Explain["原生授权页：解释录屏和麦克风用途"]
  Explain --> Screen{"用户同意录屏并选择屏幕？"}
  Screen -->|"否"| Block["停留在授权页，可重试或关闭"]
  Screen -->|"是"| Mic{"允许麦克风？"}
  Mic -->|"是"| Scope["确认共享范围、操作权限、媒体类型与接收方"]
  Mic -->|"否或跳过"| ScopeText["确认同样的范围，使用文字模式"]
  Scope --> Start["启动悬浮条，麦克风默认关闭"]
  ScopeText --> Start
```

首次启动页列出 **屏幕录制** 和 **麦克风** 两项，按顺序引导用户授权。录屏是可见桌面协作的前置条件。拒绝录屏时保留重试入口，采屏和键鼠操作均保持关闭。默认使用已验收的 WebRTC 实时视频模型。原生确认页分别展示会接收实时视频的模型与服务，图片模式由用户另行选择并确认。拒绝麦克风时可继续用文字。已授予的系统权限会重新检查，无需重复弹窗。启动后麦克风默认关闭。用户按下麦克风按钮才开启收音，再按关闭。若所选路线未启用语音能力，说明原因并提供文字输入。权限确认和系统弹窗期间暂停感知，只有用户确认本次范围与目的地后才开始会话。运行中撤销录屏权限会暂停会话。撤销麦克风权限会关闭收音，保留文字输入。

macOS 在主动请求录屏后若预检仍未通过，保留 **Retry**、**Open System Settings** 和 **Close**。**Retry** 只重新检查权限，同一个预览进程最多发起一次系统录屏请求。打开系统设置后保留原生助手，可再次从 Web Shell 打开并检查当前权限。已有授权对话框时，重复打开会聚焦同一个对话框。只有本次授权仍有效且录屏预检通过后，才进入可选麦克风或显示器选择步骤。 [Apple 录屏设置](https://support.apple.com/guide/mac-help/control-access-screen-system-audio-recording-mchld6aa7d23/mac)

| 平台    | 原生授权路径                                                                                                                                             |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS   | 由签名后的 Swift Skydive App 发起系统录屏和麦克风授权，必要时打开对应的系统设置页。桌面控制所需的辅助功能或输入监听许可单独说明                          |
| Windows | 通过 Windows Graphics Capture 的系统选择器确认要共享的显示器。涉及多个屏幕时逐一确认。麦克风不可用时引导至系统 **隐私和安全性 → 麦克风**，返回后重新检测 |

[Apple 屏幕采集](https://developer.apple.com/documentation/screencapturekit) · [Apple 麦克风授权](https://developer.apple.com/documentation/bundleresources/requesting-authorization-for-media-capture-on-macos) · [Windows 屏幕采集](https://learn.microsoft.com/en-us/windows/apps/develop/media-authoring-processing/screen-capture) · [Windows 麦克风设置](https://support.microsoft.com/en-us/windows/privacy/turn-on-app-permissions-for-your-microphone-in-windows)

## 3. 悬浮条与跨屏行为

启动后，原生悬浮条锚定到鼠标下可见窗口的上边缘，首次居中。顶部空间不足时贴在窗口上边缘内侧，并限制在该屏幕的可用区域中。锚定窗口根据当前可见层级和指针位置选取，跳过 Skydive 自己的悬浮条和标注窗。鼠标下无可用窗口时，使用该屏幕可用区域的上边缘。屏幕锁定或进入受保护系统界面时隐藏悬浮条并暂停。

macOS 将系统会话失活、屏幕休眠和安全键盘输入纳入同一暂停条件。授权引导和预览均定期复查；检测到保护状态即隐藏浮条与标注、取消图片和 Live 路径、清空本次屏幕许可。系统回调和图片、Live 观测入口各自复核当前状态。隔离夹具用合成保护信号验证清理和旧授权回调失效。Windows 检查活动输入桌面并处理系统锁屏事件。两端恢复桌面可用后，用户须重新打开 Skydive 并确认共享。 [Apple 安全键盘输入说明](https://developer.apple.com/library/archive/technotes/tn2150/_index.html)

| 事件                             | 行为                                                                                                                                              |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 拖动悬浮条把手                   | 只预览 X 轴位移。松手后选最近的 **靠左、居中、靠右** 锚点。三个锚点分别对齐目标窗口可见区域的左缘、中心与右缘，各留安全边距。拖动取消时回到原锚点 |
| 鼠标换窗口或跨屏                 | 在同一个候选窗口或显示器上稳定约 150 ms 后跟随，保留当前左/中/右选择。同屏小幅移动保持锚点。跨屏重算缩放、工作区和窗口交集                        |
| 拖动或编辑文字时换窗             | 把最新候选记为待应用，等松手或文字编辑结束再迁移。迁移本身不夺焦点，也不重启会话                                                                  |
| 鼠标进未共享屏幕                 | 悬浮条本地跟随并提示 **此屏幕未共享**。暂停向该屏幕发送键鼠动作和桌面标注。用户须经权限流程新增共享；悬浮条的位置不改变采集范围                   |
| 关闭悬浮条、窗口失效或显示器移除 | 用户点关闭即停止会话并清除标注。目标窗口失效或屏幕拔出时重选可见锚点，放弃过期窗口的待执行动作                                                    |

只保存左、中、右三种位置状态。窄窗使用紧凑布局，可用空间仍不足时以屏幕工作区计算三锚点。悬浮条仅在布局、窗口几何变化或换屏时自动更新 Y 坐标。提供可键盘操作的左、中、右位置选项。Mac 用非激活 NSPanel，Windows 用不抢焦点的原生窗。只有用户明确进入文本编辑时才请求焦点，编辑结束后退出该模式。

Windows 按当前工作区、DPI 和可见按钮数量排布浮条。宽度不足时将按钮换行，保留 **Stop Live**、**Cancel response** 和 **Review Ink** 等当前模式的按钮。模式或工作区变化时重新计算行数和浮条高度。拖动期间沿用按下时的尺寸、Y 坐标和左、中、右吸附点，松手后再应用当前布局。换行只影响本地浮条几何。

macOS 以 AppKit 字段编辑器的状态暂停自动跟随和位置选择，从文本框取得焦点时生效。Enter 提交本机标注文字并请求绘制示例，Esc 放弃尚未提交的修改。Tab、Shift+Tab 或浮条失去键盘焦点时保留标签并结束编辑，绘制仍由用户另行触发。屏幕拓扑变化和会话暂停放弃仍在编辑的内容。输入法正在组字时，这些按键继续由 AppKit 处理。 [Apple 字段编辑器](<https://developer.apple.com/documentation/appkit/nscontrol/currenteditor()>)

Windows 的 **Ink** 显式打开原生标签对话框，并固定点击时的目标窗口。编辑期间暂停浮条跟随和位置选择。**Draw** 或 Enter 提交，**Cancel** 或 Esc 放弃。录屏来源失效、父进程退出、目标几何或屏幕拓扑变化、进入受保护桌面时作废本次输入。返回后恢复本机跟随。

例如用户从第一块屏幕的浏览器移到第二块屏幕的文档窗口，靠右的悬浮条会移到文档上边缘的右侧。原有箭头仍跟随其绑定窗口。物理鼠标移动按架构 RFC 触发人工接管。用户明确继续后，即使第二块屏幕已共享，执行器也须等该屏幕的新观测通过校验才可提交动作。

## 4. 屏幕标注

模型使用现有 `ink` 协议绘制。首批类型为 `arrow` 和 `text`。箭头用起点、终点和方向明确指向 UI，文字以纯文本渲染，并按可用区域换行。使用固定安全样式、限制文本长度和图元数量。用户可清除本会话标注。矢量框和压感笔迹沿用架构 RFC 的协议。开发版实现与验证见 §13。

例：用户说「指出导出按钮」，模型返回锚定文档窗口的一根箭头和“导出 PDF”标签。引擎验证当前窗口、显示器授权和来源观测，转换为窗口局部坐标后绘制。InkTracking 在窗口移动、跨屏或 DPI 变化时重新计算变换，最小化、关闭或遮挡时隐藏或裁剪。标注使用穿透输入的透明覆盖层。独立 `CanvasWindow` 继续受最多 32 个的限制。切换控制条位置不会移动绑定到原窗口的标注。

Mac 首选 Metal 绘制箭头几何，通过 Core Text 排版字形后交给 Metal 合成。Windows 用 DirectComposition 与 Direct2D/DirectWrite。只有验证标注层能从采集内容中排除的路径才开启外发和控制，避免标注反馈到模型。标注避开控制条与授权窗口，不能作为确认控件。macOS 在绘制包围区域与浮条相交时暂时隐藏整组标注。Windows 的图片标注按实际窗口区域裁掉相交部分，完全重叠时隐藏。移动浮条前先隐藏会被新位置遮挡的旧浮层。两端打开原生确认窗口前先隐藏既有标注，取消后仍须验证目标才能恢复显示。 [Win32 窗口区域](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setwindowrgn)

## 5. 验收

| 用例       | 期望                                                                                                                             |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 桌面入口   | 鼠标悬停与键盘聚焦均在上方显示 `Open Skydive`。重复点击只复用一个会话                                                            |
| 首次授权   | Mac 触发录屏和麦克风授权流程。Windows 使用系统选择器和麦克风设置引导。分别验证允许、拒绝、取消和撤销。只有麦克风被拒时仍可用文字 |
| 单屏与跨屏 | 横拖后只有左、中、右三个落点。验证窗口窄于控件、顶边空间不足、跨屏混合 DPI、鼠标在屏幕交界抖动和外接屏拔出                       |
| 权限与定位 | 浮条跟随到未共享屏幕，上行范围保持原授权。屏幕切换后旧坐标失效。拖动或编辑时无意外跳动与抢焦点                                   |
| 箭头与文本 | 实际绘制箭头和可读文字，随目标窗口移动和缩放。鼠标穿透，标注不会进入模型采集画面，关闭会话后图层消失                             |
| 受保护桌面 | 隐藏浮条与标注，作废待处理的图片或授权，终止 Live。桌面恢复可用后等待用户重新打开                                                |

逐行审阅、同一回复内写入与绘画、物理松键后的对账和目标窗 Live 标注，使用同一个任务完成[四项能力联合验收](skydive-streaming-actions-rfc.zh-CN.md#68-四项能力联合验收)。组件回环、桌面入口和真实模型的结果分开记录。

## 6. 首批实现与验证

首批交付 macOS 和 Windows 的桌面开发预览。Web Shell 仅在 Desktop 注入 Skydive 能力时显示入口。受管 Web Shell 通过 Tauri 命令启动当前平台的原生应用，Desktop 校验主窗口、当前运行时来源与当前页面的临时令牌。每个 Desktop 进程最多持有一个预览子进程，重复点击通知现有子进程，运行时停止或通信管道关闭时退出。

预览用于验证原生授权引导、三点吸附、跨屏跟随和本地合成标注。macOS 使用 Swift、AppKit 和 Metal 箭头。Windows 使用 Rust、Win32 与 DirectComposition，分别用 Direct2D 和 DirectWrite 绘制箭头与文字。Windows 保留系统选择器返回的捕获项，不从名称或尺寸推断屏幕身份。两端的开发入口均无键鼠注入。

## 7. 本机图片观测

macOS 14.2 及以上的开发预览提供显式的 **Inspect picture**，启用图片模型路径时显示为 **Picture**。用户在授权时选择显示器，点击按钮才读取当前目标窗口。Swift 引擎在所选显示器上只包含目标窗口，排除其子窗口，再将画面裁到窗口和工作区的交集。捕获前后和标注呈现前重新核对目标窗口、进程、显示器及几何。目标不可核验、被可见的同层窗口遮挡或授权已撤回时拒绝观测。当前预览不采样旋转显示器。

Picture 使用与单窗 Live 相同的显示器局部裁切坐标，将获准区域作为 ScreenCaptureKit 的源矩形。输出按显示器原生像素比例取样，比例最多为 2，最长边不超过 1920 像素。这样超宽屏上的小窗口也能保留实际像素密度。截图尺寸、模型图元坐标和 AX 控件框都使用同一可见区域。尺寸不符合预期或目标已变化时丢弃截图。 [Apple 源裁切](https://developer.apple.com/documentation/screencapturekit/scstreamconfiguration/sourcerect)

如果系统录屏预检通过，但 ScreenCaptureKit 没有返回本次授权的显示器，**Picture**、**Inspect screens** 和 **Live** 都显示「已授权的显示器无法采集」。多屏需要找到全部已授权显示器才能启动。现有授权与目标校验继续生效。验收时需分别证明 WindowServer 能识别窗口，以及 ScreenCaptureKit 能从已授权显示器实际读取像素。

原生查看窗口在内存里显示本次图片。**Show sample marker** 全程本地执行。开发环境另外启用 `QWEN_DESKTOP_SKYDIVE_PICTURE=1` 后，**Ask model** 展示已配置的图片模型和精确目标端点。用户输入问题并确认发送后，独立的 Qwen worker 经私有标准输入输出接收图片，调用一次兼容 Chat Completions 的视觉模型。图片和回复不写入普通会话。模型可以返回普通文字回答（见 §26）、箭头、文字标注、矢量框及压感笔迹，或者报告无匹配。每类标注最多一个。绘制标注前重新采集一帧留在本机，与已发送的图片比较。授权、窗口、几何或像素改变时弃用该结果。坐标从图片左上原点映回原窗口。真实端点和原生过滤效果仍需实测。

Windows 的 **Sample** 仅在点击时启动 WGC。预览使用系统选择器返回的原始捕获项。窗口排除设置通过检查后，先隐藏预览窗口并等待 DWM 刷新，再读取一帧。界面只显示尺寸，像素在本机释放。独立的 **Picture** 路径通过已确认的窗口句柄绑定图片观测，见 §17。

## 8. macOS 本机实时 WebRTC 开发路径

免 Key 的 `--test-window-rebind` 回环在 macOS arm64 通过，使用 Live 会话的单窗采集循环、合成帧源和原生 WebRTC。逐帧复核发现已授权窗口平移时，当场关闭旧源的提交许可。下一次查询即使又读到原位置，旧源也继续完成停止。夹具在这段等待中再发布最新位置，并向旧源投递独立图案。回环验证了停止确认前未启动新源，确认后只按最新位置启动一次，同一条 H.264 连接解码了替换画面，未收到旧源的独立图案或迟到标注。ScreenCaptureKit 权限、实际裁切像素和真实模型观测另行验收。

单窗 Live 以用户已确认的窗口身份和窗口内裁切区域为准。同显示器平移且窗口尺寸、DPI 与窗口内裁切区域一致时，保留原连接。设备先关闭旧采集源的提交许可，再确认 ScreenCaptureKit 已停止旧流，随后按新位置创建固定裁切的新流。直连与房间都作废旧布局的预览以及尚未通过投递闸门的帧，新布局首帧通过才恢复图像反馈。采集绑定仍是原窗口，同屏时浮条可以随鼠标移到其他窗口。遮挡、缩放、范围变化、移出授权显示器或停流失败时结束原会话。

开发版显式启用 **Live** 并确认共享范围与百炼模型目的地后，签名原生应用通过内嵌的 LiveKit WebRTC framework 创建连接。独立 Qwen worker 只经私有管道转发当前 Offer 和 Answer，API Key 由 worker 从 Qwen 用户配置解析。媒体不经过 worker。视频优先协商 H.264，音频媒体段默认设为 `inactive`。

macOS 和 Windows 的直连浮条会区分模型访问被拒绝（HTTP 401/403）、限流或额度不足（429）与其他 SDP 交换失败。Worker 只经私有管道返回预定义的失败类别。服务端错误正文、凭据和 SDP 内容不进入状态提示。连接失败时不启动采集，用户修正配置或稍后重试时仍需重新确认共享。HTTP 状态只能定位失败类别，具体原因须结合百炼工作区和接口配置核对。房间模式沿用独立的收尾与错误处理。 [百炼错误码](https://help.aliyun.com/zh/model-studio/error-code)

在 macOS 上，另行启用 `QWEN_DESKTOP_SKYDIVE_REALTIME_VOICE=1` 且系统已授予麦克风权限时，开发版可预留音频上行。预留期间关闭 WebRTC 音频设备的硬件输入。采集就绪后，再由用户按 **Mic** 挂接音轨并开启硬件输入。再次按下会关闭硬件输入并移除音轨。Windows 的录音和协商流程见 §21。真实设备的授权、停录和 VAD 响应都需实测。

原生端收到匹配的 `session.updated` 并核对媒体方向后才启动采集。单窗口采集队列在等候处理时只保留最新帧。发送前逐帧复核窗口身份、授权和年龄，丢弃超过 500 ms 或时间戳没有递增的帧。首帧通过检查后才显示正在共享。窗口、显示器或授权失效时停止采集并关闭 PeerConnection，恢复需重新确认。收到的实时文本结果仅在浮条显示。架构 RFC 仍要求验证模型实际使用的观测后才开放实时标注或键鼠执行。

macOS 单窗 Live 可暂存 ScreenCaptureKit 在启动确认前交付的一帧有效画面，确认和权限复核完成后才能提交。`idle` 表示画面未变，静止窗口保持共享。`blank`、`suspended` 或 `stopped` 立即关闭本次源的提交闸门，丢弃尚未获准的帧和标注建议，原生会话按现有流程收尾。房间发布进程的私有管道在写入前也复核该闸门。已经获准的分帧写入按原边界写完。合成回归覆盖启动、排队和迟到帧，真实单窗采集仍需验收。 [ScreenCaptureKit 帧状态](https://developer.apple.com/documentation/screencapturekit/scframestatus)

实时开发路径默认发布选定显示器上的当前窗口区域。整屏与多屏发布的开发验收见 §10。Windows 的本机连续采集与编码见 §11，单源与多屏实时发布分别见 §20 和 §22。已在 arm64 macOS 用校验后的 LiveKit 二进制通过免 Key 原生 H.264 回环。确认前接收端无视频 RTP，确认后接收端实际解码了两次多屏画面变化。音频 `inactive` 和预留 `sendonly` 两种协商都保持停录，且未收到音频 RTP。应用已内嵌该框架并通过构建和签名校验。 [固定版本 framework](https://github.com/livekit/webrtc-xcframework/releases/tag/150.7871.10) · [百炼 WebRTC 接入](https://help.aliyun.com/zh/model-studio/omni-realtime-webrtc-access)

## 9. macOS 本机多屏预览

点击 **Inspect screens** 后临时采集已选屏幕。当前鼠标所在的已授权屏幕进入大图，其余屏幕按原始宽高比排列为缩略图。授权跟踪显示器 ID 和设备 UUID，插入其他显示器时需重新选择。拓扑、缩放、旋转或权限变化会使正在捕获或显示的预览失效。采集过滤器排除 Skydive 自己的窗口，采集结束即停止各输入流。输出由 Core Image 在 Metal 上合成，留在浮条打开的本机预览窗口中。

收到所有已启动输入流的停止确认后，才显示本机预览。等待期间采集入口保持停用，用户仍可关闭 Skydive。锁屏、撤权或范围变化会丢弃原画面。任一路停止失败，浮条提示关闭 Skydive，本次进程内关闭 **Inspect screens**、**Picture** 和 **Live** 的采集入口。 [Apple 采集停止回调](<https://developer.apple.com/documentation/screencapturekit/scstream/stopcapture(completionhandler:)>)

同一画布只接收同一主机时钟上的帧事件。初版以主屏实际采集时间为基准，取各屏已知有效时间中最接近基准的点，要求最大时间差不超过 100 ms。主屏采集和各屏最新确认距合成均不超过 500 ms。收到系统的 `idle` 事件才可延长像素有效区间，并保留原采集时间。缺帧、黑屏或挂起时放弃该屏的原画面。开始采集后三秒没有取得可用组合就结束。只有主屏大图可映回桌面坐标，缩略图只提供屏幕身份。本机预览使用这些时间阈值。实时画布的帧龄与切换规则见 §10，模型观测绑定须独立验收。合成与坐标已用合成缓冲验证，实际屏幕授权、尺寸和覆盖层排除仍需真机验证。

## 10. macOS 整屏与多屏实时开发路径

启用开发选项 `QWEN_DESKTOP_SKYDIVE_REALTIME_DISPLAYS=1` 后，**Live** 增加 **Full screens**。确认页分别列出用户已授权的显示器名称和 ID、整屏可见内容的共享范围，以及实际模型接收方。用于测试内容。默认仍优先选当前窗口。新增显示器或改变已授权范围要重新确认。

会话配置通过后，对所选屏幕分别启动 ScreenCaptureKit。画布维持 1600×900 的固定出口。主屏变更时复用同一视频轨和各屏采集流，增加布局代际，并等所有屏幕收到切换后的帧或未变化确认。旧布局和失效画面在进入编码器前被丢弃。实时画布允许从系统确认的静止主屏继续构图，同时保留源采集时间。帧组最大偏差为 100 ms，最老确认允许 500 ms。稳定输出上限 15 fps，静止时至少间隔 750 ms 才再次发送。渲染只处理一个在途样本，队列只保留最新候选。

黑屏、挂起、权限撤销、安全键盘输入、锁屏、进入未授权显示器或显示拓扑变化时停止本次发布。首帧或切屏等待超过 3 秒，以及已有可用画面后连续 1 秒无法对齐或提交时关闭会话。实时动作仍服从 §8 的观测绑定要求。合成画布已通过本机 VideoToolbox H.264 硬件编解码和原生 LiveKit 回环。实际显示器采集和覆盖层排除、百炼模型接收及对画面的理解仍需分别验收。

切屏后，本机接纳新布局帧时更新提交超时。直连发送路径此时报告切换完成。房间路径在 Worker 确认配对当前布局的首个解码画面后，才报告切换完成。模型是否看到新布局由独立的端到端观测验收判定。

macOS 与 Windows 的直连文字预览根据 `response.created` 入队时已开始发送的布局记录回复归属。切换主屏时关闭文字预览入口，首张新布局帧提交后重新开启。只有同一回复的成功终态仍属于当前布局时，浮条才显示文字。等待期间开始的回复、缺少开始事件的终态和迟到的旧布局文字会被丢弃。取消回复继续按原响应 ID 核对，不依赖布局是否切换。 [百炼服务端事件](https://help.aliyun.com/zh/model-studio/server-events)

**Full screens** 在已授权画布仍有效、指针明确进入范围外的显示器时撤销本次共享。浮条、直连和房间复用同一个范围检查，指针移回后旧会话仍保持撤销。媒体与任务收尾完成后，浮条提示 **Live paused · Pointer left the shared screens**。返回已授权屏幕后可点 **Resume Live**，重新确认共享来源和接收方。要共享此前未授权的显示器，重新打开 Skydive 并选择该屏幕。指针位置未知、已授权画布失效、桌面进入保护状态或收到系统显示器变更通知时，沿用各自的停止流程。

## 11. Windows 本机连续采集与 H.264 验收

Windows 开发预览提供 **H.264 test**。用户先从 Windows 系统选择器选取来源，再点击按钮读取原始 `GraphicsCaptureItem`。开始前检查窗口排除属性，隐藏 Skydive 浮条和标注层，并等待 DWM 刷新。保留 Windows 的采集指示。选择器只建立对捕获项的授权，显示名称和尺寸不会用于推定监视器身份。 [GraphicsCaptureItem](https://learn.microsoft.com/en-us/uwp/api/windows.graphics.capture.graphicscaptureitem)

独立工作线程复用 D3D11 读回缓冲，最多保留一个在途帧。编码前再次检查来源和桌面，在同一 QPC 时钟下拒绝超过 500 ms 的帧。开发测试最多采样 4 秒，控制在 10 fps 以内，输出按比例缩至 960×540 范围内，并通过 Media Foundation 同步编码为 H.264。关闭来源、锁屏、切换桌面、显示拓扑变化或关闭 Skydive 会终止测试。界面汇报尺寸、非空编码帧数和字节数，原始帧与码流留在内存。 [Media Foundation H.264 编码器](https://learn.microsoft.com/en-us/windows/win32/medfound/h-264-video-encoder)

不需要 API Key 的 `--test-h264` 使用八帧合成画面检查编码帧数及 Annex B IDR。当前已通过 x86_64 MSVC 目标检查，以及便携的像素、尺寸和时间戳测试。实际 WGC 与 Media Foundation 的联动、覆盖层排除、真机负载和停止延迟仍待 Windows 验收。单次多屏拼接使用 §16 的独立本机路径。Windows 单源与多屏 WebRTC 发布分别见 §20 和 §22。

## 12. macOS 与 Windows 开发版热键

开发版显式设置 `QWEN_DESKTOP_SKYDIVE_HOTKEYS=1` 后，由 Qwen Desktop 启动独立热键进程。macOS 通过 Carbon 注册组合键，Windows 使用 `RegisterHotKey`。两个平台的默认组合键为 **Ctrl+Alt+Shift+F9** 和 **Ctrl+Alt+Shift+F10**。macOS 的 Alt 对应 Option。F9 唤起已有桌面窗口，Web Shell 就绪时聚焦 **Open Skydive**，用户仍须主动激活按钮并确认本次权限。F10 关闭当前 Skydive 进程的控制管道。原生预览撤销发送、隐藏浮条并通知 Desktop，然后最多等待 5 秒完成 Live 收尾。Desktop 给已收到撤销通知的旧预览最多 6 秒退出。350 ms 内未收到通知且进程仍在运行时，Desktop 终止并回收它。旧进程退出后，用户可从当前桌面入口重新授权。

Helper 只有两个快捷键事件，通过宿主继承的私有标准输出管道发送。宿主只接受注册成功后对应的事件。注册冲突在开发日志中提示，界面入口和关闭按钮保留。退出 Desktop 会释放注册，开发版随 Desktop 启动和退出。发布版的登录自启、签名部署、系统后台服务注册及改键界面仍按架构 RFC 验收。 [Windows RegisterHotKey](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-registerhotkey)

F9 只在 Web Shell 中选择可见、可用的入口，分屏时优先活动窗格。当前弹窗屏蔽了输入区，或当前页面没有可用入口时，保留 WebView 内原有焦点。快捷键只移动焦点，由用户主动开启。

## 13. 原生矢量标注与独立画布开发路径

macOS 的 **Draw sample** 菜单支持在普通覆盖层绘制或固定为独立画布。图片模型回复可选 `surface=canvas`，默认使用覆盖层。引擎只接受已确认图片对应的窗口。它先将图片左上原点坐标转换为窗口局部坐标，重新采一帧验证窗口身份、几何及像素，再一次性显示整组标注。框的两角须有序。笔迹最多 64 点，时间从零开始且不倒退，压力限制在 `[0,1]`。Metal 绘制箭头、框及变宽笔迹，AppKit 在同一穿透窗口内显示纯文本。标签按可用宽度换行，最多三行，剩余文字在最后一行截断。按实际文本高度放置，标签随窗口移动并保持在裁剪范围内。

独立画布以窗口 ID、进程 ID 和进程启动时间作为锚点。同一窗口的新结果替换其旧画布，全进程最多保留 32 个独立画布。窗口移动或缩放后按原锚点重算坐标。窗口最小化、遮挡、图元超出单块授权屏幕或原生确认窗口打开时隐藏标注；窗口关闭或身份改变时移除。**Clear** 清空本次会话的覆盖层和独立画布。切换到实时分享前清理标注。实时 `ink.begin`、`ink.points`、`ink.commit` 与模型观测的绑定仍须通过架构 RFC 的验收。

Windows 的本机 **Ink** 支持输入最多 80 个 UTF-16 编码单元的纯文本标签，空白使用示例文字。确认后在原目标窗的穿透覆盖层上渲染箭头、框、变宽笔迹和文字，复用 Direct2D、DirectWrite 和现有图元校验。文字限制在样例上方的区域，为矢量图元留出空间。文字和矢量保存在本次预览的进程内存里。单次确认只替换本机样例，**Clear** 清除会话标注。当采集关闭未能确认时，清除本机样例并禁用编辑，直到重启预览。Windows 的图片标注和模型选择的独立画布见 §17。

Windows 的 Picture 标注、独立画布和 **Review Ink** 共用 DirectWrite 标签排版。按实际字形与行高测量，保留最多三行完整文字。较长文字在最后一行使用省略号，背景和文字范围钳制在画布内，仍以原图中的标注坐标为锚点。窗口仅平移时沿用已合成画面，尺寸或标注内容变化时重新排版。 [DirectWrite 行高](https://learn.microsoft.com/zh-cn/windows/win32/api/dwrite/ns-dwrite-dwrite_line_metrics) · [DirectWrite 截断标记](https://learn.microsoft.com/zh-cn/windows/win32/api/dwrite/nf-dwrite-idwritefactory-createellipsistrimmingsign)

Windows 单窗像素验收只采集测试进程自有的带图案窗口。先通过生产 WGC 路径读取无标注的 NV12 帧。生产呈现宿主将标注 HWND 合成并置于目标窗上方后，测试改变源图案，用已变化的像素证明帧已更新，再检查标注覆盖区域与原窗口图案相符。平移窗口后使用原采集项和原浮层 HWND 重复检查。测试只读取本机内存中的编码器输入。桌面实际标注像素、排除属性、整屏、多屏拼接和房间转发的解码画面分别验收。在 Windows 桌面从原生 Rust 包目录运行 `cargo test --locked live_window_captures_clean_pixels_under_native_ink -- --ignored`。 [Windows 采集排除属性](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setwindowdisplayaffinity)

macOS 的 `--test-live-overlay` 查询 WindowServer 在标签位置会命中的窗口，确认在夹具自有的窗口层叠范围内，透明标注层让目标窗接收命中。同一位置的可交互对照窗能接收命中。Windows 的单窗渲染夹具增加了同样的命中对照，仍需在 Windows 桌面执行。物理点击、跨屏跟随和真实采集排除分别验收。 [Apple AppKit 命中查询](https://developer.apple.com/documentation/appkit/nswindow/windownumber%28at%3Abelowwindowwithwindownumber%3A%29) · [Windows WindowFromPoint](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-windowfrompoint)

macOS 的 `--test-picture-ink-tracking` 将合成 Picture 回复经原有坐标转换送入桌面标注呈现层。夹具仅使用自有 AppKit 窗口，验证同屏移动及缩放时复用同一个透明原生面板，文字保持可见。遮挡或范围撤销会隐藏标注。目标身份不符和用户清除会移除标注。该检查不启动录屏，也不读取其他应用的窗口。

macOS 的 Live 单窗标注组件也能在模型没有新输出时跟随宿主复核通过的平移。原生 AppKit 和 WebRTC 回环均验证了同一浮层跟随、授权失效后的隐藏和旧绑定隔离。这个组件仍在隔离验收路径中。常规 Live 使用独立审阅画布，目标窗浮层须另行通过真实观测绑定和实际解码像素排除验收。 [流式动作 RFC §5](skydive-streaming-actions-rfc.zh-CN.md#5-原生透明浮层与逐点-ink)

## 14. macOS 本机任务记录与中断重试

点击 **Open Skydive** 时，Web Shell 提交当前工作区选择，Desktop 从自己的本地 daemon 核对工作区 ID、路径和信任状态。无明确选择时只用唯一的主工作区。重复点击复用同一工作区的预览，打开另一工作区时关闭旧预览。数据库只使用已核对的工作区 ID 隔离记录。

**Send picture** 确认后，先将问题和任务代际写入本机 SQLite，再发起模型请求。下一次主动打开 **Ask model** 时，用户可以查看和编辑本工作区上次的问题。进程异常退出后，仍在运行的任务在下次打开数据库时标记为中断。同意用新画面发送同一问题时才重试，并提升任务修订号。旧修订号无法完成这次重试。**Forget picture tasks** 经二次确认，删除当前工作区的图片任务记录。每次分享都重新确认来源与模型目的地。

macOS 的 **Share live video** 提供可选的 **Task note (local only)**。首次打开为空，重新打开时显示当前工作区上次保存的笔记。最多 1000 个 UTF-16 码元。按下 **Share live video** 后，同一个 SQLite 事务创建本次任务并保存编辑后的笔记，留空可清除旧笔记。事务成功且本次授权仍有效后才开始共享。取消确认保留旧笔记。选择 **Forget local note…** 后可二次确认，在不启动共享的情况下单独清除本工作区笔记。笔记不做模型输入，用户仍按当前会话方式陈述任务。Windows 的对应入口见 §18。

Swift actor 在 UI 线程之外串行访问 SQLite。应用支持目录与文件仅当前系统用户可访问，文件锁防止并发预览进程写入，数据库使用 WAL、`synchronous=FULL` 和 `user_version`。图片问题和 Live 笔记通过 CryptoKit AES-GCM 加密后写入，Keychain 持有密钥。图片问题的关联数据绑定工作区和任务 ID。Live 笔记按工作区只保留一条，关联数据绑定笔记用途和工作区。画面、语音、模型回复和 API 凭据留在任务库之外。无 Key 测试验证 WAL 崩溃恢复、跨进程锁、旧修订号拒绝、工作区隔离、清理和密文检查。实际签名应用的 Keychain 首次授权仍需验收。Windows 图片任务实现见 §18。模型可见记忆、动作意图与回执按架构 RFC 单独验收。 [SQLite WAL](https://www.sqlite.org/wal.html) · [SQLite 同步级别](https://www.sqlite.org/pragma.html#pragma_synchronous) · [Apple CryptoKit AES.GCM](https://developer.apple.com/documentation/cryptokit/aes/gcm) · [Apple Keychain](https://developer.apple.com/documentation/security/keychain-items)

## 15. macOS 本机控件检查

图片预览里的 **Inspect controls** 单独引导授予系统「辅助功能」权限。用户再次主动点击后，Swift 通过公开的 AX API 查询已授权窗口的控件。按进程 ID 和窗口边界唯一匹配，一个窗口的树最多访问 64 个节点、5 层，展示最多 24 个控件轮廓。只读角色与边界、不读取控件值或所填文本。窗口身份、像素变化、安全输入或权限失效会让这次结果失效。发生 AX 超时或控件不可用时，用户可以继续使用图片预览。

每次 AX 请求前复查取消、系统辅助功能与录屏授权及安全输入状态。暂停、清除、目标或共享范围变化时撤销本次读取。已开始的同步读取受 50 ms 单次和 350 ms 总读取预算约束，撤销后丢弃返回值并停止后续查询。轮廓只显示在本机图片对话框，显示期间继续校验目标及权限，失效即关闭。几何检查覆盖负原点、缩放、图片坐标原点翻转和裁剪边界。真实系统授权与目标应用 AX 树需真机验证。Windows 的本机控件检查见 §19。实时 AX 差分和模型观测绑定按架构 RFC 单独验收。 [Apple 辅助功能授权](https://developer.apple.com/documentation/applicationservices/1459186-axisprocesstrustedwithoptions) · [Apple AX 节点读取](https://developer.apple.com/documentation/applicationservices/1462060-axuielementcopyattributevalues) · [Apple AX 超时](https://developer.apple.com/documentation/applicationservices/1459345-axuielementsetmessagingtimeout)

## 16. Windows 本机多屏预览

完成首次 Windows 系统选择器授权后，开发版浮条提供 **Screens**。从鼠标所在显示器开始，原生确认框逐屏列出系统设备名、像素尺寸与桌面坐标，说明会读取整屏并在本机显示。用户可以跳过副屏或取消整个操作。此路径独立确认最多四块显示器，并对这些句柄调用 WGC 的 `CreateForMonitor`。原始选择器授权继续用于 **Sample** 和 **H.264 test**。显示器设备名用于向用户说明范围，采集依据是当前拓扑内经确认的句柄。 [Win32 显示器枚举](https://learn.microsoft.com/en-us/windows/win32/gdi/enumeration-and-display-control) · [WGC CreateForMonitor](https://learn.microsoft.com/en-us/windows/win32/api/windows.graphics.capture.interop/nf-windows-graphics-capture-interop-igraphicscaptureiteminterop-createformonitor)

用户完成确认后，浮条、标注与设置窗口隐藏，并等待 DWM 刷新。采集线程用同一 D3D11 设备打开所选来源并保留系统采集指示。组合画布为 1600×900，鼠标起始屏占大图，副屏保持宽高比。各屏帧用同一台主机的 QPC 时间配对，组合的最大时间差为 100 ms，最老帧距合成最多 500 ms。缺帧、无可用像素、窗口或桌面状态失效时拒绝出图。三秒内找不到可用组合则停止采集。 [WGC 帧时间](https://learn.microsoft.com/en-us/uwp/api/windows.graphics.capture.direct3d11captureframe.systemrelativetime)

合成成功后先关闭各路采集，再打开内存图片预览。锁屏、显示器拓扑变化或关闭 Skydive 时撤下预览。此开发路径只用于本机查看。已通过 Windows MSVC 目标检查、合成像素与时间窗口的测试。原生确认、真实 WGC 采集、混合 DPI 和覆盖层过滤仍需 Windows 真机验收。

**Sample**、**Picture**、**Screens** 和 **H.264 test** 等入口统一检查 WGC 会话和帧池的关闭结果。成功结果只有在本次采集关闭后才可显示或交给图片任务。即使启动中途失败，已创建的资源也会尝试关闭。任何关闭失败都会在当前预览进程内停用采集入口，包括从 Live 切换到 Picture。关闭 Skydive 后才能重新采集。采样、对齐或编码错误在完成清理后仍可重试。 [Windows 资源关闭契约](https://learn.microsoft.com/en-us/uwp/api/windows.foundation.iclosable.close)

## 17. Windows 图片模型与桌面标注

开发版启用 `QWEN_DESKTOP_SKYDIVE_PICTURE=1` 后，浮条提供 **Picture**。WGC 根据当前窗口句柄绑定专用捕获项，用户确认该窗口后才开始读取画面。系统选择器返回的原捕获项继续用于 **Sample** 和 **H.264 test**。采集前隐藏浮条和所有标注，并关闭光标采集。窗口需完全位于一块显示器的工作区内，捕获帧尺寸须与窗口一致。 [WGC 窗口绑定](https://learn.microsoft.com/en-us/windows/win32/api/windows.graphics.capture.interop/nf-windows-graphics-capture-interop-igraphicscaptureiteminterop-createforwindow) · [WGC 光标设置](https://learn.microsoft.com/en-us/uwp/api/windows.graphics.capture.graphicscapturesession.iscursorcaptureenabled)

用户在本机预览中输入问题、选择模型，并在 **Send picture** 确认框中核对完整端点后才发送。Rust 将图片编码成 JPEG，经私有管道交给共用的 Qwen worker，凭据由 worker 从用户配置读取。应用标注前对原捕获项重采一帧，与送模前的缩放像素比对。窗口身份、拓扑、权限或画面变化时取消标注。普通文字回答以已审核的图片为依据，显示前按 §26 重新校验来源和授权。关闭或锁屏会结束待办请求。画面只留在当前请求的内存中。用户确认后的问句按 §18 保存在当前工作区。

通过检查的箭头、文本、矢量框和压感笔迹经 DirectComposition 绘制，使用窗口局部坐标跟随目标。普通覆盖层可替换，独立画布最多保留 32 个，同一窗口的新画布替换旧画布。最小化、遮挡或窗口超出可用区域时隐藏，捕获项关闭时移除。**Clear** 可一次清除全部标注。

首次显示保留像素复核所得的窗口绑定和 250 ms 新鲜度期限，在 DirectComposition 提交及 Win32 显示前分别复核。首次绑定变化或超时就丢弃该标注。已经显示过的标注可以跟随同一窗口。若窗口在一次绘制期间移动、缩放或被遮挡，先隐藏该次结果，在后续位置刷新中按重新核对的边界呈现。同一条标注跟随窗口时复用原有透明窗。

便携 Rust 测试已验证 JPEG、私有管道及接收的 Ink，使用打包后的 Qwen worker 和本机模拟模型完成往返。Windows MSVC 目标检查已通过。真实 WGC 窗口几何、DirectComposition 呈现、鼠标穿透和 DPI 跨屏行为仍需 Windows 真机验收。

## 18. Windows 本机图片任务记录与中断重试

从 Desktop 启动预览时，原生进程收到已校验的工作区标识。用户主动打开 **Picture** 时，可以查看和编辑当前工作区最近一次已发送的问题。再次发送须确认新窗口画面和完整模型端点。**Send picture** 确认后，工作线程先将问句密文与任务代际写入 SQLite，再调用图片模型。上次任务中断、用户确认发送同一问题时，重开原任务并提升修订号。旧修订号不能完成新任务。运行中的记录在进程异常退出后由下次打开数据库时标为中断。

Windows 运行时使用系统 `winsqlite3.dll` 和当前用户的 DPAPI，数据库位于用户的 Local AppData。图片问句的 DPAPI 校验绑定工作区与任务 ID。专有目录权限、独占文件句柄与工作线程限制写入，使用 WAL、`synchronous=FULL` 和 `user_version`。SQLite 确认终态后才显示 Ink，且复采对比结果须仍在 250 ms 的有效窗口内。**Forget picture tasks** 二次确认后清理当前工作区的图片任务历史，保留用户已编辑的当前草稿。源画面、音频、回复、标注和凭据只在各自运行路径内处理，不写入任务库。 [Windows 系统 SQLite](https://learn.microsoft.com/en-us/dotnet/standard/data/sqlite/custom-versions) · [Windows DPAPI](https://learn.microsoft.com/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata)

Windows 在来源、接收方及语音选项确认之后显示 **Share live video**，其中 **Task note (local only)** 沿用 §14 的笔记交互。笔记使用独立的 DPAPI 用途和已核验的工作区绑定。Live 工作线程持有 SQLite 独占租约，先读取笔记，最终确认后以同一事务创建任务并替换或清除笔记。**Forget local note…** 二次确认后只移除笔记。弹窗关闭且当前来源与权限仍有效后才能发起共享。笔记仅在原生线程之间传递，保留在本机。

便携 SQLite 测试覆盖 WAL 异常退出恢复、工作区隔离、旧修订拒绝、清理及笔记写入回滚。Windows 交叉构建覆盖原生存储与交互接线。DPAPI、独占句柄、目录权限与笔记对话框须在 Windows 执行验收。Windows 单源实时分享状态见 §20，模型可见记忆及动作回执按架构 RFC 另行验收。

## 19. Windows 本机控件检查

从 Desktop 选择 **Local preview**，或启动时未启用图片模型，Windows 浮条会显示 **Inspect picture**。用户确认当前目标窗后，沿用 Picture 的单窗 WGC 采集和关闭校验，直接打开本机截图。窗口只提供 **Inspect controls** 和 **Close**，截图、控件边界及预览留在本机内存。这条路径无需启动图片 worker 或打开任务库。配置了图片模型时继续显示 **Picture**，发送前仍需确认截图、模型和目的地。

在图片预览里主动点击 **Inspect controls**，才从已确认的目标窗口读取控件类型和屏幕边界。UI Automation（UIA）从采集绑定的窗口句柄取根节点，校验进程、窗口身份和边界。只沿当前窗口的控件树遍历。跳过密码、编辑控件、其他窗口或进程的子树，只为可见的按钮、复选框、标签页等白名单控件画轮廓。读取范围不含控件名称、文本、值或操作模式。 [Microsoft UIA 窗口绑定](https://learn.microsoft.com/en-us/windows/win32/api/uiautomationclient/nf-uiautomationclient-iuiautomation-elementfromhandle)

UIA 在独立 COM MTA 线程运行，同时最多一次。连接和事务超时分别设为 100 ms，界面等待 UIA 返回的预算为 450 ms，最多访问 64 个节点、5 层，绘制 24 个轮廓。采回同一窗口的新画面与预览匹配、且当前范围仍有效时，轮廓只显示在这张本地快照上。画面变化或控件超时时仍可继续普通图片预览。窗口失效时结束这次预览。查询前后检查输入桌面、对话框可见性和来源窗口的几何与采集代际。关闭或撤销来源后停止发起新查询并丢弃迟到结果。正在执行的同步调用由系统超时收束。控件数据留在内存，不随图片请求上传，也不写入任务库。 [Microsoft UIA 线程要求](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-threading) · [连接超时](https://learn.microsoft.com/en-us/windows/win32/api/uiautomationclient/nf-uiautomationclient-iuiautomation2-put_connectiontimeout) · [事务超时](https://learn.microsoft.com/en-us/windows/win32/api/uiautomationclient/nf-uiautomationclient-iuiautomation2-put_transactiontimeout)

便携测试验证了负原点、缩放和越界过滤，Windows MSVC 目标检查覆盖了调用接线。真实 UIA 提供方、权限边界、混合 DPI 和超时后的恢复需在 Windows 桌面验收。实时 UIA 差分和模型观测绑定按架构 RFC 单独验收。

## 20. Windows 单源实时 WebRTC 开发路径

启用实时开发路径后，**Live window** 可以明确分享浮条当前锚定的窗口。引擎用该窗口句柄创建专用 WGC 捕获项，保留该捕获项的关闭通知，并要求 WGC 内容尺寸匹配已确认的窗口边界。用户在现有 Live 确认框核对窗口、模型及目的地后才开始采集。分享状态持续显示预先固定的窗口名。开始采集后，窗口在原显示器工作区内平移且 DPI 和尺寸不变时，继续使用原捕获项。窗口关闭、缩放、越过该工作区、DPI 或屏幕拓扑变化、授权失效时结束分享。初始系统选择器的授权是独立前置条件，撤销它也会结束分享。重新指定窗口需要重新确认。原有 **Live** 仍使用 Windows 选择器返回的来源。普通模型建议继续显示在独立审阅画布，窗口绑定可供后续验收 Live 原生标注。 [Microsoft 单窗捕获项](https://learn.microsoft.com/windows/win32/api/windows.graphics.capture.interop/nf-windows-graphics-capture-interop-igraphicscaptureiteminterop-createforwindow)

启用 `QWEN_DESKTOP_SKYDIVE_REALTIME=1` 后，开发版浮条提供 **Live**。Windows 系统选择器返回的一个窗口或显示器成为本次唯一上行来源。原生确认框列出来源名称、像素尺寸、静音状态、模型及完整 HTTPS 端点。切换鼠标位置不会改变本次分享来源。用户同意后，Qwen worker 使用私有管道交换完整 Offer 和 Answer，API Key 留在 worker。SQLite 按当前工作区保存分享的运行状态和任务修订号。异常退出可恢复为中断，续开必须重新确认。图片、视频、模型事件和返回文本均不写入任务库。 [Windows 采集授权](https://learn.microsoft.com/en-us/windows/apps/develop/media-authoring-processing/screen-capture) · [百炼 WebRTC](https://help.aliyun.com/zh/model-studio/omni-realtime-webrtc-access)

```mermaid
sequenceDiagram
    participant UI as Windows Skydive
    participant W as Qwen worker
    participant M as 百炼
    UI->>W: 读取已配置的模型路由
    Note over UI: 用户确认来源与完整模型端点
    UI->>W: 完成 ICE 后发送 Offer
    W->>M: HTTPS 转发 Offer 并鉴权
    M-->>W: Answer SDP
    W-->>UI: 原样返回 Answer
    M-->>UI: DataChannel · session.created
    UI->>M: DataChannel · session.update
    M-->>UI: DataChannel · session.updated
    Note over UI: 启动 WGC 与 Media Foundation
    UI->>M: WebRTC · H.264 视频
    opt 已协商 Opus 且用户开启麦克风
        UI->>UI: 打开已检查的默认通讯麦克风
        UI->>M: 同一连接 · Opus 音频
    end
    Note over UI: 停止时关闭采集和连接，更新本机 SQLite
```

Windows 原生进程使用 WebRTC-rs，音频媒体段默认保留为 `inactive`。只有 ICE 连通、匹配的 DataChannel 收到同一会话的 `session.updated`、媒体方向符合预期后，才启动 WGC 并挂接真实视频来源。Media Foundation 先用同尺寸合成帧测出实际 SPS 的 profile 和 level。真实视频须从带 SPS/PPS 的新鲜 IDR 开始。D3D11 只保留一帧待读回样本，编码上限为 960×540 和 10 fps。透明像素遮黑，发送端拒绝超龄帧，RTP 时钟按实际 QPC 时间差推进。协商仅接受兼容的 H.264 packetization mode 1。对端请求关键帧时，最多每 500 ms 向 Media Foundation 申请一次 IDR。 [Media Foundation H.264](https://learn.microsoft.com/en-us/windows/win32/medfound/h-264-video-encoder) · [H.264 RTP 封装](https://www.rfc-editor.org/rfc/rfc6184)

发布前隐藏其他预览窗和标注层，留下通过捕获排除检查、始终可见的 **Stop Live**。关闭浮条、锁屏、来源关闭、显示拓扑变化或连接失效会停止本次推流。首帧等待上限为 3 秒，分享中连续 5 秒没有新鲜帧也会结束。数据通道默认显示已完成的模型文本，可选标注建议见 §23。实时多屏外发见 §22。模型操作仍待接入。文字提问使用独立的 **Picture** 路径，见 §26。百炼 WebRTC 只支持 VAD，静音视频是否能触发有效响应须用真实端点验证。

免 Key 的两个 Rust peer 回环使用合成图像，验证 H.264 RTP、时间戳间隔、SRTCP 关键帧请求、错误包模式和错配确认拒绝、确认前零视频，以及已排队的会话撤销优先于继续发送。Windows `--test-live` 另外以原生 Media Foundation 生成合成访问单元，不启动 WGC。真实编码器到 RTP 的原生验收、WGC 范围和排除、真实端点解释画面的能力仍待验证。

## 21. Windows 实时麦克风上行

开发版同时设置 `QWEN_DESKTOP_SKYDIVE_REALTIME_VOICE=1`，并由用户在设置中选 **Check Microphone** 通过系统麦克风权限检查后，才在 Offer 中预留没有采集源的 `sendonly` Opus 音轨。确认框说明默认通讯输入可能是虚拟设备、默认关闭，并展示本次目的地。完成会话确认、收到兼容的 Opus Answer 并成功发送首帧视频后，浮条才允许用户通过 **Mic on** 开始录音。Answer 拒绝音轨时保持无声视频。开发路径请求文本输出。百炼官方示例先发音频，本预览先尝试发送视频，这个顺序的兼容性须实测。 [百炼官方通话示例](https://help.aliyun.com/zh/model-studio/best-practice-webrtc-omni-realtime)

原生进程通过 WASAPI 采集系统默认通讯麦克风，要求设备与权限检查后记下的端点一致。单声道 PCM 以 48 kHz 采集，使用内嵌 libopus 每 20 ms 编码一次，再通过同一 WebRTC 连接发送。发送端使用 QPC 计算独立的 48 kHz RTP 时钟，丢弃超出 100 ms 的音频及已静音的旧录音批次。再次打开麦克风时建立新的本机录音授权，同一会话沿用 RTP 音轨。 [Windows 默认通讯端点](https://learn.microsoft.com/en-us/windows/win32/api/mmdeviceapi/nf-mmdeviceapi-immdeviceenumerator-getdefaultaudioendpoint) · [WASAPI 采样时间戳](https://learn.microsoft.com/en-us/windows/win32/api/audioclient/nf-audioclient-iaudiocaptureclient-getbuffer) · [Opus RTP](https://www.rfc-editor.org/rfc/rfc7587.html)

**Mic off**、**Stop Live**、断线和原共享范围失效都会撤销发送许可。录音前和录音中检查 Windows 的麦克风访问状态。检查报错或未返回允许、检测到默认设备变更，或 WASAPI 采集失效，都会结束录音。再次启动仍须满足相同的权限和端点条件。会话结束时先撤销发送许可并关闭连接，待采集线程退出后再完成 SQLite 中的任务状态。音频仅在内存中短暂排队。界面区分开启中、开启、关闭中和不可用。 [Windows 访问状态 API](https://learn.microsoft.com/en-us/uwp/api/windows.security.authorization.appcapabilityaccess.appcapability.checkaccess)

免 Key 的 Rust 回环使用合成 PCM，验证确认或点击前没有音频 RTP、接收端解码 Opus、静音及重新授权、DataChannel 关闭后拒绝继续发送，以及 Answer 拒绝音轨时视频仍可上行。Windows `--test-voice` 使用原生合成 H.264 和合成 PCM。Windows 真机仍需验收系统录音指示和停止延迟、设备切换、隐私设置撤销及百炼 VAD、字幕和响应时间。

## 22. Windows 整屏与多屏实时开发路径

同时启用 `QWEN_DESKTOP_SKYDIVE_REALTIME=1` 和 `QWEN_DESKTOP_SKYDIVE_REALTIME_DISPLAYS=1` 后，浮条提供 **Live screens**。逐屏确认最多四块显示器的完整可见内容，再确认列有全部已选屏幕和完整模型端点的原生对话框。取消任一必需确认时不采集、不发 Offer。本机 **Screens** 预览的许可独立。**Live** 仍使用 Windows 选择器返回的单一来源。

复用已有 Live 的私有管道、SDP、ICE、会话确认、H.264 RTP、可选 Opus 和 SQLite 任务状态。模型确认后，在同一个原生 MTA 工作线程用一个 D3D11 设备启动逐屏 WGC，关闭光标采集，保留系统采集标志。隐藏设置和标注窗口，保留经排除属性校验的停止控件。合成画布固定为 1600×900，Windows 开发版编码出口为 960×540、最多 10 fps。每屏最多一个待读回帧。源帧最大偏差为 100 ms，画布以最老帧的 QPC 时间计龄，最多 500 ms。 [WGC 显示器绑定](https://learn.microsoft.com/en-us/windows/win32/api/windows.graphics.capture.interop/nf-windows-graphics-capture-interop-igraphicscaptureiteminterop-createformonitor) · [窗口采集排除属性](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setwindowdisplayaffinity)

光标在另一块已授权屏幕稳定 150 ms 后，把该屏切到大图。清除旧布局的像素与待处理帧。下一张合成画面要求所有来源都有切换后的新帧，切换后从新 IDR 继续使用同一视频轨。未授权屏幕、锁屏、选中来源关闭、显示拓扑改变或连接失效会结束本次会话。首帧最多等 3 秒，分享中连续 5 秒未能发送新画面会结束。Windows 端通过关键帧请求恢复画面。预览关闭缓存包重传，避免重新发送已过期或已撤权的帧。静止画面始终保留实际采集时间。真实静止屏幕的帧频、显示拓扑与覆盖层排除须在 Windows 验收。 [WGC 帧时钟](https://learn.microsoft.com/en-us/windows/apps/develop/media-authoring-processing/screen-capture)

**Live screens** 在确认光标进入当前拓扑内未共享的显示器时撤销本次共享。直连与房间共用屏幕范围检查，光标返回已共享的屏幕也无法恢复旧连接。媒体关闭且任务状态收尾后，浮条提示 **Live paused • Pointer left the shared screens**。点击 **Resume Live** 重新选择屏幕并确认接收方。无法识别光标所在屏幕时按来源失效处理。锁屏、拓扑变化和清理失败继续使用已有的停止流程。

```mermaid
flowchart LR
    Select["逐屏授权"] --> Confirm["确认完整范围和模型端点"]
    Confirm --> Ready["Offer / Answer · 模型会话确认"]
    Ready --> Capture["WGC · 多路同一 QPC 时钟"]
    Capture --> Compose["配对新鲜帧 · D3D11 画布"]
    Compose --> Send["Media Foundation H.264 · 同一个 WebRTC 视频轨"]
    Send --> Switch{"主屏变更？"}
    Switch -->|"是"| Fresh["清空旧布局 · 等待切换后的帧和新 IDR"]
    Fresh --> Capture
    Switch -->|"否"| Capture
    Capture -->|"失去授权或来源"| Stop["停止采集与音视频发送"]
```

免 Key 验收分两层。Rust 测试检查组内偏差、最老帧、主画面切换、旧编码帧和旧 RTP 发送许可。Windows `--test-live-displays` 用合成双色画面走同一尺寸的 Media Foundation 编码，在换主屏时请求新 IDR，并以双端 WebRTC 回环检查 H.264 RTP。该命令不启动 WGC 或 WASAPI。原生编码器关键帧行为、Windows 真实显示器和模型解释仍需分别验收。

## 23. macOS 与 Windows 实时标注建议开发路径

开发版设置 `QWEN_DESKTOP_SKYDIVE_REALTIME_INK=1` 后，**Live** 的确认框说明本次会话可展示模型提出的箭头和文字。引擎只配置 `propose_action`，收到同一模型通道对工具名和参数定义的回显后才启动采集。首帧进入媒体发送后开始接收建议。百炼的通用事件文档给出了函数配置和完整参数事件；实际 WebRTC 端点回显和 VAD 行为需用真实连接验收。 [客户端事件](https://help.aliyun.com/zh/model-studio/client-events) · [服务端事件](https://help.aliyun.com/zh/model-studio/server-events)

按同一响应、输出项、调用 ID 和输出索引配对参数完成事件与成功终态。每轮最多接受一条建议，坐标使用画面左上原点的归一化数值，标签使用有限长度的纯文本。重复响应、过期响应、未知参数、重复键、越界坐标和取消均丢弃。新一轮发声、切换主屏和撤销会话会清除旧建议。建议留在内存中。

用户从悬浮条打开 **Review Ink**，在独立的空白画布查看模型建议。画布显示「未验证观测」提示，由 macOS 的 Metal 或 Windows 的 DirectComposition 渲染器绘制箭头。Windows 在显示画布前校验采集排除属性。本预览未取得实际模型消费帧的可信关联，停留在建议阶段。用户需要标注真实窗口时，可结束 Live，再通过已配置图片模型的 **Picture** 确认该窗口、图片和接收方。可单独启用的结果回填与续答实验见 §24。 [Windows 采集排除校验](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getwindowdisplayaffinity)

Windows 的 Live 浮条及当前打开的审阅画布都纳入会话的媒体发送许可。画布在显示前登记，隐藏后解除登记。直连和房间在现有发送检查中读取窗口的采集排除属性，静止画布同样复核。任一已登记窗口丢失排除属性时停止接纳新媒体并结束本次共享。属性恢复后须重新确认共享。窗口属性检查和实际解码像素验收分别记录。 [Microsoft 窗口采集排除](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setwindowdisplayaffinity)

开发版同时开启 `QWEN_DESKTOP_SKYDIVE_REALTIME_INK_LINES=1` 与现有 Ink 开关后可使用 `skydive-lines/1`。服务端房间另需在网关和 Worker 启用 `SKYDIVE_ALLOW_LINE_INK=1`，设备在用户确认共享后随租约显式申请。Worker 将匹配的模型事件按序传给当前设备。每条响应固定绑定到开始时已进入模型发送管道的布局，设备和原生端拒绝已经识别为旧布局的增量。Windows 房间在等待帧回执期间仍推进主屏切换计时，并在接纳 Ink 前清除旧布局预览，见流式动作 RFC §5 的回归与真机验收。macOS 和 Windows 在收到匹配的文本模式确认、已有授权画面且用户主动打开 **Review Ink** 后，可在原审阅画布逐段显示箭头、框、标签和压感笔迹。取消、过期、范围丢失或非法事件会移除预览。匹配 `response.text.done` 与成功的 `response.done` 后保留完成的预览，随后按原响应期限清理。本模式只使用独立审阅画布。键鼠执行、目标窗口标注和函数回填走其他验收阶段。房间布局标识只用于预览隔离。 [流式动作 RFC](skydive-streaming-actions-rfc.zh-CN.md)

macOS 和 Windows 的直连逐行 Ink 与函数建议共用 §10 的布局检查。只有开始事件在当前布局的首帧提交后到达的回复，才能更新审阅画布。之后的笔点、函数参数和终态须与该回复和布局匹配。切屏前排队的回复和补发的旧开始事件不会在新布局恢复绘制。用户发声、取消和预览回填仍按各自的状态流程处理。

房间第二跳的媒体进程收到新布局帧时清除旧响应的标注资格。直到媒体轨道取走该布局的首个新鲜帧，进程才会为新回复接收逐行标注。等待期间开始的回复不会在帧取走后补画。取帧只表示本机媒体轨道向发送端交付画面，远端解码和模型观测分别验收。

逐行模式下，开始共享后即可主动打开 **Review Ink**。同一会话复用一个审阅画布。取消回复、布局更新或快照过期会清空笔迹并显示等待状态，下一轮经过校验的增量画在同一个窗口。暂停、停止、授权范围失效或用户关闭画布时收起窗口。完整函数建议仍按单条建议审阅。

浏览器模型探针提供 **Probe line commands**，并支持免 Key 回环。它协商与原生 Live 同一种纯文本 Ink 语法，仅用合成数字卡片和用户另行开启的麦克风。探针检查 `response.text.delta` 能否先拼出完整的 `LABEL` 行，再核对 `response.text.done` 与同一回复的成功终态。日志记录卡片更换、首条完整命令及终态相对时间，标记输出读到的是当前卡片还是上一张。卡片数字只通过视频发送给模型。该结果供真实端点验收，观察到完整文本行不能授权键鼠动作，也不能签发可信帧引用。 [模型协议探针](../../../packages/desktop/README.md#skydive-model-protocol-probe)

模型探针的 **Change card after response header** 仅在逐行模式使用。探针收到同一响应中单独到达的完整协议头后，才生成并绘制一个不同的合成编号。它记录首条完整 LABEL 与这张卡片的关系，只有文本结束和成功终态均核对通过，才把它计入当轮结果。读到新编号说明该样本在回复已开始后识别了新画面。旧编号、无独立协议头或未确认的终态均可单独记录。该实验使用合成视频，不签发桌面动作所需的帧引用。

## 24. 实时标注建议的回填与续答

macOS 和 Windows 开发版可通过 `QWEN_DESKTOP_SKYDIVE_REALTIME_INK_FEEDBACK=1` 单独启用回填实验。Live 确认框说明本次可能发送预览回执和续答请求。选定的模型 DataChannel 须有序且可靠。引擎在本地暂存校验通过的建议后，为匹配的调用发送一次 `conversation.item.create`。对话项使用客户端生成的 ID，并带原调用 ID 和固定结果 `{"status":"preview_only","desktop_rendered":false}`。回填内容不含坐标、标签、媒体或本机路径。

仅当同一通道收到 `conversation.item.created`，且对话项 ID、`function_call_output` 类型和调用 ID 都匹配时，引擎才发送一次 `response.create`。若回显状态或结果正文，也须与回填一致。发送前处理已入队的控制事件并再次校验授权。回填与续答均禁止重试。续答前回显缺失或不符、用户发声或布局切换时结束本次回填流程。请求已经发送后，检测到冲突或超时时关闭连接。后续成功的纯文本响应可以作为一般建议展示。续答期间的工具提议不能进入 Ink 跟踪器或发起下一次续答。

百炼实时客户端参考说明了工具结果和续答请求。公开事件尚未保证这条 WebRTC 路径会回显所需字段，也未说明如何将下一次响应与客户端续答请求可靠关联。回显和 VAD 竞争行为留待真实端点验收。免 Key 的本地 WebRTC 回环验证顺序、重复事件和停止行为。此流程不授予真实窗口坐标权限。 [百炼客户端事件](https://help.aliyun.com/zh/model-studio/client-events) · [百炼服务端事件](https://help.aliyun.com/zh/model-studio/server-events)

## 25. 手动暂停与重新确认

macOS 和 Windows 的浮条在 Live 开始共享后提供 **Pause Live**。点击后立即撤销本次发送许可，关闭模型连接和麦克风，并清除标注建议及待发回执。浮条仍在本机按 §3 跟随窗口。收尾期间显示 **Pausing Live**，采集和任务收尾完成后才显示 **Live paused** 并开放 **Resume Live**。旧任务按中断结束。

点击 **Resume Live** 会重新进入来源与目标模型确认。Windows 保留单源或多屏入口类型，多屏逐屏重新选择。新的源、目标及本次权限以确认框为准。取消确认返回暂停状态。新的分享使用新的连接、任务记录和默认关闭的麦克风，旧的媒体、待处理请求和模型建议已经清除。Desktop 重显浮条、解锁和鼠标移动均只更新本地界面。关闭浮条或通过停止热键终止暂停状态。

手动暂停和终止共用原生发送撤销路径。macOS 先关闭 Peer 闸门，再等待 ScreenCaptureKit 停止及任务状态落库。Windows 等待工作线程释放采集对象并结束录音线程，同时检查 WebRTC 关闭结果和 SQLite 写入结果。收尾未确认时保留关停状态，检测到失败时提示关闭 Skydive。免 Key 回环检查旧 Peer 的发送许可和新会话的模型确认闸门，系统录屏和麦克风指示以及浮条交互另行进行真机验收。

Windows 在直连和房间退出时显式确认 WGC 会话停止。多屏只启动了一部分就出错时，也会关闭已经启动的会话并检查结果。无论由 Pause、Stop、范围失效还是锁屏触发，采集会话关闭、连接或播放关闭、任务落库中任一收尾失败，都必须关闭当前 Skydive 后才能再次采集。普通会话错误在收尾成功后仍可按原方式重试。来源失效或锁屏隐藏浮条后，结束回调不会重新显示浮条。用户确认共享后清除进入 Live 前的 Picture 和演示标注。用户取消共享确认时，原标注仍可在目标有效时恢复。

用户确认切换工作区后，Desktop 关闭旧预览的控制管道，异步等它退出，再重新校验 Web Shell 页面、运行时、请求代际及本机工作区。取消新工作区的模式选择时保留原会话。页面离开时撤销旧页面凭证并关闭预览控制管道。macOS 在 Live 仍运行或收尾期间关窗时，同时等待媒体采集停止和 Live 任务落库。任何超时强制退出都依赖下一次打开时的 SQLite 中断恢复。

Desktop 持续读取原生预览进程的诊断管道直到关闭，仅以完整、独立的控制行更新退出状态。解析器丢弃诊断正文和超长行，每段最多保留 32 字节。收到 `skydive-revoked` 后延长等待时间，给已撤销媒体许可的助手留出完成采集和任务收尾的时间。

## 26. 不使用麦克风时的图片问答

麦克风拒绝、关闭或不可用时，可通过 **Picture** 提问。Live 正在共享时，先点 **Pause Live**。用户预览当次窗口截图，选定目标模型和端点，输入问题并确认发送。图片问答需要单独配置图片模型。即使 Live 连接不可用，也可主动选择这条路径。百炼 WebRTC 接入仅支持 VAD，通用客户端事件参考只为工具结果和 MCP 审批定义了 `conversation.item.create` 的参数。直接在 Live 中发送普通文字问题所需的模型协议仍待确认。 [百炼 WebRTC 接入](https://help.aliyun.com/zh/model-studio/omni-realtime-webrtc-access) · [百炼客户端事件](https://help.aliyun.com/zh/model-studio/client-events)

普通问题由现有图片 worker 接收一次确认的截图和问题，可返回有长度限制的纯文字。要求指出控件或位置时，用户可在发送前勾选 **Allow desktop annotations**，允许本次请求返回 Ink。该权限默认关闭，worker 和原生预览都会拒绝未授权的 Ink。文字结果显示在独立的本机窗口里，并注明依据的是用户刚才确认的截图。显示前复核来源与授权，窗口失效、锁屏或开始新采集时移除结果。文字无需转换成窗口坐标，标注继续要求新截图校验。结果只留在内存中，SQLite 沿用已有的加密问题与任务状态记录。

答案送达时保留当前应用的键盘焦点。用户可主动选择答案文字。重复点击 **Open Skydive** 只恢复浮条，仍在授权范围内的答案窗口保留原有层级和焦点。Windows 在采集、审阅与请求期间继续隐藏浮条，答案进入只读显示状态后恢复浮条跟随。下一次采集开始前关闭旧答案。 [Apple 窗口显示](<https://developer.apple.com/documentation/appkit/nswindow/orderfrontregardless()>) · [Windows 窗口显示](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-showwindow)

同时配置 Live 和 Picture 时，正在共享的浮条提供 **Type…**。它锁定点击时浮条所附着的窗口，并执行 **Pause Live** 的完整撤销与收尾。只有媒体已停止、任务状态已落库、原窗口和当前授权仍然有效，才进入该窗口的 Picture 流程。窗口变化、锁屏、撤权、退出或清理失败时取消这次切换。Windows 在暂停前固定 WGC 窗口对象，启动采集前仍会独立确认该窗口。随后两端沿用截图预览、问题输入、目的地确认和 **Send picture**。取消其中任何一步都保持 Live 暂停，下一次共享仍须重新确认。只有 Live 模型时继续使用已有语音或只读共享，Picture 未配置时不提供 **Type…**。

## 27. 首次启动前检查模型配置

用户点击 **Open Skydive** 后，Qwen Desktop 先验证当前 Web Shell 页面和工作区。没有现有预览时，Desktop 用独立 worker 读取用户的直连 Live 和 Picture 配置，并单独检查房间登记和发布器。检查只读取本机配置和文件。worker 的输入为空，此时不交换 SDP、不连接网关、不上传截图或申请系统权限。页面只收到模式是否可选，不接收密钥或端点。已有同一工作区的预览时，重复点击直接重显。

Web Shell 提供已配置的 **Live**、**Live via room** 或 **Picture**，也可显式选择 **Local preview**。缺少可用配置时提示用户在 Qwen Code 配置模型。**Local preview** 单独确认并保持全程本机运行。选择 **Picture** 时不启用实时会话。只有选择启用语音的实时路线才引导麦克风授权。选择实时路线后，已配置的图片模式仍可在停止共享后另行确认使用。取消选择不启动原生进程，也会保留其他工作区正在运行的预览。已进入退出流程的原生进程先完成收尾，再进入新的模式选择。配置通过仅意味着本机找到了可选路线，启动媒体前仍需核对实际来源、目的地、系统权限和连接结果。

## 28. 取消当前 Live 回复

已经共享画面，且在已确认的可靠有序模型 DataChannel 上观测到唯一进行中的回复时，可使用 **Cancel response**。选择时固定本机看到的回复 ID。发送前如果该回复已结束、已换成下一轮或接收队列还在处理，就不发取消请求。已有续答进入请求或执行阶段时，保留 **Pause Live** 作为退出途径。

实际发出取消时，先静音麦克风、清除标注建议，停止处理本轮文本和工具结果，再发送一次 `response.cancel`。百炼的公开请求格式不携带目标回复 ID。等待期间保留已授权的视频。只有收到同一 ID 的明确取消终态（`response.done` 的 `cancelled` 或 `canceled`）才继续使用连接。冲突、错误、渠道失效或两秒内无明确终态均结束 Live。继续后麦克风仍关闭，由用户主动开启。已取消回复的迟到输出不进入界面或工具回填。匹配终态表明旧回复已停止。公开协议尚未证明该终态由本次取消请求触发。真实端点的终态和时序由百炼验收确认。 [百炼客户端事件](https://help.aliyun.com/zh/model-studio/client-events) · [百炼服务端事件](https://help.aliyun.com/zh/model-studio/server-events)

服务端房间的 **Cancel response** 由模型传输进程跟踪响应。Worker 通过可靠的房间消息把当前可取消的响应标识送到设备。点击后原生端立即关闭麦克风写入，先完成音轨撤销，再发送包含租约和响应标识的取消请求。Worker 核对发送者和当前租约，模型传输进程再次核对目标并发送一次公开协议的 `response.cancel`。设备抑制等待期间的文本。只有同一响应的明确取消终态可以恢复接收后续回复。超时、目标过期、并发回复或通道失败会关闭整个房间。模型确认前，屏幕轨仍可继续发送。百炼端点的实际竞争行为须用真实模型验证。

## 29. macOS 播放模型实时语音

开启开发选项 `QWEN_DESKTOP_SKYDIVE_REALTIME_PLAYBACK=1` 后，macOS 原生 Live 确认页提供 **Play model voice on this Mac**，默认不勾选。勾选后当前连接请求 `text` 和 `audio` 输出，音频方向按麦克风能力和播放许可分别协商。只有模型确认输出配置、Answer 接受音频接收、来源和授权仍有效且首帧已提交给 WebRTC 时，才开启设备输出。播放路径禁用耦合输入和输出的 Apple Voice Processing I/O，麦克风保持关闭，用户仍须通过 **Mic** 独立开启。未勾选时继续使用文字输出。音频样本留在 WebRTC 播放路径，不写入任务记录。 [百炼 WebRTC 接入](https://help.aliyun.com/zh/model-studio/omni-realtime-webrtc-access)

**Mute voice** 和已接受的 **Cancel response** 都会关闭本次连接的本机播放。后续完整的文字或语音转录仍可在浮条显示。模型 RTP 音频目前没有逐回复播放归属，重新播放需要新连接和重新勾选。静音后该连接仍可能接收模型音频。下一次连接可选择仅文字输出。**Pause Live**、**Stop Live**、锁屏与失去授权都会关闭音频设备路径。`response.audio.done` 表示模型生成结束。本地音频播放结束、实际录放音和回声表现、百炼兼容性须单独验收。Windows 的直连播放见 §30，服务端房间播放见 [§36](#36-服务端房间播放模型语音)。 [百炼服务端事件](https://help.aliyun.com/zh/model-studio/server-events)

## 30. Windows 播放模型实时语音

开发版启用 `QWEN_DESKTOP_SKYDIVE_REALTIME_PLAYBACK=1` 后，确认共享范围和模型地址，再选择本次是否在 Windows 默认通信输出设备播放模型语音。默认选 **No**，**Cancel** 取消整个连接。录音继续由 **Mic** 独立启用。明确同意播放后，Rust WebRTC 按录音能力协商 `recvonly` 或 `sendrecv`，要求 Answer 接受 Opus 下行，并核对模型确认的 `text` 与 `audio` 输出。通过检查且首个视频帧提交后才允许下行音频进入本机播放器。模型完成的文字或语音转录可在浮条显示。 [百炼 WebRTC 接入](https://help.aliyun.com/zh/model-studio/omni-realtime-webrtc-access)

本机专用线程解码 Opus，用 WASAPI 共享模式向本次打开的输出设备写入。只保留少量近期音频包，丢弃重复、乱序和积压包。输出错误时结束本次播放，不自动切换设备。**Mute voice** 或提交 **Cancel response** 请求时立即撤销本次播放。线程停止输出并清空 WASAPI 队列。连接仍可接收模型输出。重开播放需要确认新的连接。**Pause Live**、**Stop Live**、失去授权与断线沿同一关闭路径。音频不落盘。输出设备实际出声、回声和静音尾部延迟须实测。 [Microsoft WASAPI 播放](https://learn.microsoft.com/en-us/windows/win32/coreaudio/rendering-a-stream) · [WASAPI Reset](https://learn.microsoft.com/en-us/windows/win32/api/audioclient/nf-audioclient-iaudioclient-reset)

## 31. 服务端房间与首帧开发验收

独立启动会话网关、LiveKit 和房间 Worker，通过免模型密钥的测试发布端验证服务端部署的第一段。网关为已登记设备保留一个短期租约，将设备和 Worker 的票据分别交给对应进程。设备票据初始关闭发布。Worker 关闭自动订阅，确认来自同一房间、已登记设备的定向请求后回报就绪。设备显式启动任务时，网关才允许发布屏幕轨。第一段首帧验收只取合成画面的尺寸与像素判据。取消和租约到期回收房间。详细边界见架构 RFC 的服务端验证。[架构 RFC §3](skydive-desktop-rfc.zh-CN.md#p3-服务端首段验证)

## 32. Worker 到模型的第二条连接

部署方可为房间配置单一百炼实时模型。网关在票据中披露实际目的地。设备启动任务时须回传同一目的地，Worker 另行核对本机配置。设备与 LiveKit 确认就绪、启动租约并交付有效屏幕画面后，Worker 才请求模型 SDP。Worker 使用私有管道连接 aiortc/PyAV 传输子进程。用于 SDP 请求认证的百炼 API Key 只保留在 Worker。该子进程协商 H.264 视频上行。省略语音许可时关闭音频。传输子进程在收到匹配的 `session.updated` 后挂轨。帧按独立连接重新编码，在内存中限频、丢弃积压。租约或一段连接失效时撤销另一路。测试端只接收文字预览，无动作执行。 [百炼 WebRTC 接入](https://help.aliyun.com/zh/model-studio/omni-realtime-webrtc-access)

Worker 把已配对画面的布局代际随像素送入传输子进程。每个布局的首个有效帧交给 RTP 发送器时，通过锁定版本 aiortc 的关键帧请求机制触发 H.264 IDR，并携带 SPS/PPS。同一布局继续按常规帧间编码。积压时只保留最新画面，已替换或超龄的候选不触发关键帧。接收端仍可通过 WebRTC 请求恢复关键帧。真实端点的解码和推理延迟分别验收。

## 33. macOS 与 Windows 连接服务端房间

macOS 和 Windows x64 的开发版与可安装验收版在显式登记服务端房间后，**Open Skydive** 增加 **Live via room**。配置了直连模型时，**Live** 同时可选，仍使用直连。房间配置或设备发布器缺失或无效时隐藏房间选项，直连配置独立检查。Desktop 在开始会话时复核所选路线。只有选择房间才把登记项传给原生助手。配置失效时停止本次启动，不切换接收方。已打开的预览需先关闭才能切换路线。

开始房间共享时，原生确认框展示共享范围、网关、LiveKit 地址和模型目的地。取消确认时不建立房间。确认后，原生进程为当前工作区写入本机任务记录，再启动独立的设备发布进程。该进程使用专属设备令牌申请短租约，先加入禁发房间，核对 Worker 的就绪应答并获得网关授权，才通知原生引擎启动录屏。配置不符或连接失败时结束本次共享。

窗口采集和已批准的多屏拼接沿用原生路径。macOS 交付 NV12 或 BGRA，Windows 复用 Windows Graphics Capture 和多屏拼接，交付最高 960×540 的 NV12。两端最多每秒提交八帧，同一时间只等待一个帧的消费回执。发布进程负责 H.264 编码和 LiveKit 屏幕轨。收到当前房间 Worker 的首帧解码回执后，浮条显示共享状态。后续文本作为预览显示。麦克风上行按 §35 独立授权。停止、锁屏、共享授权失效或断线时关闭本地采集和发布进程，同时请求网关回收租约。网关不可达时，租约按原有期限失效。再次启动需重新确认。[架构 RFC §3](skydive-desktop-rfc.zh-CN.md#p3-桌面设备发布)

设备发布进程收到主动停止信号，或在完整报文边界收到私有管道 EOF 后，停止发送、中止在途续租、请求回收租约并关闭连接。清理完成后返回退出码 0。截断报文和异常断线返回非零退出码，清理流程仍会请求撤销租约。免 Key 验收分别核对退出码和房间回收结果。

## 34. 服务端房间逐帧回执

免 Key 的发布器验收为两次布局发送明暗相反的合成画面。Worker 按配对后的布局编号检查实际解码像素，并将回执交回同一设备会话。测试同时检查两次回执和两次画面，随后确认退出撤销房间许可。安装包附带的发布器也可用同一夹具验收。

独立部署回环通过生产入口启动网关和 Worker，使用 macOS 验收包里的发布器。两次布局均收到回执。网关重启只清理带 Skydive 所有权标记的遗留房间。Worker 中途停止时，当前租约撤销，发布器报告异常退出。包内管道夹具还验证了续租挂起时关闭管道仍可正常退出。

macOS 和 Windows 在私有管道里随画面发送本机单调时钟时间和多屏布局代际。切换主屏会更新布局代际。设备发布进程在第一跳 H.264 画面底部附加 32 像素高的标记区，并通过房间定向数据消息携带同一标记、帧号、尺寸、布局代际和时间。窗口画面高度为标记区保留空间。Worker 使用当前租约和参与者身份检查数据消息，按标记匹配解码画面与元数据，裁去标记区和补边后才向模型发送。图像或元数据任一侧缺失、超时，或布局过期时，丢弃该次观测。浮条的首帧回执对应 Worker 已配对的画面。该回执只证明 Worker 已配对画面。模型实际消费画面须通过独立验收。[架构 RFC §7](skydive-desktop-rfc.zh-CN.md#7-webrtc-实时模型与-h264)

设备发布进程验证当前布局的首个回执与已发帧记录一致，再通知原生浮条。切屏时，macOS 和 Windows 保留等待状态，过时或重复的布局回执不能结束等待，逐行标注也须等新布局的配对回执。麦克风和模型播放仍服从本次会话的独立授权。

原生端检测到切屏时，立即推进私有管道写入所接受的最小布局代际。已排队但仍未获写入许可的旧帧和超龄帧在出队时丢弃，并释放在途槽以接纳新帧。已获准写入的帧按原边界写完，以保持私有管道分帧完整。设备和 Worker 继续按布局核对回执和预览。此切换沿用已确认的共享范围和独立的媒体授权。

房间的普通文字预览在 `response.created` 到达时记录第二跳已接纳的当前布局。只有同一回复的成功 `response.done` 能提交文字。切屏期间开始的回复、迟到的旧布局回复和缺少开始事件的终态不进入浮条。Worker、设备发布器和原生端各自核对布局，防止文字在跨进程排队时越过切屏边界。布局编号用于隔离预览，模型实际观测仍由独立验收判定。 [百炼服务端事件](https://help.aliyun.com/zh/model-studio/server-events)

## 35. 服务端麦克风上行开发验证

服务端语音默认关闭。开发环境同时为网关和 Worker 开启语音能力后，设备仍须在本次共享授权中明确申请麦克风。网关将所选范围限制在屏幕和麦克风。Worker 收到已配对的首帧后，可为模型连接预留 Opus 上行。模型 Answer 必须接收该音轨，且返回匹配的 `session.updated`，设备才收到麦克风就绪事件。启用 `QWEN_DESKTOP_SKYDIVE_REALTIME_VOICE=1` 并授予系统麦克风权限后，macOS 确认页显示默认不勾选的 **Allow microphone for this session**。Windows 提供默认选中 **No** 的独立确认框。共享确认页显示房间和模型目的地。授权允许本次会话使用确认时的输入设备。**Mic** 默认关闭，Worker 报告麦克风就绪后才可以开启。

设备发布进程接受独立的开启、关闭与 PCM 指令。开启时发布新的麦克风轨并发送轨道 SID。Worker 核对租约、设备身份及 SID 后才订阅，并回执允许输入。收到本次开启的回执后，macOS 的 AVFoundation 或 Windows 的 WASAPI 才开始录音，输入设备需与授权时的设备一致。原生引擎通过同一私有管道发送新鲜的 20 ms 单声道 PCM，麦克风控制消息优先。两段 WebRTC 都通过 Opus RTP 传输。**Mic Off** 撤销本地录音及 PCM 写入许可，清空排队音频，通知已关闭的 SID 并撤销发布。麦克风开启或发布进程的关闭回执在三秒内未确认则关闭房间。已撤销的轨道和录音代际不能继续发送。再次开启时建立新轨道与新录音代际，当前屏幕共享继续运行。macOS 合成音频管道测试覆盖两次开启与旧代际丢弃。Windows 测试覆盖 PCM 分帧。双平台真机录音与权限指示、端到端静音尾延迟和百炼实际 VAD 需独立验收。[百炼 WebRTC 接入](https://help.aliyun.com/zh/model-studio/omni-realtime-webrtc-access) · [架构 RFC §3](skydive-desktop-rfc.zh-CN.md#p5-服务端语音上行开发验证)

macOS arm64 的安装态上行用例已通过。Swift 房间 Peer 通过包内发布器发送两种合成测试音，模拟模型在对应代际分别解码。**Mic Off** 移除旧音轨，重新开启后使用新 SID。使用新时间戳提交到旧代际的第三种测试音被拒绝，临时移除 Swift 代际检查后，模拟模型解码到了这段音频，测试按预期失败。模拟撤销麦克风许可后，原生房间 Peer 保持关闭麦克风，视频仍切换到新布局并收到文字回复，最终房间回收。实际 AVFoundation 录音和系统权限单独验收。 [安装态语音验收](../../../packages/skydive-service/README.md#verify-installed-macos-room-audio-with-synthetic-media)

## 36. 服务端房间播放模型语音

服务端播放独立于麦克风，默认为关闭。网关和 Worker 同时配备 `SKYDIVE_ALLOW_PLAYBACK=1` 后，设备仍须在新租约明确申请本次播放。开发版沿用播放确认选项。逐行绘图会话使用纯文本配置。授权前设备无订阅权，Worker 无媒体发布权。授权后只给 Worker 增加音频发布权限，并给该设备增加订阅权限，两端都保持关闭自动订阅。

Worker 等首帧配对后，为独立模型连接协商 Opus 下行，验证 Answer 和匹配的 `session.updated`。只有本次授权仍有效时才向隔离房间发布一条模型语音轨。设备核对当前 Worker 身份、参与者 SID、轨道类型和 Opus 编码，并在收到对应的首帧回执后选择该轨。每个租约只接受一条语音轨。应用在两段 WebRTC 之间以有界的 20 ms 单声道 PCM 帧转接。音频不写入任务记录或服务日志。PCM 只通过私有进程通信交给本机播放器。

```mermaid
flowchart LR
    Model[百炼实时模型] -->|Opus RTP| Worker[房间 Worker]
    Worker -->|独立 Opus 音轨| Room[LiveKit 房间]
    Room -->|仅订阅已核验音轨| Device[设备发布进程]
    Device -->|私有管道 20 ms PCM| Desktop[Swift AVAudioEngine 或 Rust WASAPI]
```

设备给 PCM 附上发送时间。原生端丢弃滞留超过 120 ms、来自未来或重复的包，并在发布进程退出时关闭播放路径。该期限用于丢弃积压，实际停音尾延迟由音频设备验收。

**Mute voice** 与 **Cancel response** 立即关闭本机输出、清空待播队列，并终止本租约的语音订阅。Worker 收到撤销后停止重发，屏幕和文字可继续。**Pause Live**、**Stop Live**、锁屏、源失效及断线沿相同的本机停止入口回收资源。恢复播放须创建新租约并重新确认。首批验收用模拟模型发送合成音频，检查未授权零订阅、首帧闸门、静音后丢弃音频、视频继续及房间清理。真实模型事件、设备实际出声和静音尾延迟独立验收。 [百炼 WebRTC 接入](https://help.aliyun.com/zh/model-studio/omni-realtime-webrtc-access)

连续租约回归沿用部署时的进程边界。每次共享新建一个设备发布进程，两次共享复用同一 Worker 进程。通过本机 LiveKit 与模拟模型验证两次共享均在首帧配对后才播放。首个租约静音，第二个租约取消当前回复，均停止语音并继续转发新画面，结束时发布进程退出且房间回收。测试使用合成图案和音频，验证两跳媒体与撤权。 [连续租约回归](../../../packages/skydive-service/src/second-hop-playback.test.ts)

macOS 的 `--test-room-speaker` 单独检查房间播放使用的原生输出。它将短促的低幅测试信号送入实际的 `RoomSpeaker`，检查混音器输出和默认 Core Audio 设备的播放完成回调，并确认错误长度的 PCM 被拒绝、队列最多容纳三帧、停止后不再接收 PCM。测试无需录屏、麦克风和模型密钥，沿用系统音量。实际听感和端到端停音尾延迟仍需通过 Live 会话验收。 [Apple 播放完成回调](https://developer.apple.com/documentation/avfaudio/avaudioplayernodecompletioncallbacktype/dataplayedback)

macOS arm64 的安装态两跳验收使用测试构建的 Swift 房间 Peer、包内 Node 与发布器、本机 LiveKit 和模拟模型。同一次用例从配对画面走到原生混音器。测试只替换 Worker 侧的模型请求，设备继续核对登记目的地。静音和取消用例均确认原生播放停止、Worker 音轨移除、没有新的 PCM 回调，模拟模型根据新画面返回文字，随后房间回收。真实百炼端点和实际桌面采集沿用独立验收。 [两跳播放测试](../../../packages/skydive-service/src/second-hop-playback.test.ts)

macOS arm64 安装态双向音频用例已通过。Worker 在同一模型连接协商 `sendrecv`，麦克风上行与模型播放各自撤权。Mic Off 后，混音器仍渲染出模拟模型根据新画面生成的测试音。重开麦克风并静音模型后，下行轨被移除，同一麦克风 SID 仍把新的 PCM 发给模型。再次撤销麦克风后，模型解码了下一张画面并返回文字，整个过程只交换了一次模型 Offer。声学回声及百炼真实模型对双向媒体的处理单独验收。 [安装态语音验收](../../../packages/skydive-service/README.md#verify-installed-macos-room-audio-with-synthetic-media)

## 37. 拖动跟随与麦克风撤权

浮条按下时固定所在工作区、可用锚点和原始尺寸，拖动只预览横向位移。按下与松手使用各自事件记录的屏幕坐标，松手后继续移动鼠标不会改变本次吸附点。macOS 从 AppKit 事件取得坐标，Windows 使用队列消息中的屏幕坐标。系统取消或丢失鼠标捕获时保留上一个锚点，释放拖动态。浮条覆盖指针时中断候选窗口的连续稳定计时。窗口或显示器的候选切换仍须连续可见 150 ms，拖动和编辑结束后才可应用。自动跟随保持原有非激活窗口行为。 [Apple 事件坐标](https://developer.apple.com/documentation/coregraphics/cgevent/unflippedlocation) · [Windows MSG](https://learn.microsoft.com/en-us/windows/win32/api/winuser/ns-winuser-msg)

macOS 在运行中失去麦克风权限时，先关闭音频发出闸门并卸载输入轨。房间会话先停本机录音，再等待现有麦克风撤轨回执。直连和房间均保留已授权的视频、模型文字及独立允许的语音播放。状态栏显示麦克风不可用。本次麦克风许可作废，恢复需要重新确认 Live。无法确认音轨已撤销或录屏范围失效时，按已有流程关闭会话。Windows 继续用现有 WASAPI 录音许可和代际校验处理麦克风失效。 [Apple 麦克风权限状态](https://developer.apple.com/documentation/AVFoundation/AVCaptureDevice/authorizationStatus%28for%3A%29)

## 38. 通过键盘选择浮条位置

聚焦 Web Shell 的 **Open Skydive** 后，可用 **↓** 或 **Shift+F10** 打开位置选择，也可右键点击同一按钮。用 **Tab** 选择 **Left**、**Center**、**Right**，按 **Enter** 确认，按 **Esc** 关闭并把焦点还给入口。普通点击、**Enter**、**Space** 仍执行原有打开流程。开启开发热键时，可先用 §12 的入口热键把焦点放到该按钮。

位置请求绑定发起时选择的工作区，只转发给当前运行时、当前 Web Shell 文档和已核对工作区内仍存活的原生预览。后发请求优先，异步校验返回顺序不会让旧位置覆盖新位置。Desktop 不会因位置请求启动进程、探测模型或打开授权页。私有控制管道只接受三个固定位置命令。Desktop 确认请求排队，原生浮条会在处理指令时复核坐标、拖动、编辑和授权确认状态。设置位置只改一个三值锚点状态，不更换采集范围或目标窗口，也不夺取输入焦点。

## 39. 可安装的 Skydive 验收构建

桌面包新增可选的验收构建入口，使用独立应用标识并关闭更新源。Skydive 入口支持 macOS 14.2 及以上和 Windows x64。macOS 将签名后的 Swift App、LiveKitWebRTC framework 和热键助手一起装入 Desktop 的 `Contents/Helpers`。Windows 将原生预览和热键程序作为 NSIS 安装包的固定助手部署。已安装版本只查找随应用部署的助手和 Qwen 运行时。Web Shell 仍在用户点击 **Open Skydive** 后才检查模型路线并打开原生预览。无模型配置时仍可选择全程本机的 **Local preview**，录屏、麦克风及目标端点各自沿用原生授权流程。

验收构建提供直接 WebRTC、Picture 和服务端房间。直连模型密钥仍由私有 worker 从用户配置解析，房间模型密钥由服务端 Worker 持有。打包从 `packages/skydive-service` 的锁文件安装当前平台的 LiveKit RTC Node 绑定，把设备发布器放在 `runtime/skydive-room`，用包内 Node 启动。发布器、模块与原生库随验收包分发，网关与模型适配器继续独立部署。启动环境只提供网关、LiveKit、模型目的地与设备令牌。发行版从固定资源路径查找发布器。开发版仍可通过绝对入口路径调试。麦克风、播放和多屏逐项确认。验收覆盖普通 Desktop、包内发布器缺失或被链接替换、无登记、直连和房间共存、以及真实端点。 [打包入口](../../../packages/desktop/README.md#package-desktop-with-skydive)

验收包检测到可用的直接 Live 模型后，模式选择器提供 **Live Ink preview**。这是显式选项。选择后复用 §23 的逐行文本协议和原生共享确认，收到已匹配的模型配置回显后才启动采集。该连接使用纯文本输出，在独立 **Review Ink** 画布展示箭头、框、标签和笔迹。麦克风仍按本次授权单独开启。常规 **Live** 仍提供原有的语音播放选项。模式变更通过关闭当前预览并重新选择生效。macOS arm64 验收包已用合成模型配置验证此入口触发一次包内助手启动，助手按逐行文本预览配置启动并在页面导航后退出。验收停在原生授权之前。

模式选择和位置选择关闭后应立即解除对输入框的模态屏蔽，并将焦点还给入口。macOS arm64 验收在隔离工作区中使用实际 WebView，验证了关闭两个弹窗后可以重新打开，以及空模型和合成模型配置下显示的模式。分别触发鼠标悬停事件和聚焦按钮时，**Open Skydive** 提示均出现在按钮上方，且未调用原生启动接口。选择 **Local preview** 后才启动包内 Swift 助手，再次点击入口复用同一进程，页面导航后助手退出。常规 Desktop 包缺少 Skydive 功能开关时，以及验收包缺少原生助手时，入口保持隐藏。此验证未批准任何系统采集权限，也未发送模型请求。Windows NSIS 安装和启动、平台权限与真实模型响应分别验收。

Windows x64 的预览和热键程序已通过 GNU LLVM 交叉链接。Windows 打包脚本使用的运行时准备入口已在隔离目录中生成 x64 Node、PTY 插件、ripgrep、CLI 和 Web Shell，文件校验和已核对。Windows 原生 MSVC 打包、NSIS 安装和 WebView2 启动需要在 Windows x64 上完成验收。

Windows 安装态冒烟会在启动 Desktop 之前运行同目录的预览助手，要求 `--test-live-ink` 在限定时间内完成 Media Foundation 合成帧、原生 WebRTC 回环与 Ink 函数事件检查，并输出完成标记。缺少标记或程序执行失败均使冒烟失败。此检查无需模型、录屏和麦克风。系统选择器、真实画面及 WebView2 交互另行验收。

macOS arm64 标准打包入口已生成包含 §8 单窗换源修复的 `.app`。验收校验了内嵌 Swift 助手的签名和两套运行时资源清单，从同一份标准产物验证安装态启动、入口提示，以及 **Local preview**、**Live Ink preview** 和 **Live via room** 的 WebView 启动。完整产物沿用本地验收构建的签名配置。

macOS arm64 的房间验收使用实际安装包和隔离工作区。WebView 选择 **Live via room** 后，包内助手收到固定的发布器路径。未登记房间，或将包内 LiveKit 原生库替换为软链接时，房间入口隐藏，普通直连仍可用。在独立回环中，包内 Node 和发布器经本机 LiveKit 发送两个布局的合成帧。Worker 对每个回执校验对应的解码画面。关闭管道或原生助手结束后均回收租约。Windows x64 的锁定依赖已核对原生库的 PE 架构。真实采集、Windows 安装运行及模型第二跳分别验收。
