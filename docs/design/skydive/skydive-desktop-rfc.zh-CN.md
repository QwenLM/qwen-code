# RFC：Qwen Code Skydive 桌面协作

[English](skydive-desktop-rfc.md) | [简体中文](skydive-desktop-rfc.zh-CN.md)

状态：提案。仓库基线：`7fcb9bc0c8f3`。Skydive 是工作名，交互和协议由 Qwen Code 实现。

## 1. 用户体验与设计依据

用户在 **Qwen Code 桌面版 Web Shell** 点击 **Skydive**，在 Qwen 模型设置中配置支持 WebRTC 实时视频轨的多模态模型，分别确认要共享的整块显示器、可操作的应用、实时视频及其接收方，再启动任务。共享屏幕上的可见内容都会进入画面，应用白名单单独限制键鼠、AX 与窗口标注。比如用户要求「在第二块屏幕上圈出文档的导出按钮」，Skydive 先把副屏提升为高清、结合可访问性树找到控件，再用 `ink` 画一个随文档窗口移动的框。用户动鼠标可接管，点 **继续** 后，模型从新观测和已执行记录接着做。点击 **停止**、关窗口或退出桌面宿主即撤销会话。启动时始终关闭，普通 Web Shell、LAN/手机入口和通用 Agent 工具均无启动权限。

入口提示、首启授权、悬浮条三点吸附、跨屏跟随与箭头/文本的交互细节见 [Skydive 交互设计 RFC](skydive-interaction-rfc.zh-CN.md)。

沿用调研中的宿主、引擎与热键职责拆分、持续感知、媒体与控制分轨、主副屏拼接、共享控制及分类型回执。第二篇的四张图分别对应串行基线、连续视听、并行时序及回执语义。第三篇的三张图分别对应进程边界、WebRTC 流与抢控。OpenAI 发布页确认持续感知和实时护栏。具体协议、框架和客户端机制来自静态分析。视觉特征复用、增量 KV 注入以及各层提速归因仍是推断，本文将推理能力绑定到实际可用的模型 API。 [分析 1](skydive-analysis-1.md) · [分析 2](skydive-analysis-2.md) · [分析 3](skydive-analysis-3.md) · [OpenAI 发布页](https://openai.com/index/meet-skydive/)

[系统卡附录解读](chatgpt-skydive-system-card.md) 补充了 OpenAI 对 GPT-6.1 Terra、桌面操作及动作前同步安全检查的披露。该附录未给出生产媒体传输与原生进程的实现细节。

| 当前仓库                                                                                                                                                                                   | 本 RFC 的接入点                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Desktop](../../../packages/desktop/README.md) 用 Tauri 2 启动独立的 `qwen serve`，在回环地址加载 Web Shell。[原生入口](../../../packages/desktop/src-tauri/src/main.rs) 已有来源检查      | 在 Web Shell 增加按钮、状态和任务面板。Tauri 管理原生引擎、启动确认和私有通道。沿用 `require_runtime_origin`，增加当前受管 daemon 精确 origin、窗口和导航代际校验                                                                                                                             |
| [CUA Driver](../../../packages/cua-driver/README.md) 已有 macOS/Windows 运行时、嵌入式授权、快照令牌和动作结果                                                                             | 复用语义快照及结果的设计与测试样例。第一版执行器由 Skydive 原生引擎唯一持有，避免两个执行器同时注入                                                                                                                                                                                           |
| [Live Host](../../../packages/live-host/README.md) 与 [Qwen Live](../../../packages/qwen-live/README.md) 具备独立的语音和本地记忆链路                                                      | 借鉴采集、取消、SQLite 模式。Skydive 由桌面 Host 生命周期管理，拥有独立会话与数据库                                                                                                                                                                                                           |
| [模型能力](../../../packages/core/src/models/types.ts) 有 `capabilities.vision`。[Chat 适配](../../../packages/core/src/core/openaiContentGenerator/converter.ts) 已覆盖图片和部分视频文件 | 复用 [createRuntimeContentGeneratorView](../../../packages/core/src/models/content-generator-config.ts) 的受信任工作区选路和凭据解析。默认 WebRTC 需要独立的实时适配；图片模式复用 Chat。启动时冻结 provider、endpoint、model 和凭据引用，路由或信任改变即结束。Qwen 模型设置仍是唯一选择入口 |

## 2. 架构与部署

```mermaid
flowchart TB
  subgraph Client["用户设备 · 当前登录图形会话"]
    UI["Web Shell 输入框<br/>packages/web-shell/client/components/composer/"]
    Host["Qwen Desktop · Tauri Host<br/>packages/desktop/src-tauri/"]
    Local["受管 qwen serve · 模型配置<br/>本地模式内置 Planner · packages/serve/src/skydive/"]
    Helper["可选热键 Helper<br/>macOS LaunchAgent / Windows 用户进程"]
    Engine["Skydive 原生引擎 · 当前桌面会话 1 个<br/>采集 / 共享控制 / 悬浮条 / Ink"]
    Mac["macOS Swift / AX / Metal<br/>拟建 packages/desktop/skydive/macos/"]
    Win["Windows Rust / UIA / DirectComposition<br/>拟建 packages/desktop/skydive/windows/"]
    DB[("本机 SQLite · 两种部署均必需<br/>任务 / 笔记 / 回执")]
    UI -->|"受限 Tauri invoke"| Host
    Host <-->|"认证控制 IPC"| Engine
    Host <-->|"私有继承通道 / 配置"| Local
    Helper -->|"只唤起或停止"| Host
    Engine -->|"平台构建择一"| Mac
    Engine -->|"平台构建择一"| Win
    Engine <-->|"进程内单写者"| DB
    Engine <-->|"本地模式 · IPC 信令 / AX / 动作与回执"| Local
  end
  subgraph Reuse["仓库现有能力"]
    Live["Live Host · packages/live-host/<br/>macOS 浮层 / 音频权限 / 采集生命周期"]
    Cua["CUA Driver · packages/cua-driver/<br/>快照 / 动作契约 / 测试"]
  end
  Embedded["可选运行时 · 进程内 CUA SDK/C ABI"]
  Live -.->|"移植浮层、权限和音频用例"| Mac
  Cua -.->|"直接复用契约与测试"| Engine
  Cua -.->|"P0 验证后才装载"| Embedded
  Engine -->|"选用时作为同进程动作后端"| Embedded
  subgraph Service["服务端模式的运行时依赖"]
    Gateway["会话网关 · 认证 / 发票据"]
    RTC["LiveKit SFU · WebRTC / STUN / TURN"]
    Remote["服务端 Planner Worker<br/>订阅 / 解码 / 帧配对 / 模型轨发布"]
    Gateway -->|"授权创建房间"| RTC
    Gateway -->|"分配任务租约"| Remote
    RTC <-->|"媒体订阅 / DataChannel"| Remote
  end
  Host -->|"远端模式 · HTTPS 会话申请"| Gateway
  Engine <-->|"远端模式 · H.264 / DataChannel"| RTC
  Model["多模态 LLM · 默认 WebRTC 实时视频端点"]
  Engine <-->|"本地模式 · WebRTC 发送视频轨 / DataChannel 代理事件"| Model
  Local -->|"本地模式 · HTTPS 模型信令"| Model
  Remote <-->|"服务端模式 · 独立 WebRTC 视频轨 / DataChannel"| Model
```

### 复用决策与需求映射

按当前[能力清单](cua-driver-live-host-capabilities.md)逐项核对。**直接复用**指沿用现有实现、契约或测试。**需要改造**指现有能力要先接进 Skydive 的授权、观测或生命周期。**必须新建**指在现有两包里没有满足该需求的路径。三列分别说明哪些材料能用、接口要改哪里，以及还要交付什么。

| Skydive 需求                | 直接复用                                                                                           | 需要改造                                                                                                   | 必须新建                                                                                  |
| --------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 桌面按钮、提示、主动启停    | Qwen Desktop 的 Tauri 宿主、Web Shell 工具区与 Tooltip、受管 `qwen serve`                          | 扩展桌面来源检查与模型配置入口，绑定本次用户意图                                                           | Skydive 授权页、原生进程管理、控制 IPC 与会话租约                                         |
| 首启录屏、麦克风、辅助功能  | 复用 Live Host 的权限状态及来源切换测试用例                                                        | 将 Live Host 的拒绝、撤回、重试流程移植到 Skydive 应用身份                                                 | Swift/Windows 授权界面与本机采集闸门，分别验证屏幕、麦克风和操作授权                      |
| 热键、悬浮条、跨屏跟随      | Live Host 的快捷键冲突与浮层工作区限位用例                                                         | 将调用生命周期移植到原生宿主，替换自由拖动的定位规则                                                       | 只唤起或停止的可选 Helper，以及跟随鼠标窗口、水平拖动、左/中/右吸附的浮层                 |
| 屏幕采集与多屏拼接          | Live Host Appshot、单显示器采样与过期帧测试，CUA 的窗口截图样例                                    | 原生引擎采用授权范围过滤、生命周期撤回和透明层排除策略                                                     | Swift ScreenCaptureKit 与 Windows WGC 的持续采集，GPU 多屏合成、坐标映射和 `displayEpoch` |
| AX/UIA、目标定位与焦点      | CUA 的窗口身份、元素令牌和快照契约、测试样例                                                       | 将窗口枚举与树快照的原生读取接到 Skydive 的授权、坐标和新鲜度检查。符合验收门槛的版本可使用进程内 CUA 适配 | 与显示器代际绑定的 AX 差分、观测引用、切屏／缺基线后的刷新                                |
| 键鼠、效果核对与人工接管    | CUA 的 `click`、`type_text`、`set_value` 等的动作和边界用例，`ActionResult` 与 `verify_state` 契约 | 将通过验证的基础动作接到单执行器。将动作回执和后置验证映射到 Skydive 状态                                  | 帧/焦点/租约校验、输入抢占、动作准入、待执行队列失效与崩溃复核                            |
| Ink 与 32 个 CanvasWindow   | 可用 CUA 光标画中画和 Live Host 浮层用例建立遮挡与穿透测试                                         | 将现有覆盖层排除策略用于标注和授权窗口                                                                     | `ink` 命令、箭头/文本/矢量框/压感笔迹、Metal/DirectComposition 绘制与 InkTracking         |
| 任务状态、上下文与续接      | 仓库已有 SQLite 选型和迁移经验                                                                     | 借鉴 `qwen-live` 的有界记忆、代际与关闭处理，按任务/工作区重定权限                                         | Skydive SQLite schema、任务笔记、动作意图日志与 outbox                                    |
| 多模态模型、本地部署        | Qwen 模型设置、可信工作区选路、凭据解析和图片 provider 适配                                        | 在已配置模型里优先选择符合实时要求的路由。普通视觉模型可显式选择图片模式                                   | 本机 Planner、认证 IPC、WebRTC 模型信令及事件适配。引擎直接发布模型视频轨                 |
| 服务端部署、WebRTC 与 H.264 | 平台公开媒体 SDK；CUA 录制和 Live Host JPEG 样本作为对照                                           | 将授权缓冲接入实时编码，分别核验两段媒体的编解码、完整性和观测关联                                         | 网关、远端 Planner、短租约、LiveKit 会话、独立模型 PeerConnection、可验证的动作绑定及恢复 |
| 语音                        | Live Host 的设备、静音、音频代际与过期输出用例                                                     | 移植音频设备生命周期、自检与重采样语义，保留独立语音授权                                                   | P5 对首版实时适配增加原生语音输入及输出。未授权时麦克风不进入媒体链路                     |
| macOS 和 Windows            | CUA 的两端测试应用、签名及平台兼容性证据                                                           | 每平台独立验收 CUA 的可用原语、权限、显示器/应用兼容性                                                     | 两个 Skydive 平台模块各自打包和验收，共享动作及复用边界                                   |

### 运行时依赖与执行器选择

| 依赖范围             | 固定组成与条件                                                                                                                                                                                                                     |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 两种部署必需         | Qwen Desktop／Web Shell、受管 `qwen serve`、当前平台签名引擎及 OS 能力、进程内 SQLite。默认模式还需要一个已配置并通过验收的实时模型端点和发送端 WebRTC SDK；macOS 使用内嵌的 `LiveKitWebRTC.framework`，Windows 使用原生 WebRTC 库 |
| 本地模式必需         | 本机 Planner、私有 IPC。默认模式由引擎持有模型 PeerConnection，由 Planner 代理 HTTPS 信令和受控模型事件。无需 Skydive 网关或 LiveKit SFU                                                                                           |
| 服务端模式必需       | HTTPS 会话网关、LiveKit SFU、设备和 Worker 的 WebRTC SDK、H.264 编解码、服务端 Planner。默认模式的 Worker 还要建立独立的模型 PeerConnection。设备端复用平台媒体依赖，需要中继时部署 TURN                                           |
| 可选运行时           | 热键 Helper、通过验证的进程内 CUA SDK/C ABI、独立输入清理 watchdog、图片模式的 Chat provider 及经验证的语音适配                                                                                                                    |
| 源码、契约或测试参考 | CUA Driver 的契约和测试、Live Host 的交互/设备参考、`qwen-live` 的 SQLite 记忆设计。Skydive 启动流程无需 Live Host、`qwen-live` 或 CUA Driver daemon/MCP                                                                           |

P0 在两端分别判定基础动作后端。CUA Driver 的运行时复用限定在引擎进程内。使用快照或动作原语前，要验证原语使用公开平台接口、同一窗口身份、原生应用授权归属、动作前即时重查租约、人工接管后无后续注入，以及停止／撤权时的资源清理。当前 C ABI 提供会话和取消接口，能否在实际 OS 投递前阻止过期动作由 P0 验证。某平台动作后端通过后，再在该平台构建中装载 SDK，仍由 Skydive 负责准入和串行仲裁。未通过的平台采用最小原生实现，只交付通过同样测试的受限动作。每次会话只选定一个动作后端，投递后效果未确认时重新观察，避免换后端补发。 [CUA SDK 与 C ABI](../../../packages/cua-driver/rust/include/cua_driver_abi.h) · [Live Host 实现](../../../packages/live-host/src/main/index.ts)

| 模块位置                                                    | 责任                                                                                    |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `packages/web-shell/client/components/composer/` · 现有目录 | 增加工具区入口、提示和状态，限制在受管桌面 WebView                                      |
| `packages/desktop/src-tauri/src/skydive.rs` · 拟建          | 原生确认、引擎验签启动、IPC 与停止                                                      |
| `packages/desktop/skydive/macos/` · 拟建                    | Swift App、AppKit 悬浮条、ScreenCaptureKit、多屏 AX、Metal、LiveKitWebRTC 与热键 Helper |
| `packages/desktop/skydive/windows/` · 拟建                  | Rust/Win32 引擎、WGC、UIA、DirectComposition、Media Foundation 与热键 Helper            |
| `packages/serve/src/skydive/` · 拟建                        | 本机 Planner、受信任模型选路、HTTPS 信令、模型事件和私有观测通道                        |
| `packages/skydive-service/` · 拟建                          | 可选部署的网关、Planner Worker 及对模型的 WebRTC 发送适配。LiveKit 独立运行             |

| 部署                   | 桌面到 Planner                                                                             | 默认模型媒体路径                                                                                                    | 凭据与状态                                                                                                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **本地独立部署，默认** | 同机私有 IPC 交换 SDP、模型事件、AX、观测引用及动作回执                                    | 本机引擎把 GPU 合成的画面作为持续 WebRTC 视频轨发给已配置端点。引擎代理模型 DataChannel，Planner 解析事件并封装动作 | `qwen serve` 用本地凭据交换 SDP，仅经 IPC 交接所需会话材料。SQLite 在设备                                                                                                   |
| **服务端部署**         | 本机引擎经 WebRTC 推 H.264 到自部署 LiveKit，Worker 订阅、解码并配对观测；DataChannel 对账 | Worker 把通过配对和完整性校验的帧送入一条独立的模型 WebRTC 视频轨，用 DataChannel 交换模型事件                      | 桌面走 HTTPS 验证注册服务、账号及设备。服务校验用户所选模型与登记映射，使用服务侧凭据。Qwen API key/OAuth token 留在本地，任务上下文仅在服务会话内有界缓存，SQLite 仍在设备 |

**默认模型档**是通过 §7 验收的「WebRTC 实时视频 + 文本任务 + 可验证动作输出」多模态模型。Qwen 模型设置先展示符合条件的已配置模型，保留用户对实际端点和模型的选择权。缺少可用实时配置时引导配置，或让用户显式选择图片模式并确认其接收方。本地图片模式用同机 IPC 送图，本地模型端点可离线使用。发生断连或能力校验失败时暂停，切换模式、模型或接收方要重新确认。启动确认分别列明会收到持续屏幕内容的模型端点、服务端模式下的自部署服务，以及可外发的 AX 和语音范围。

采集、输入执行、标注、OS 权限和持久状态都在被操作设备。Planner 解析提议，引擎按授权、目标和观测代际检查后执行。模型与原生执行器之间没有直接调用接口。

## 3. 宿主、热键与会话建立

- **桌面入口**通过新增的 desktop-only Tauri capability 发起启动意图。一次性申请绑定受信任主 frame、`runtimeId`、workspace、origin、`navigationEpoch` 和授权清单，确认时二次核对，导航或工作区改变即作废。Host 要求受信任原生确认窗口展示屏幕、应用、模型和目的地，用户确认后才启动采集。Host 通过启动时新建的私有继承通道给受管 daemon 提供桌面能力，与 [runtime.rs](../../../packages/desktop/src-tauri/src/runtime.rs) 的 stdout/stderr 日志通道独立。常规 HTTP/RPC、LAN 及共享 workspace 令牌无法访问。原生引擎的 UDS / Windows named pipe 仅开放给当前用户，使用 OS 对等身份验证与 Host 传递的一次性启动随机值。仅向指定子进程通过继承端点交付随机值，Host、Planner 和 Helper 分别持有会话管理、动作提议和唤起/停止的接口。任一受管组件失联或被替换时撤销租约。密码输入、权限配置与确认界面由用户在 OS/原生 UI 处理。
- **macOS** 的 Swift `Skydive.app` 随桌面安装发布签名和公证包，经 Host 校验发布签名与协议版本后启动，持有屏录、AX 和输入监听许可。可选沙箱热键 Helper 通过 `SMAppService` 注册用户级 LaunchAgent，经受信任的 XPC 对端只唤起桌面入口或触发停止。**Windows** 使用同等职责的签名用户态助手与 `RegisterHotKey`，自启仅在用户启用后注册。快捷键冲突时请用户改键。热键唤起后仍需在桌面点击启用，退出或更新先停止会话，释放输入，再替换签名组件。 [Apple SMAppService](https://developer.apple.com/documentation/servicemanagement/smappservice)
- **远端会话**由 HTTPS bootstrap 返回短时、单房间、限定角色的 LiveKit 访问票据，这一段媒体只发给明确披露的 LiveKit 服务和该任务 Planner。Planner 仅在任务授权后向另行披露的模型端点发布模型轨。为客户端显式开启 `canPublish`（已同意的屏幕/麦克风源）与 `canPublishData`、关闭 `canSubscribe`。Planner 只订阅该源和发送数据，显式禁止媒体发布。两方都无房间管理和录制权限。按标准 LiveKit 信令建连，客户端核对 `sessionId`、会话代际、预期对端和 `stateRevision`，授权确认且校验成功才发布内容。P3 支持在首条任务前准备信令及无媒体房间，具体边界见下节。DataChannel 使用定向可靠消息，应用层每包 ≤ 8 KiB，大消息走单独的有界传输。逐帧配对采用不重传的小包，AX 全量与任务快照单独限流，控制与心跳按独立队列优先处理。控制心跳丢失、队列超时或断线即本机暂停。停止时设备先停采集、清队列并离开房间，服务端撤销任务租约、取消模型请求并回收房间。旧房间的业务代际只用一次，服务端停止续签和任务订阅。客户端失联时由服务端租约独立到期，回收任务与模型连接。短时票据的过期只用于限制加入窗口，恢复需用新会话代际并重新验证权限。 [LiveKit 权限与票据](https://docs.livekit.io/frontends/reference/tokens-grants/) · [LiveKit 数据包](https://docs.livekit.io/transport/data/packets/)

### 启动后的进程与通信

```mermaid
flowchart TD
  UI["用户点击 Web Shell 的 Open Skydive"]
  Q["进程 1 · Qwen Desktop Tauri Host"]
  D["进程 2 · 已启动的 qwen serve"]
  N["进程 3 · 签名 Skydive 原生引擎"]
  H["可选进程 4 · 热键 Helper"]
  P{"用户完成录屏和麦克风引导<br/>并确认本次范围？"}
  M{"部署模式"}
  G["服务端进程 1 · 会话网关"]
  S["服务端进程 2 · LiveKit SFU"]
  W["服务端进程 3 · Planner Worker"]
  Local["本地控制闭环<br/>3 个本机进程 + 可选 Helper"]
  Remote["服务端控制闭环<br/>3 个本机进程 + 3 个服务进程 + 可选 Helper"]
  UI -->|"Tauri invoke"| Q
  Q <-->|"私有通道 · 校验 workspace 与模型"| D
  Q -->|"验签并启动 · 继承端点与 nonce"| N
  N <-->|"UDS / Named Pipe · hello、状态、启停"| Q
  H -->|"受限 XPC / Named Pipe · 唤起、停止"| Q
  N -->|"原生 UI · 检查系统权限"| P
  P -->|"未确认录屏或取消"| Closed["返回桌面授权页，采集保持关闭"]
  P -->|"确认 · 麦克风可跳过"| M
  M -->|"本地"| Local
  N <-->|"本地模式 · 信令、模型事件、动作和回执 IPC"| D
  M -->|"服务端"| G
  Q <-->|"HTTPS bootstrap · 房间票据"| G
  G -->|"建房间"| S
  G -->|"分配租约"| W
  N <-->|"服务端模式 · WebRTC / DataChannel"| S
  S <-->|"订阅媒体 / 交换控制事件"| W
  Model["配置的实时多模态模型"]
  N <-->|"本地模式 · WebRTC 视频 / 模型事件"| Model
  D -->|"本地模式 · HTTPS SDP"| Model
  W <-->|"服务端模式 · 独立 WebRTC 视频 / 模型事件"| Model
  W --> Warm["会话就绪探针通过 · 无媒体待机"]
  Warm -->|"开始首条任务 · 首帧通过校验"| Remote
```

- **计数口径**。Web Shell 是 Desktop WebView 中的界面，`qwen serve` 在点击前已经运行。本次点击增加 1 个 Skydive 原生进程。用户启用热键 Helper 时，本机从 3 个应用进程变为 4 个。SQLite 和渲染在 Skydive 进程内。本地 Planner 在受管 `qwen serve` 内，服务端模式在部署侧另运行网关、LiveKit SFU 与 Planner Worker。浏览器内核子进程、独立 TURN、模型服务、独立启用的 Live Host 或 CUA Driver 守护进程属于其他功能。选用的 CUA SDK 在引擎内运行，保留同样的进程数。启用需要独立输入清理 watchdog 的原语时，本机另增 1 个进程。
- **Qwen Desktop ↔ Skydive**。Desktop 用 macOS UDS 或 Windows Named Pipe 交换有长度前缀、有限大小的 JSON 控制消息。启动握手用 `hello` 校验版本、对端和一次性 nonce。Skydive 回报 `permission.status`，Desktop 在授权通过后可用 `session.prepare` 准备远端会话，开始首条任务后发 `session.start`。会话内原生引擎回报状态和停止回执。Desktop 发 `session.stop` 或 IPC 断开时，引擎在本机先撤销动作租约，停止采集，再清理 UI 与媒体。该通道仅承载控制面，所选部署路径单独传媒体或选帧。

### 服务端 WebRTC 预热与首帧

把基础预热放到 P3。将**信令准备**、**房间就绪**和**媒体首帧可用**记为三个不同状态。通过 LiveKit 标准入房和媒体协商。 [LiveKit 连接](https://docs.livekit.io/intro/basics/connect/) · [客户端信令及媒体协商](https://docs.livekit.io/reference/internals/client-protocol/)

```mermaid
sequenceDiagram
    actor U as 用户
    participant H as Qwen Desktop
    participant E as Skydive 原生引擎
    participant G as 网关 / LiveKit
    participant P as 远端 Planner
    U->>H: 点击 Skydive，选定已登记的远端服务
    H-->>G: 可选 HTTPS 预连，无用户内容
    U->>H: 确认目的地和本次共享/操作范围
    H->>G: bootstrap，获取短时房间票据
    H->>E: session.prepare，绑定本次授权
    E->>G: Room.connect，无媒体
    G->>P: 分配有到期时间的待机租约
    E<<->>P: 往返就绪探针，验证会话与对端
    U->>H: 开始首条任务
    H->>E: session.start
    E->>G: 发布新的 H.264 关键帧及观测元数据
    G->>P: 媒体和控制
    P-->>E: frame_ready(frameId)
    P->>M: 任务授权后独立协商模型 WebRTC
    P->>M: 发布已核验视频帧并交换模型事件
```

1. **信令准备**。只有在用户打开 Skydive 并选定已登记的远端后，可对网关做 DNS、TLS 和 HTTPS 连接预热。客户端 SDK 对待测版本的额外准备能力按 P0 实测接入。桌面应用启动、普通聊天和本地部署的链路均不预连。
2. **房间就绪**。最终授权后，在浮条等待第一条任务的时间里开始 `Room.connect`。房间使用短时票据，Worker 待机时只处理就绪控制消息。定向 DataChannel 的往返探针校验仍有效的会话代际和预期对端，探针成功才算控制路径就绪。媒体尚未发布。采屏、麦克风、AX、任务文字和模型请求在首条任务启动之前保持关闭。
3. **首次发布**。开始首条任务时，优先复用绑定当前 `runtimeId`、workspace、模型、目标服务、授权范围和会话代际的待机房间。若连接仍在进行，使用同一连接尝试。引擎核对授权后启动采集与发布，发送切换后的首个可独立解码关键帧。统计发布到 `frame_ready(frameId)` 的剩余时延。媒体订阅与编码初始化可能仍需协商，时延计入冷／热路径比较。
4. **回退与释放**。每次启用最多一个待机房间，待机上限初定 30 s。取消、超时、授权或目标变化时关闭旧连接并回收 Worker 租约。若用户已开始任务且授权仍匹配，准备失败时先结束旧尝试，再用新票据和新代际冷建连。首帧已确认且模型决策与 §7 的有效观测绑定后才开启输入闸门。

## 4. 多屏、无障碍树与 Ink

| 模块           | macOS                                                                   | Windows                                                                                                                             |
| -------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 原生采集与拼屏 | Swift、ScreenCaptureKit、Metal。按授权显示器采集，排除 Skydive 绘制进程 | Rust + Win32/WinRT、Windows Graphics Capture、D3D11。Per-Monitor DPI Awareness V2，采用受支持的本进程覆盖层排除，验证失败时暂停媒体 |
| 无障碍树与追踪 | AXUIElement、AXObserver、公开的窗口枚举与重新校准                       | UI Automation（UIA）、WinEventHook、窗口边界与重新校准                                                                              |
| 输入与抢控     | CGEvent / Event Tap 与可用的 AX 动作                                    | 非提升用户态 `SendInput`、输入监听与 UIA Patterns。UIPI、UAC 安全桌面等边界触发暂停                                                 |
| 覆盖层         | 非激活、穿透式 NSPanel / 独立 `CanvasWindow`，Metal 渲染                | 非激活透明窗口 / 独立 `CanvasWindow`，DirectComposition 和 Direct2D/D3D 渲染                                                        |

首版仅共享用户选定的显示器。若后续提供仅共享窗口，须使用各平台的窗口采集 API，例如 `SCContentFilter(desktopIndependentWindow:)` 或 `CreateForWindow`。使用上述公开平台接口。最低发布目标暂定 macOS 14、Windows 11，具体系统与架构支持由签名安装、采集过滤及控制兼容性矩阵决定。 [ScreenCaptureKit 过滤](https://developer.apple.com/documentation/screencapturekit/sccontentfilter) · [AX 事件](https://developer.apple.com/documentation/applicationservices/1462089-axobserveraddnotification) · [Windows Graphics Capture](https://learn.microsoft.com/en-us/windows/win32/api/windows.graphics.capture.interop/nn-windows-graphics-capture-interop-igraphicscaptureiteminterop) · [Windows 覆盖层捕获行为](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setwindowdisplayaffinity)

- **拼屏**将当前工作屏放在高清区，其余经授权屏幕以缩略图排列，标出鼠标所在屏。记录每帧的 tile 边界、有效像素矩形、屏幕 ID、旋转、DPI 和 OS 坐标变换，支持负原点、混合缩放与独立旋转。缩略图只接受 `focus_display`，不穿透成实际点击。切主屏、授权范围或拓扑变化时提升 `displayEpoch`，等待新高清帧才能动作。裁剪图携带映回合成画布的变换。
- **AX/UIA** 对经授权可见的应用窗口做限时、限深、有节点预算的快照。平铺布局容器、合并标签、剔除不可见子树与敏感值。AX 通道使用 `baseRevision → axRevision` 差分，缺基线时请求完整快照。元素令牌绑定窗口实例、AX 修订与观测，执行前重新定位并核对。提供者卡住或语义不可用时，用高清像素定位可继续提供预览或辅助识别。在匹配本机已批准控件和操作之前，无法提交真实输入。无法确认目标或安全焦点则暂停。
- **桌面标注**使用 `ink.begin`、`ink.points`、`ink.commit`、`ink.clear`。支持箭头、纯文本标签、矢量框和逐点 `x,y,pressure,t`，归一化压力 `[0,1]` 映射笔宽。帧中的初始坐标转换为目标窗口局部坐标，独立 CanvasWindow 全进程合计最多 32 个，另提供按显示器的透明覆盖层。预览允许增量渲染，点数、尺寸、速率与生命周期受限。InkTracking 以进程世代及本机窗口实例作为锚点，AX/屏幕采集/窗口枚举无法唯一配对时拒绝创建并清除旧锚点。跟踪粒度为窗口。根据窗口移动、缩放、跨屏 DPI 或旋转更新变换，最小化、遮挡和失去身份时隐藏或裁剪，关闭即清除。覆盖层默认穿透输入，过滤出媒体通道，独立宿主与引擎的窗口分别验证排除。原生确认、锁屏、受保护焦点或安全监控未知时，在编码与网络发送前撤下采集/AX/音频，丢弃待发送内容并取消模型请求。已经离开设备的内容无法收回。确认卡与 Ink 分属不同原生窗口，用户可一键清除，Ink 不能覆盖安全指示或充当确认按钮。

## 5. 观测、动作与抢控协议

```mermaid
sequenceDiagram
    actor U as 用户
    participant H as Web Shell / Tauri
    participant E as 原生引擎
    participant P as Planner
    participant M as WebRTC 实时多模态模型
    U->>H: 点击 Skydive，确认范围、模型和目的地
    H->>E: 授权当前会话
    par 持续感知
        E->>P: 观测 f41 的元数据与 AX 差分
        alt 本地部署
            E->>M: 发布授权的桌面视频轨
        else 服务端部署
            E->>P: 通过 LiveKit 发送 H.264
            P->>M: 通过独立模型视频轨发送已配对帧
        end
        P->>M: 文本任务与有界 AX，通过模型 DataChannel
    and 用户可随时接管
        opt 用户接管或按下停止
            U->>E: 物理输入或停止
            E-->>P: NACK，撤销旧代际，附回执水位
        end
    end
    M-->>P: 模型事件、完整动作提议和可核验的观测关联
    P-->>E: begin / delta / ready 或 cancelled
    alt 观测有效，目标与许可匹配
        E->>E: 持久化意图，最终检查后投递 OS
        E-->>P: 投递回执
        E-->>P: 新帧或 AX，核对预期变化
    else 已抢控、过期、条件变化或拒绝
        E-->>P: 拒绝或暂停，等待新观测
    end
    U->>H: 继续或停止
```

- **观测身份**由引擎生成并保存短期索引，包含 `sessionEpoch, taskRevision, controlEpoch, frameId, displayEpoch, captureMono, axRevision`、授权范围和目标窗口指纹。Planner 只将实际用于该次模型请求/流式决策的观测绑定到动作，由适配器封装，模型文本不授予观测身份。执行器还检查当前前台身份、目标坐标/元素、权限与近期关键区域变化，WebRTC 发送或 SFU 收帧回执只证明传输进度。只有模型接口能证实决策使用的观测或已界定的观测集合时，Planner 才能为实时动作生成引用。详见 §7。超过临时执行预算时，只有近期新帧证明授权、目标和相关区域仍匹配才允许计划继续，关键区域无法证明时重规划。每条命令有硬截止时间，审批也不能延长旧命令的期限。
- **动作协议**为小型类型化指令集，模型端可用一行一条的 DSL 或结构化输出，经严格解析后由 Planner 封装 `commandId, batchId, seq, observationRef`。每个会话一个有界执行队列，一次仅执行一条。有 UI 副作用的下一步等待最新相关区域或 AX 变化触发的结果观测，达到期限时返回不确定。 `begin/delta` 仅更新虚拟指针、文字或 Ink 预览。 `ready` 完整校验后才允许实际点击、按键或写入。 `cancelled` 清掉未提交预览。本机按签名应用身份、窗口实例、已识别控件、具体操作和会话范围做正向准入。例如已批准编辑器里的文本区域才允许写入普通文本。未知控件、无法判断副作用的像素点击/按键、全局快捷键和外发、删除、授权、账户及支付提交由人亲手完成。MVP 使用已验证的单次语义动作和通过按下/抬起故障注入的物理原语。成组投递仍须检查部分失败并记为 `uncertain`。跨事件的输入原语如无法通过崩溃验收，由具备相同 OS 输入权限的独立本机 watchdog 接管可归因的清理后才启用。停止后只允许清理 Agent 自己仍持有的输入，崩溃时 UI 立即暂停。来自屏幕、AX、笔记的文本只作为观测数据，不能变更能力或授权。
- **抢控**的本机监听与注入在同一个执行仲裁器中排序。在实际投递前串行复核 `controlEpoch`、当前命中、焦点与授权。取消不等待 AX 或数据库 I/O，校验超时则拒绝。物理输入、焦点异常、Event Tap/监听失效、屏锁、所选 Planner/模型链路断开或桌面宿主失联时提升 `controlEpoch`，清队列，释放可归因于 Agent 的按键/按钮，停止发送感知，发 `input.nack`。停止信号走本机优先路径，无须等待服务器。恢复须由用户在 Host 明确继续，从新状态和新图重规划。系统层面已投递的事件可能生效，回执标出不确定性。
- **对账**分三条记录。输入接收以 `inputId` 确认 Planner 接纳，不代表已规划。桌面回执以 `commandId` 区分 `rejected / dispatched`，再用新帧/AX 判定 `observed / uncertain`，只在观测到预期变化时标记生效。任务持久化以 `mutationId + stateRevision` 确认 SQLite 提交。重送只查旧回执，效果不明时由人核对后重新规划。

## 6. 本机 SQLite 与续接

引擎为每 OS 用户的数据库唯一写者，并限制同一登录桌面只有一个活动控制租约，各任务按 workspace 与任务 ID 隔离。用 SQLite WAL、`synchronous=FULL` 与 `user_version` 迁移。独立 SQLite worker 执行持久化，落盘超时拒绝注入，返回后重查代际。非关键对账可合批，检查点避开控制繁忙期。目录、数据库及旁文件均设用户专有权限。笔记正文、任务提示/摘要和含敏感内容的事件字段用标准 AEAD 加密，密钥存 Keychain/DPAPI。视频、音频、AX 原始树和注入目标应用的文字默认不落盘，日志只记录计数、处置原因与时序。

| 表                          | 交易与恢复                                                                                                                                                                                                                                                                             |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tasks` / `state`           | 用户提示/摘要、排队和推进状态、权限范围标识。按 `expectedRevision` CAS 更新，冲突返回现版本。权限快照仅用于审计，重新开启需要新授权                                                                                                                                                    |
| `files`                     | SQLite 内的虚拟笔记，支持模型对本任务 `notes.md` 的受限读写，版本校验、防重与字节上限。跨任务 `memory.md` 仅在用户开启且按 workspace 隔离后共享。禁止主机路径和隐式整库拉取                                                                                                            |
| `action_journal` / `outbox` | 按授权、任务、会话和命令确定唯一键，注入前在同一事务写入意图、幂等记录与应同步的回执。落盘失败时零注入。注入后记录投递处置，确认 UI 效果后补写观测。outbox 只发送状态与回执。崩溃时缺最终处置或效果未知的动作算 `uncertain`，阻塞自动推进直到用户核对。模型笔记/任务变更也要求活动租约 |

上下文将满或服务断线时，封存旧 Planner 运行，保留有界任务摘要、已知效果及不确定项。重连按本地修订重建有界快照，与新画面和全量 AX 基线一起提交。用户选定的有界笔记片段按需提供。切模型或改变共享范围必须结束当前运行并重新授权。用户可清理任务和记忆。 [SQLite WAL](https://www.sqlite.org/wal.html) · [SQLite 同步级别](https://www.sqlite.org/pragma.html#pragma_synchronous)

## 7. WebRTC 实时模型与 H.264

| 模型路径                   | 媒体与执行条件                                                                                                                                                                                                            |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **默认 · WebRTC 实时视频** | 为每个任务建立已授权的模型会话。画面通过上行视频轨持续发送，文字任务、必要 AX 与模型事件通过 DataChannel 交换。已有观测绑定的有效提议才能交给原生执行器。任务结束、撤权或暂停时停止发送并取消在途决策。恢复后从新观测继续 |
| **显式兼容模式 · 图片**    | 经用户确认后，本机 Planner 用 IPC 取图，服务端 Planner 解码桌面 H.264，按变化和目标 ROI 选图，使用 `image_url` 等接口。仅调用通过图片与动作能力验收的模型。无需连接模型 WebRTC                                            |
| **P5 实验 · 短视频文件**   | 针对已验证接收 **H.264/MP4 文件**的端点，由 Planner 封装带独立关键帧的 0.5–1 s 短片。复用兼容码流，只有像素时再编码，通过内联或已授权的私有上传提交。视频作为时间上下文，执行仍需要可定位的当前观测                       |

**默认适配的验收对象。** 百炼 `qwen3.8-omni-flash-realtime` 作为首个验证候选。其文档列出外部视频轨、DataChannel 文本和模型事件，也要求 Offer 保留 `m=audio` 并使用 VAD 模式。P0 在目标区域和账号验证麦克风关闭时的文字首轮、下一步触发、取消和动作输出。保留音频协商槽时仍禁止挂接未授权的麦克风。若候选只能在语音触发下工作，或无法证明动作观测关联，则更换能通过验收的 WebRTC 实时端点。用户仍可选择图片模式。产品默认实时档的发布以至少一个通过端到端验收的端点为前置条件。按 provider、endpoint、model、传输与版本记录能力结果，配置有变就重测。 [百炼 WebRTC 接入](https://help.aliyun.com/zh/model-studio/omni-realtime-webrtc-access) · [Qwen Omni Realtime](https://help.aliyun.com/zh/model-studio/realtime)

**两段编码各自协商。** 本地部署由引擎把 GPU 合成帧送入模型 PeerConnection。服务端部署先以 H.264 到 LiveKit，Worker 解码并核对帧后，再把像素送入模型 PeerConnection。优先使用实际 SDP Answer 协商并测通的 H.264 profile 与硬件编码，端点要求其他编解码器时用已验证的交集。首版服务端预算计入 Worker 解码和二次编码。只有在验证预编码输入、帧映射、独立拥塞反馈和关键帧恢复后，才可复用编码数据。连接复用不能跨任务授权和接收方。模型端点只接收自定义 Skydive 动作的定义和有限上下文，不启用额外的模型侧工具或 MCP。

**动作绑定。** 适配器保存每个响应轮次已发送的视频帧映射，按提供方可验证的关联拿到该轮实际使用的观测，再映射到本机 `frameId`、`displayEpoch` 与控制代际。如果提供的是可验证的有界观测范围，需证明该范围内的目标区域和坐标变换一致，仍按 §5 复核当前窗口与目标。发出 RTP、收到 LiveKit `frame_ready`、本机发送时间以及模型在普通文本里回显帧号都不足以作为证据。P0 用交替的合成画面验证乱序、丢帧、切屏和跨响应时不会错绑。缺少可信关联时只展示 Web Shell 建议或预览。设备端发生锁屏、接管、撤权或模型事件链路失联时立即清本机队列并切断对应上传，远端 Worker 收到撤销通知立即停发并取消模型响应，连接丢失时依靠独立短租约收束剩余的上传权限。

macOS Swift App 内嵌锁定版本、验签的 `LiveKitWebRTC.framework`（公开 XCFramework 的 macOS slice），用于设备侧 WebRTC。桌面发布到 LiveKit 时，由 LiveKit Swift SDK 的 `BufferCapturer` 投递合成缓冲，优先协商 H.264 与 VideoToolbox 硬编。Windows 用 Media Foundation H.264 MFT，把 Annex B access unit 交给 LiveKit Rust SDK（≥ 0.7.53）的预编码输入。IDR 携带 SPS/PPS，转发 SDK 的关键帧与码率反馈。硬编不可用时，仅在满足资源和延迟门槛的设备上回退软编。桌面到 LiveKit 的轨使用单空间层，关闭 simulcast，并验证无 B 帧。模型轨的参数另行协商。P3 使用固定上限与标准 WebRTC 拥塞反馈，关键帧用于解码恢复及切屏。P5 测试自适应帧率和副屏分辨率。起始预算 1080p 合成、8–15 fps、0.8–3 Mbps，编码与模型采样分离。积压时只替换尚未编码的旧帧，已编码的视频由 WebRTC 处理丢包和关键帧恢复。首次启动提示麦克风授权，麦克风默认关闭。语音流作为末期能力，需用户开启并使用经过验证的音频模型。本地模式由引擎将已授权的音频轨发给模型，服务端模式经 LiveKit 到 Worker 后送入模型音频轨。优先使用实际协商并测通的 Opus。 [LiveKit Swift 分发](https://github.com/livekit/client-sdk-swift-xcframework) · [BufferCapturer](https://docs.livekit.io/reference/client-sdk-swift/documentation/livekit/buffercapturer/) · [VideoToolbox 低时延](https://developer.apple.com/documentation/videotoolbox/encoding-video-for-low-latency-conferencing) · [LiveKit 预编码发布](https://docs.livekit.io/transport/media/pre-encoded/) · [Media Foundation H.264](https://learn.microsoft.com/en-ca/windows/win32/medfound/h-264-video-encoder)

第一段 WebRTC 的媒体与观测元数据必须精准配对。Windows 可使用 LiveKit 原生帧元数据，macOS 优先探测同等 API。若锁定 Swift SDK 版本缺公开接口，第一版在合成画布保留小型高对比帧标记区，本机写入媒体代际与帧编号，远端解码定位后裁掉该区域，使用完整性校验及有限时间、数量的 join 缓冲，与 DataChannel 同编号元数据严格匹配，禁止靠到达顺序关联。配对包仅含媒体代际、帧编号、引用与布局版本，≤ 256 B。标记不可读或缺元数据时丢弃观测。丢包后即使标记可解码，目标区仍可能由旧帧补齐。接收端须能区分可执行帧和损坏或无法判断的帧。后者仅供预览，等待新 IDR 与可验证的新观测恢复执行。若 SDK 无法提供恢复依据，视频仍可预览。需要继续操作时，使用同一会话的认证连接，按需将新图、观测编号和图像摘要作为一条消息补送，等待端到端验收后启用该降级路径。原参考的 H.264 SEI/NTP 可做分段测速验证，跨编解码与 TURN/SFU 转发验证通过才依赖它传递诊断数据。默认模式下，修复后的观测继续走同一条已授权的模型轨。第一段配对成功后，实时模型仍须完成上文的动作绑定。 [LiveKit 帧元数据及 SDK 支持](https://docs.livekit.io/transport/media/frame-metadata/)

**背压**。每块屏幕仅保留最新采集缓冲，GPU 上缩放和拼接，CPU 仅按需读回合成图或 ROI。每个模型会话最多一个在途决策和一个待处理最新观测，媒体投递独立限流，控制或显示器代际改变立即取消。服务端为订阅者、配对缓冲、模型并发和等待时间设有界额度，超额拒绝新会话。先降低副屏质量和模型采样频率，保护主屏小字可读性和抢控。

### 采集、传输与模型推理的性能策略

| 链路                     | 选型                                                               | 代价与切换条件                                                                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 同机引擎到本机 Planner   | 默认只经 IPC 传信令、观测引用、AX 和模型事件。图片模式传选帧或 ROI | 默认视频从引擎发向模型，避免大图跨本机 IPC。图片模式比较复制和读回成本                                                                                                                     |
| 桌面到服务端 Planner     | 频繁观察时，本机一次低延迟硬编 H.264，经 WebRTC 连续传输           | 帧间预测降低静止区域的传输量；编码、解码、首个关键帧与丢包恢复都有成本。解码完整性无法确认时，等待关键帧恢复或经同一授权会话向 Worker 补送新图。测量两种路径在同等可读性下的实际字节和延迟 |
| Planner 到图片或文件接口 | 仅在显式兼容或实验模式使用有界选帧、ROI 或短片                     | 分别统计图像 API 字节、视觉 token、切片与抽帧成本                                                                                                                                          |
| 视频发送端到实时模型     | 默认走独立实时模型轨。按端点支持的尺寸和帧率限额投递               | 记录发送和实际采样帧率、模型动作的观测年龄、视觉 token 和转码开销。连续流的码率与模型视觉成本分别验证                                                                                      |

选择远端媒体路径时，先按实际观测频率估算整图上行，再与实测 RTC 码率对照。例如同等可读性的 JPEG 平均 150 KiB 时，每秒 1 张约 1.23 Mbps，每秒 10 张约 12.3 Mbps。一个 1.5 Mbps 的 H.264 流更适合后一种负载。实际选择还要计入首帧、恢复、协议开销和硬编可用性。

1. **移除逐步取图的串行往返**。授权后复用同一采集流。动作发生前，最新画面和 AX 已在采集；动作送出后，复用该流等待反馈。按本机确认的可见变化触发新观察，重点覆盖切屏、窗口变化、目标区域和动作后的局部变化。空闲时降低模型采样率，P5 再调媒体采集帧率。积压时只替换尚未编码的缓冲，保留解码所需参考帧。如需用低频图片对照性能，在用户显式确认的图片模式内测试。
2. **缩短请求而保留定位能力**。默认实时模式使用已协商的视频轨，并通过模型事件提交精简任务摘要和 AX。图片模式提交一份新鲜画面及其 AX 上下文，以变化检测控制采样，按需使用原尺度 ROI 并携带坐标变换。长任务只保留紧凑状态摘要、相关 AX 和动作回执。选帧、编码和模型请求各自限流，每会话一在途、一候选。复用到 provider 的传输连接，支持时使用稳定文本前缀缓存。逐帧特征复用属于经验证的实时端点能力。
3. **缩短模型输出到执行的等待**。按现有受限动作流逐条验证完整且可落地的 `ready`；单条动作无需等待后续文字。保留与实际模型观测绑定的引用、本机焦点/权限/租约复核、SQLite 写入及人工接管。遇到 UI 不确定就再观察；已下发但效果未知的动作走现有对账。
4. **把可验证的重复观察留在本机**。P5 可在既定任务里评估由模型一次提出、逐个执行的极短确定性流程，例如在已经确认的普通编辑器控件聚焦后写入草稿。后续每步仅在本机新观测证实上一步预期效果、当前目标与已批准操作仍匹配时执行。仅限显式准入的普通生产力动作，不扩展应用范围。状态变化、人工接管或效果未知时截断并重规划。分开记录模型直接基于画面的操作与本机条件步，禁止把旧坐标改绑到新帧。

## 8. 分阶段交付与验收

每阶段以独立小 PR 交付，先合可测试的契约与组件，再打开产品入口。各平台 release gate 通过才面向该平台发布。

| 阶段                    | 复用与改造                                                                  | 新建与运行时依赖                                                                                     | 必须通过                                                                                                                                                                          |
| ----------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0 可行性               | 对照 CUA/Live Host 用例及现有模型选路                                       | 两端签名样机、动作后端对比、双链路 WebRTC/H.264 探针                                                 | 确定动作后端，固化同步截图基线。验证权属、对齐、撤权、抢控与输入崩溃。对真实候选验证 SDP 编码、麦克风关闭时的连续文字决策、动作输出与实际观测关联。端点失败则继续验证其他实时端点 |
| P1 Mac 本地闭环         | 复用 Tauri、Web Shell、模型路由及 P0 动作后端                               | Swift 引擎、GPU 拼屏、SQLite、IPC、实时模型适配。默认只建本机到模型的 WebRTC。兼容图片模式为独立选项 | 真机跑通未启用时零采集、实时轨首个文字任务、模型动作和结果回执。验证切屏、过期结果、抢控、停止即停发。图片模式另测本地离线和安全切换                                              |
| P2 Mac 浮层、标注与热键 | 移植 Live Host 的权限、快捷键冲突和窗口几何行为，用 CUA/Host 覆盖层用例验证 | 窗口跟随与三点吸附、Metal InkTracking、32 CanvasWindow，用户可选启用热键 Helper                      | 改 DPI、旋转、跨屏、遮挡、同名窗口与窗体销毁重建。第 33 个请求拒绝。标注可读且不进模型帧、不抢焦点。热键只唤起或停止                                                              |
| P3 服务端               | 复用 P1 协议、SQLite 和模型事件适配                                         | 网关、待机房间、LiveKit/H.264、Planner Worker、模型 WebRTC 二次发布与按需 TURN                       | 验证真实弱网、ICE/TURN、冷建连、授权前零媒体、收帧与模型动作双段配对、租约失效即终止，以及真实实时端点闭环                                                                        |
| P4 Windows 同等能力     | 复用两种部署的协议、状态与 CUA Windows 用例                                 | Windows 签名引擎、WGC/DirectComposition、Media Foundation、UIA 与平台 WebRTC 发送端                  | 真机验证混合 DPI、UAC、锁屏、窗口跟随、Ink 和抢控，以及本地直发和服务端转发两条实时模型路径                                                                                       |
| P5 性能、语音与文件模式 | 移植 Live Host 的音频设备、静音及代际语义                                   | 自适应帧率与画质、待机调优、可验证条件步、用户授权的原生语音及视频文件能力                           | 单独度量语音和短片的权限、延迟及成本。用不同媒体对照验证 10 倍性能目标，测试已编码数据复用，达到门槛才开启对应增强                                                                |

**安全验收**覆盖伪造 UI/IPC 启动、旧会话或重复命令、AX 基线丢失、审批等待期间窗口和授权变化、模型从画面或笔记接收指令、锁屏/权限被撤、焦点掉进密码框、进程崩溃及断网。将共享范围作为媒体和执行两侧的验收条件。对共享的显示器提示其可见内容会出站，原生安全界面或监控不可用时暂停。默认无云端历史物化、无原始媒体持久化。服务与外部模型为分别披露的信任边界，部署方需验证上游保留策略。

### 10 倍提速目标与实测

**主指标**为授权、连接就绪后的 **See-to-Click P95**。用测试应用中规定的界面变化时刻作为起点，以正确动作通过本机校验并投递为终点。另测实际 UI 生效、完整任务成功率和总时间。10 倍要求在同一组任务和同一模型配置下保持同等小字可读性，任务成功率至少持平，并满足 `P95_baseline / P95_Skydive ≥ 10`。单独报告首次动作冷启动和弱网结果。预热改善冷启动，不计作稳态 10 倍。拒绝、超时、误点和未完成按尝试记入结果，避免只统计最快成功样本。

| 可归因的对照                                | 需要回答的问题                                                                                          |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| 同步截图 → 完整图送模型 → 执行 → 再取状态   | 复现旧 Computer Use 逐步取图的真实基线，沿用现有截图、执行和模型配置                                    |
| 持续采集 + 本机 IPC 选帧                    | 采集重叠、变化触发和 ROI 节省了多少临界路径                                                             |
| 同一端点下按需 JPEG／H.264，分别直连与 TURN | 在同等画面可读性下，本机硬编的字节与延迟收益是否覆盖编解码和恢复代价                                    |
| 冷入房／只预热 HTTPS／待机房间复用          | 分别测打开入口、确认授权、提交首任务到握手、首个可用帧及首次动作。记录待机成本、使用率和失败回退率      |
| 图片、短片、实时端点或有界条件步            | 独立测模型首个可执行动作、每成功动作的视觉 token、模型 API 字节和正确率。使用不同模型或条件步时单列结果 |

初始实验分配一个 **200 ms** 的温态预算示例，其中界面变化到 Planner 收到可用观测 **65 ms**，模型请求到首条完整动作 **100 ms**，下行加本机持久化与校验、投递 **35 ms**。这是用于筛选瓶颈的预算。若对照的墙钟 P95 实测为 2 s，则达到 200 ms 才等于 10 倍。各阶段百分位不相加，最终以同一时钟的端到端记录核验。若同模型优化后的必需推理本身 P95 为 450 ms，2 s 基线的加速上界约为 4.4 倍。此时继续测 P5 的实时端点调优或可验证的条件步，对照准确率和成本后单列结果。只有端到端指标达标，才能宣称该场景达到 10 倍。

固定模型、任务、显示器、机型和网络条件，在每个对照收集至少 30 个独立任务、200 次有明确目标的动作尝试。覆盖静止小字、滚动、跨屏、双 4K、AX 高频切换，含直连、40 ms RTT、TURN 与弱网。记录 P50/P95/P99、首 token、首完整动作、真实 Observation Age、每成功动作的输入字节和视觉 token、CPU/GPU、队列等候、读回和转码开销。用本机单调时钟按 `frameId` 测跨主机带回执时延。先通过已有的本机抢控 P95 ≤ 50 ms、合成到本地 Planner P95 ≤ 60 ms、40 ms RTT 下采集到服务端首段收帧回执 P95 ≤ 200 ms。P3 原有弱网门槛继续测 1% 随机包丢失时 95% 帧在 500 ms 内通过配对/完整性检查、切屏到首可用帧 P95 ≤ 1 s、连续 1 s 无可用帧暂停注入。首段收帧与模型端首个有效动作分别计时。P0 固化基线，P1/P3/Windows P4 重测，P5 给出达成矩阵。

### 三轮独立审计记录

| 轮次              | 检查范围                                      | 已纳入 RFC 的修订                                                                                            |
| ----------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 1. 正向审计       | 从用户要求检查仓库接入点、平台 API 和阶段验收 | 分开整屏共享与应用操作权限，明确 Windows 的 Media Foundation 到 LiveKit 预编码路径，增加跨事件输入的崩溃测试 |
| 2. 反向与安全审计 | 从断线、抢控、许可变化和崩溃倒查失败路径      | 对具体控件和操作做本机准入，未通过崩溃测试的输入原语保持关闭，补齐服务端租约撤销与 SQLite 未决动作恢复       |
| 3. 性能与回归审计 | 复查第二轮阻塞，评估视频、采样、队列与持久化  | 分开验证帧编号关联与目标区完整性，限制帧元数据和模型并发，按本机单调时钟测量带回执的延迟                     |

同一个独立子代理完成三轮文档审计。真实平台、模型和网络条件下的执行结果由 P0–P5 验收。
