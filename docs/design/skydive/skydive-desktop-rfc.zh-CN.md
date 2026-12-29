# RFC：Qwen Code Skydive 桌面协作

[English](skydive-desktop-rfc.md) | [简体中文](skydive-desktop-rfc.zh-CN.md)

状态：提案，2026-12-24 核对公开接口。仓库基线：`7fcb9bc0c8f3`，本次对照 `3d6b07694b`。Skydive 是工作名。本文讨论 Qwen Code 的实现，ChatGPT Skydive 是对照产品。

## 1. 用户体验与设计依据

用户在 **Qwen Code 桌面版 Web Shell** 点击 **Skydive**，在 Qwen 模型设置中配置支持 WebRTC 实时视频轨的多模态模型，分别确认要共享的整块显示器、可操作的应用、实时视频及其接收方，再启动任务。共享屏幕上的可见内容都会进入画面，应用白名单单独限制键鼠、AX 与窗口标注。比如用户要求「在第二块屏幕上圈出文档的导出按钮」，Skydive 先把副屏提升为高清、结合可访问性树找到控件，再用 `ink` 画一个随文档窗口移动的框。用户动鼠标可接管，点 **继续** 后，模型从新观测和已执行记录接着做。点击 **停止**、关窗口或退出桌面宿主即撤销会话。启动时始终关闭，普通 Web Shell、LAN/手机入口和通用 Agent 工具均无启动权限。

入口提示、首启授权、悬浮条三点吸附、跨屏跟随与箭头/文本的交互细节见 [Skydive 交互设计 RFC](skydive-interaction-rfc.zh-CN.md)。

### 接入百炼能否达到 ChatGPT Skydive 的效果？

**百炼公开接口支持所需的媒体传输，尚无实测证据支持同等桌面操作效果。** 首个候选 `qwen3.8-omni-flash-realtime` 能接收实时音视频并返回文本或语音。P0 先做只读和动作模拟。默认产品方案仍要求实时视频、可用的文字任务和可核验的动作依据。若百炼无法提供可信的观测关联，实时会话只在 Web Shell 给建议和预览，用户可另行确认图片模式。以下判断按端点、版本和部署方式分别验收。

| 维度                   | 已有依据                                                                                  | 可证伪的判断与发布条件                                                                                                   |
| ---------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 视听传输               | 百炼允许外部视频上行、音频双向和事件通道                                                  | 能复用桌面采集与麦克风。实际 Answer 拒绝所需方向、编解码不通或收不到测试画面时，该组合不可用                             |
| 边说边做               | OpenAI 描述用户还在说话时即可开始首步。百炼公开 VAD 时序在语音结束后触发响应              | 基线按说完再做设计。连续发声且无中间切轮时，正确提议早于语音结束才支持提前决策。要验证边说边做，还需测实际动作生效时间   |
| 连续看屏与纠错         | OpenAI 描述操作中持续感知。百炼公开视频轨与抽帧规则                                       | 固定同一响应，随机改变目标，检验模型能否在动作生成期间改选目标。只在新一轮识别到变化，按逐轮能力报告                     |
| 文字与动作             | 百炼列出文本、函数调用与增量事件                                                          | 麦克风关闭时要求首轮和连续两次反馈均能驱动决策。函数参数完整、响应有效、观测可核验才放行。任何一项缺失均阻断对应执行路径 |
| 抢控、安全、标注与记忆 | OpenAI 披露用户优先、操作前复核及叠加标注。Qwen Code 已有窗口快照、设备管理与本地记忆基础 | 可由本机实现抢控、Ink 与续接。旧动作越过抢控、危险动作误放行、标注错窗、重连重复注入，任一出现即阻断相应能力             |
| 速度、准确率与成本     | OpenAI 报告特定基准上的结果。百炼给出计量规则                                             | 以 §8 同任务实测为准。没有可比的 ChatGPT 样本时，只能报告 Qwen Code 内部的收益和成本                                     |

**官方披露。** OpenAI 以同一 GPT-6.1 Terra 在原 ChatGPT Computer Use Fast 档为参照，报告看到新信息到点击的响应速度在 Skydive Default／Fastest 档分别提升 17×／26×。OSWorld 2.1 的任务耗时约从 11 分钟降至 2 分钟，准确率相近。两组数字的计时对象不同。第三方转述沿用这些条件，不能推算本项目的 P95 或归因到某个编码器。OpenAI 还披露操作期间的实时桌面视频和模型侧流式音频 token。系统卡描述模型侧安全指令、快速检查与风险升级复核。Qwen Code 的本机准入和人审另行验证。[OpenAI 发布页](https://openai.com/index/meet-skydive/) · [系统卡附录解读](chatgpt-skydive-system-card.md) · [百炼模型说明](https://help.aliyun.com/zh/model-studio/qwen3-8-omni-flash-realtime)

**第三方调研。** Skydive 助手在用户的浏览器中阅读了三篇知乎原文，随后将其中的观点转述给本次 RFC 修订者。修订者直接抓取这三篇原文时均收到 HTTP 403。下列第三方观点依据该转述整理，并与仓库笔记及可访问的同题文章交叉核对。转载与原文的对应关系待确认。

- 第一篇启发把采集、传输、推理和本机反馈重叠，并用精简动作流降低等待。服务端动态 KV 注入、视觉特征跨帧复用及提速分摊属于推断。§8 只测外部可观察的行为。[知乎 1](https://zhuanlan.zhihu.com/p/2116253018836448549) · [分析 1](skydive-analysis-1.md) · [分析 2](skydive-analysis-2.md)
- 第二篇的客户端观察可用于设计时间戳关联、旧帧拒绝、抢控、标注与任务记忆。安装包中存在框架、事件或数据库表只能说明该版本具备相应代码。实际协商、服务端调度和保留行为需要独立证据。[知乎 2](https://zhuanlan.zhihu.com/p/2117265777585808755) · [分析 3](skydive-analysis-3.md) · [客户端分析文摘](https://digest.hustwj.com/articles/Codex%20%E9%87%8C%E7%9A%84%20Skydive%20%E6%98%AF%E5%A6%82%E4%BD%95%E5%AE%9E%E7%8E%B0%E6%A1%8C%E9%9D%A2%E7%AB%AF%20Computer%20Use%20%E7%9A%84) · [同题文章](https://jishuzhan.net/article/2135260239058014210)
- 第三篇的 Astra 测试可启发声音与画面联合识别的用例。对 Astra 和 Terra 分工的猜测缺少架构证据，产品对照采用官方披露的 GPT-6.1 Terra。[知乎 3](https://zhuanlan.zhihu.com/p/2116318553465004364) · [虎嗅同题测试](https://www.huxiu.com/article/4913797.html)

| 当前仓库                                                                                                                                                                                   | 本 RFC 的接入点                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Desktop](../../../packages/desktop/README.md) 用 Tauri 2 启动独立的 `qwen serve`，在回环地址加载 Web Shell。[原生入口](../../../packages/desktop/src-tauri/src/main.rs) 已有来源检查      | 在 Web Shell 增加按钮、状态和任务面板。Tauri 管理原生引擎、启动确认和私有通道。沿用 `require_runtime_origin`，增加当前受管 daemon 精确 origin、窗口和导航代际校验                                                                                                                             |
| [CUA Driver](../../../packages/cua-driver/README.md) 已有 macOS/Windows 运行时、嵌入式授权、快照令牌和动作结果                                                                             | 复用语义快照及结果的设计与测试样例。第一版执行器由 Skydive 原生引擎唯一持有，避免两个执行器同时注入                                                                                                                                                                                           |
| [Live Host](../../../packages/live-host/README.md) 与 [Qwen Live](../../../packages/qwen-live/README.md) 具备独立的语音和本地记忆链路                                                      | 借鉴采集、取消、SQLite 模式。Skydive 由桌面 Host 生命周期管理，拥有独立会话与数据库                                                                                                                                                                                                           |
| [模型能力](../../../packages/core/src/models/types.ts) 有 `capabilities.vision`。[Chat 适配](../../../packages/core/src/core/openaiContentGenerator/converter.ts) 已覆盖图片和部分视频文件 | 复用 [createRuntimeContentGeneratorView](../../../packages/core/src/models/content-generator-config.ts) 的受信任工作区选路和凭据解析。默认 WebRTC 需要独立的实时适配；图片模式复用 Chat。启动时冻结 provider、endpoint、model 和凭据引用，路由或信任改变即结束。Qwen 模型设置仍是唯一选择入口 |
| [Qwen Live 会话](../../../packages/qwen-live/src/realtime/realtime-session.ts) 使用 WebSocket，已处理语音起止、函数参数、取消和迟到事件                                                    | 复用事件处理和音频代际测试。新建 WebRTC 适配，分别接收 RTP 媒体与 DataChannel 事件。按 `provider + endpoint + model + 协议 + 版本` 记录能力，`capabilities.vision` 仅用于初筛                                                                                                                 |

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
    Win["Windows Rust / UIA / DirectComposition / WebRTC-rs<br/>packages/desktop/skydive/windows/"]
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
    Remote["服务端 Planner Worker<br/>订阅 / 解码 / 帧配对 / 模型 PeerConnection"]
    Gateway -->|"授权创建房间"| RTC
    Gateway -->|"分配任务租约"| Remote
    RTC <-->|"媒体订阅 / DataChannel"| Remote
  end
  Host -->|"远端模式 · HTTPS 会话申请"| Gateway
  Engine <-->|"远端模式 · H.264 / DataChannel"| RTC
  Model["百炼 Qwen-Omni-Realtime · 候选端点"]
  Engine <-->|"本地 · 视频上行 / 可选双向音频 / 模型 DataChannel"| Model
  Local <-->|"本地 · HTTPS Offer / Answer，服务侧鉴权"| Model
  Remote <-->|"服务端 · HTTPS SDP + 独立 WebRTC 媒体与事件"| Model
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
| 语音                        | Live Host 的设备、静音、音频代际与过期输出用例                                                     | 移植音频设备生命周期、自检与重采样语义，保留独立语音授权                                                   | P0 用授权的合成音频探测 VAD，P5 接入真实麦克风和播放。未授权时麦克风不进入媒体链路        |
| macOS 和 Windows            | CUA 的两端测试应用、签名及平台兼容性证据                                                           | 每平台独立验收 CUA 的可用原语、权限、显示器/应用兼容性                                                     | 两个 Skydive 平台模块各自打包和验收，共享动作及复用边界                                   |

### 运行时依赖与执行器选择

| 依赖范围             | 固定组成与条件                                                                                                                                                                                                                     |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 两种部署必需         | Qwen Desktop／Web Shell、受管 `qwen serve`、当前平台签名引擎及 OS 能力、进程内 SQLite。默认模式还需要一个已配置并通过验收的实时模型端点和发送端 WebRTC SDK。macOS 使用内嵌的 `LiveKitWebRTC.framework`，Windows 使用原生 WebRTC 库 |
| 本地模式必需         | 本机 Planner、私有 IPC。默认模式由引擎持有模型 PeerConnection，由 Planner 代理 HTTPS 信令和受控模型事件。本机受管服务承担 AppServer 职责。只在需要集中保管凭据时另设信令网关                                                       |
| 服务端模式必需       | HTTPS 会话网关、LiveKit SFU、设备和 Worker 的 WebRTC SDK、H.264 编解码、服务端 Planner。默认模式的 Worker 还要建立独立的模型 PeerConnection。设备端复用平台媒体依赖，需要中继时部署 TURN                                           |
| 可选运行时           | 热键 Helper、通过验证的进程内 CUA SDK/C ABI、独立输入清理 watchdog、图片模式的 Chat provider 及经验证的语音适配                                                                                                                    |
| 源码、契约或测试参考 | CUA Driver 的契约和测试、Live Host 的交互/设备参考、`qwen-live` 的 SQLite 记忆设计。Skydive 启动流程无需 Live Host、`qwen-live` 或 CUA Driver daemon/MCP                                                                           |

P0 在两端分别判定基础动作后端。CUA Driver 的运行时复用限定在引擎进程内。使用快照或动作原语前，要验证原语使用公开平台接口、同一窗口身份、原生应用授权归属、动作前即时重查租约、人工接管后无后续注入，以及停止／撤权时的资源清理。当前 C ABI 提供会话和取消接口，能否在实际 OS 投递前阻止过期动作由 P0 验证。某平台动作后端通过后，再在该平台构建中装载 SDK，仍由 Skydive 负责准入和串行仲裁。未通过的平台采用最小原生实现，只交付通过同样测试的受限动作。每次会话只选定一个动作后端，投递后效果未确认时重新观察，避免换后端补发。 [CUA SDK 与 C ABI](../../../packages/cua-driver/rust/include/cua_driver_abi.h) · [Live Host 实现](../../../packages/live-host/src/main/index.ts)

| 模块位置                                                    | 责任                                                                                     |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `packages/web-shell/client/components/composer/` · 现有目录 | 增加工具区入口、提示和状态，限制在受管桌面 WebView                                       |
| `packages/desktop/src-tauri/src/skydive.rs` · 拟建          | 原生确认、引擎验签启动、IPC 与停止                                                       |
| `packages/desktop/skydive/macos/` · 拟建                    | Swift App、AppKit 悬浮条、ScreenCaptureKit、多屏 AX、Metal、LiveKitWebRTC 与热键 Helper  |
| `packages/desktop/skydive/windows/` · 拟建                  | Rust/Win32 引擎、WGC、UIA、DirectComposition、Media Foundation 与热键 Helper             |
| `packages/serve/src/skydive/` · 拟建                        | 本机 Planner、受信任模型选路、HTTPS 信令、模型事件和私有观测通道                         |
| `packages/skydive-service/`                                 | 可选部署的会话网关及首帧 Worker。LiveKit 独立运行。后续接入 Planner 和模型 WebRTC 适配器 |

| 部署                   | 桌面到 Planner                                                                              | 默认模型媒体路径                                                                                         | 凭据与状态                                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| **本地独立部署，默认** | 私有 IPC 交换 SDP、事件、AX、观测引用及回执                                                 | 引擎持有模型连接并发送 GPU 合成画面，代理 DataChannel 给本机 Planner。省去房间和服务端转码               | 受管 `qwen serve` 用用户配置的凭据交换 SDP。SQLite 在本机                                                                  |
| **服务端部署**         | 原生引擎向自部署 LiveKit 发布 H.264，Worker 订阅、解码、配对，房间 DataChannel 传控制与回执 | Worker 建立第二条 PeerConnection，重新发布已核验的画面。可集中管理模型接入，增加一跳传输、转码和信任边界 | 网关校验账号、设备、模型映射与租约，Worker 使用服务侧凭据。桌面凭据留在本机，服务只缓存本次会话所需上下文，SQLite 仍在设备 |

**默认模型档**是通过 §7 与 §8 验收的「WebRTC 实时视频 + 文本任务 + 可验证动作输出」多模态模型。Qwen 模型设置先展示符合条件的已配置模型，保留用户对实际端点和模型的选择权。缺少可用实时配置时引导配置，或让用户显式选择图片模式并确认其接收方。本地图片模式用同机 IPC 送图，本地模型端点可离线使用。发生断连或能力校验失败时暂停，切换模式、模型或接收方要重新确认。启动确认分别列明会收到持续屏幕内容的模型端点、服务端模式下的自部署服务，以及可外发的 AX 和语音范围。

采集、输入执行、标注、OS 权限和持久状态都在被操作设备。Planner 解析提议，引擎按授权、目标和观测代际检查后执行。模型与原生执行器之间没有直接调用接口。

## 3. 宿主、热键与会话建立

开发版已有由 Qwen Desktop 管理的独立热键 Helper。它通过继承的私有管道发送入口或停止事件，作用域为桌面进程的生命周期。发布版的登录自启和 macOS XPC 注册沿用下文设计。 [交互 RFC §12](skydive-interaction-rfc.zh-CN.md#12-macos-与-windows-开发版热键)

- **桌面入口**通过新增的 desktop-only Tauri capability 发起启动意图。一次性申请绑定受信任主 frame、`runtimeId`、workspace、origin、`navigationEpoch` 和授权清单，确认时二次核对，导航或工作区改变即作废。Host 要求受信任原生确认窗口展示屏幕、应用、模型和目的地，用户确认后才启动采集。Host 通过启动时新建的私有继承通道给受管 daemon 提供桌面能力，与 [runtime.rs](../../../packages/desktop/src-tauri/src/runtime.rs) 的 stdout/stderr 日志通道独立。常规 HTTP/RPC、LAN 及共享 workspace 令牌无法访问。原生引擎的 UDS / Windows named pipe 仅开放给当前用户，使用 OS 对等身份验证与 Host 传递的一次性启动随机值。仅向指定子进程通过继承端点交付随机值，Host、Planner 和 Helper 分别持有会话管理、动作提议和唤起/停止的接口。任一受管组件失联或被替换时撤销租约。密码输入、权限配置与确认界面由用户在 OS/原生 UI 处理。
- **macOS** 的 Swift `Skydive.app` 随桌面安装发布签名和公证包，经 Host 校验发布签名与协议版本后启动，持有屏录、AX 和输入监听许可。可选沙箱热键 Helper 通过 `SMAppService` 注册用户级 LaunchAgent，经受信任的 XPC 对端只唤起桌面入口或触发停止。**Windows** 使用同等职责的签名用户态助手与 `RegisterHotKey`，自启仅在用户启用后注册。快捷键冲突时请用户改键。热键唤起后仍需在桌面点击启用，退出或更新先停止会话，释放输入，再替换签名组件。 [Apple SMAppService](https://developer.apple.com/documentation/servicemanagement/smappservice)
- **远端会话**由 HTTPS bootstrap 返回短时、单房间、限定角色的 LiveKit 访问票据，这一段媒体只发给明确披露的 LiveKit 服务和该任务 Planner。Planner 仅在任务授权后向另行披露的模型端点发布模型轨。设备显式开启 `canPublish` 和 `canPublishData`，用 `canPublishSources` 限定已授权的 `screen_share` 和可选 `microphone`，默认关闭 `canSubscribe`。Worker 开启 `canSubscribe` 和 `canPublishData`，只订阅已核验的设备轨道。仅为已明确同意播放的新租约授予 Worker 音频发布和设备订阅权限。两方都无房间管理和录制权限。按标准 LiveKit 信令建连，客户端核对 `sessionId`、会话代际、预期对端和 `stateRevision`，授权确认且校验成功才发布内容。P3 支持在首条任务前准备信令及无媒体房间，具体边界见下节。房间控制走定向可靠消息，应用层每包 ≤ 8 KiB，大消息走单独的有界传输。逐帧配对采用不重传的小包，AX 全量与任务快照单独限流，控制与心跳按独立队列优先处理。控制心跳丢失、队列超时或断线即本机暂停。停止时设备先停采集、清队列并离开房间，服务端撤销任务租约、取消模型请求并回收房间。旧房间的业务代际只用一次，服务端停止续签和任务订阅。客户端失联时由服务端租约独立到期，回收任务与模型连接。短时票据的过期只用于限制加入窗口，恢复需用新会话代际并重新验证权限。 [LiveKit 权限与票据](https://docs.livekit.io/frontends/reference/tokens-grants/) · [LiveKit 数据包](https://docs.livekit.io/transport/data/packets/)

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
  D <-->|"本地模式 · HTTPS SDP / 服务端鉴权"| Model
  W <-->|"服务端模式 · HTTPS SDP / 独立 WebRTC 媒体与事件"| Model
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
    participant P as 远端 Planner Worker
    participant M as 百炼实时端点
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
    E->>P: 经房间控制通道确认任务启动和当前租约
    par 桌面到 Worker
        E->>G: 发布 H.264 关键帧和观测元数据
        G->>P: 房间媒体和定向数据
        P-->>E: frame_ready(frameId)
    and Worker 到模型
        P->>M: HTTPS POST Offer SDP，服务侧鉴权
        M-->>P: HTTP 200 纯 Answer SDP
        P<<->>M: 连接与 DataChannel 就绪，完成会话配置
    end
    P->>M: 按授权挂轨，语音模式先发音频再发视频
    M-->>P: 模型事件和候选动作
    P-->>E: 房间控制通道转发提议，执行器独立复核
```

1. **信令准备**。只有在用户打开 Skydive 并选定已登记的远端后，可对网关做 DNS、TLS 和 HTTPS 连接预热。客户端 SDK 对待测版本的额外准备能力按 P0 实测接入。桌面应用启动、普通聊天和本地部署的链路均不预连。
2. **房间就绪**。最终授权后，在浮条等待第一条任务的时间里开始 `Room.connect`。房间使用短时票据，Worker 待机时只处理就绪控制消息。定向 DataChannel 的往返探针校验仍有效的会话代际和预期对端，探针成功才算控制路径就绪。媒体尚未发布。采屏、麦克风、AX、任务文字和模型请求在首条任务启动之前保持关闭。
3. **首次发布**。开始首条任务时，优先复用绑定当前 `runtimeId`、workspace、模型、目标服务、授权范围和会话代际的待机房间。若连接仍在进行，使用同一连接尝试。引擎核对授权后启动采集与发布，发送切换后的首个可独立解码关键帧。统计发布到 `frame_ready(frameId)` 的剩余时延。媒体订阅与编码初始化可能仍需协商，时延计入冷／热路径比较。
4. **回退与释放**。每次启用最多一个待机房间，待机上限初定 30 s。取消、超时、授权或目标变化时关闭旧连接并回收 Worker 租约。若用户已开始任务且授权仍匹配，准备失败时先结束旧尝试，再用新票据和新代际冷建连。首帧已确认且模型决策与 §7 的有效观测绑定后才开启输入闸门。

### P3 服务端首段验证

`packages/skydive-service` 提供独立的 Node.js 网关和房间 Worker，两者与 LiveKit 分开运行。开发验收只使用合成 H.264 画面。网关使用 LiveKit 服务端 SDK 管理房间，Worker 用 Node RTC SDK 解码首帧。双方凭据独立，只有网关持有 LiveKit 签发密钥。一个网关实例支持一个已登记设备和一个活动租约。生产接入前需绑定账号与工作区。 [服务启动与验收](../../../packages/skydive-service/README.md) · [LiveKit 票据](https://docs.livekit.io/frontends/reference/tokens-grants/)

```mermaid
sequenceDiagram
    participant D as 设备测试端
    participant G as 会话网关
    participant S as LiveKit SFU
    participant W as 房间 Worker
    D->>G: 创建租约
    G->>S: 创建最多两人的房间
    G-->>D: 禁止发布的设备票据
    W->>G: 领取同一租约的 Worker 票据
    D->>S: 仅以控制消息入房
    W->>S: 入房，关闭自动订阅
    D->>W: 经 SFU 发定向就绪 RPC
    W->>G: 上报已核验的就绪随机值
    W-->>D: 经 SFU 返回同一值
    D->>G: 显式启动
    G->>S: 只开放设备屏幕轨的发布权限
    D->>S: 发布合成 H.264 屏幕轨
    W->>S: 核对租约后订阅并解码首帧
    W-->>D: 仅回传尺寸和租约标识
    D->>G: 停止，或等待租约独立到期
    G->>S: 删除房间
```

待机租约上限 30 秒，设备和 Worker 的加入窗口分别最多 15 秒。设备续租和 Worker 心跳独立，Worker 连续五秒未续报会回收房间。就绪时绑定设备的 LiveKit 参与者 SID，Worker 只订阅这个参与者的屏幕轨。进入发布状态后五秒内没有取得首帧也会撤销。Stop 在 Start 更新 SFU 权限期间仍会记下撤销意图。网关重启时回收自己带标记的旧房间，独立的 LiveKit 部署关闭自动建房，防止旧票据重新创建已删除的房间。首帧回执只验证测试端到 Worker 的传输和解码。原生客户端入房和逐帧观测配对继续走本 RFC 的阶段验收。 [房间管理 API](https://docs.livekit.io/reference/other/roomservice-api/)

### P3 独立模型连接开发验证

启用模型路线时，服务端在网关、LiveKit SFU 和房间 Worker 外增加一个按租约启动的 aiortc/PyAV 传输子进程。网关披露模型 HTTPS 目的地，设备启动时回传该地址，Worker 再与部署配置核对。Worker 收到合法首帧才交换模型 SDP。子进程在模型确认前保留空的发送轨，协商 H.264 packetization mode 1、最低 Level 3.1，输出最高 720p、每秒八帧。音频保持 inactive。文字仅作为预览回传。Node 到 Python 的管道限一个在途写入，Python 保留一个最新候选。LiveKit SDK 内部解码队列和逐动作观测配对仍需验收。 [交互 RFC §32](skydive-interaction-rfc.zh-CN.md#32-worker-到模型的第二条连接) · [aiortc API](https://aiortc.readthedocs.io/en/latest/api.html)

### P3 桌面设备发布

Qwen Desktop 通过现有工作区校验和原生进程 IPC 打开 macOS Swift 或 Windows x64 Rust 引擎。在开发版或可安装验收版选择已登记的 **Live via room** 后，原生引擎在独立共享确认通过时启动设备发布进程。发布进程是设备侧可选运行时，依赖 Node.js 22 和对应平台的 LiveKit RTC Node 原生绑定，验收包将二者一同部署。原生引擎通过私有管道一次交付一个限频原始画面，发布进程申请屏幕轨授权并经 LiveKit 发送 H.264。模型密钥和第二跳 aiortc/PyAV 由服务端管理。SQLite 留在设备侧。房间的首帧解码回执用于显示共享状态，两端真机采集和逐动作观测绑定分别验收。 [交互 RFC §33](skydive-interaction-rfc.zh-CN.md#33-macos-与-windows-连接服务端房间)

当前开发版的第一跳使用 RTC Node 编码器。§7 的平台硬件编码与预编码发布是性能目标。P3 需要分别测量两端新增的管道复制、协商后的编码参数和编码时延。

```mermaid
flowchart LR
    Desktop[Qwen Desktop / Web Shell] -->|工作区校验和本机 IPC| Native[macOS Swift 或 Windows Rust 引擎]
    Native -->|私有管道，批准后的窗口或拼接画面| Publisher[设备发布进程]
    Native -->|工作区任务状态| SQLite[(本机 SQLite)]
    Publisher -->|设备令牌和短租约| Gateway[会话网关]
    Publisher -->|H.264 屏幕轨和定向观测元数据| SFU[LiveKit SFU]
    SFU -->|H.264 订阅| Worker[房间 Worker 与解码器]
    Worker -->|独立 WebRTC| Omni[百炼多模态模型]
    Worker -->|房间定向回执和文字| SFU
    SFU --> Publisher
    Publisher -->|私有管道| Native
```

### P5 服务端语音上行开发验证

语音能力由网关与 Worker 分别配置。设备在启动授权时显式申请麦克风，网关才将 SFU 发布源从屏幕扩展到麦克风。Worker 按当前租约、设备参与者与音轨 SID 检查开启和关闭事件。模型连接在首帧配对后协商独立的 `sendonly` Opus 轨，核对 `recvonly` Answer 和同一模型会话的 `session.updated`，随后通知设备可开启麦克风。默认视频租约沿用 `inactive` 音频媒体段。[交互 RFC §35](skydive-interaction-rfc.zh-CN.md#35-服务端麦克风上行开发验证) · [百炼 WebRTC 接入](https://help.aliyun.com/zh/model-studio/omni-realtime-webrtc-access)

macOS Swift 引擎与 Windows Rust 引擎在当前会话显式授权并得到音轨订阅回执后，才启动本机麦克风。引擎通过私有管道发送带录音代际的 48 kHz 单声道 PCM。设备发布进程和房间 Worker 之间走 Opus RTP。Worker 解码成 48 kHz 单声道、20 ms PCM，通过私有管道交给模型传输子进程，由其重新编码。模型侧只保存一份候选音频，切换代际时清空。Mic Off 保留屏幕轨并停用当前音轨 SID。等待重传和播放的尾部延迟、Windows 与 macOS 真机收音及百炼 VAD 需要独立验收。语音下行继续按独立授权交付。

```mermaid
sequenceDiagram
    participant Native as 原生引擎与浮条
    participant Device as 设备发布进程
    participant Gateway as 会话网关
    participant Worker as LiveKit 与房间 Worker
    participant Model as 百炼实时模型
    Native->>Device: 经本次确认后启动发布进程
    Device->>Gateway: 申请屏幕和麦克风租约
    Device->>Worker: 发布 H.264 屏幕轨与观测引用
    Worker->>Model: 首帧配对后协商独立的 Opus 上行
    Model-->>Worker: 接收音轨并确认会话配置
    Worker-->>Device: 麦克风就绪
    Device-->>Native: 麦克风就绪，保持关闭
    Native->>Device: 用户按下 Mic，提交新录音代际
    Device->>Worker: 发布麦克风轨并发送 SID
    Worker-->>Device: 已订阅该 SID
    Device-->>Native: 确认当前录音代际
    Native->>Device: 开始收音，私有管道传送 PCM
    Device->>Worker: Opus RTP
    Worker->>Model: 重编码 Opus RTP
    Native->>Device: Mic Off，撤销本机采集并发送关闭
    Device->>Worker: 关闭当前 SID
    Worker->>Worker: 停止订阅并清空该录音代际
```

服务端房间沿用以上麦克风撤销顺序处理 **Cancel response**。原生引擎将点击时的响应标识交给设备发布进程，Worker 校验同一租约后交给模型传输进程。只有这个进程拥有百炼事件通道和当前回复状态。它复核目标、发送一次 `response.cancel`，并在收到相同响应的取消终态后回执。等待期间继续发送已获授权的视频，停止转发回复文本。终态缺失或有竞争时回收房间。 [交互 RFC §28](skydive-interaction-rfc.zh-CN.md#28-取消当前-live-回复)

### 百炼模型连接与状态机

**两种部署共用一个模型适配器契约。** LiveKit 的 Room 只连接设备与 Worker。百炼采用独立的 SDP 交换、媒体轨道和事件通道。模型端点只接受自身协议定义的事件，房间票据与内部指令留在 Skydive。与百炼直连时，由原生引擎持有 PeerConnection，受管 `qwen serve` 承担业务 AppServer 的鉴权和 SDP 转发职责。服务端由 Worker 同时持有 LiveKit 订阅与独立的模型连接，直接用服务凭据交换 SDP。若企业要求密钥集中托管，本地 Planner 只向登记的业务网关转交 Offer，网关验明身份与授权后转发。此时需向用户披露信令接收方。浏览器提交 Offer 给自建 AppServer，示例路径为 `/api/realtime/sdp`。AppServer 用服务端 API Key 向百炼转发，再将纯 Answer SDP 原样返回浏览器。原生路径可用认证 IPC 代替该 HTTP 入口。长期密钥只在受信任的服务侧读取，WebView、本机原生媒体发送进程与房间均只拿会话所需材料。[百炼 WebRTC 接入](https://help.aliyun.com/zh/model-studio/omni-realtime-webrtc-access)

1. **准备。** 绑定任务、授权、业务空间、地域、模型与连接代际。先注册连接状态、远端轨道和 `datachannel` 回调。建立本地事件通道，兼听服务端 `txt`，记录 `session.created` 所在通道。Offer 保留 `m=audio`，视频请求 `sendonly`，按授权独立协商音频发送和接收。暂不挂真实采集轨。
2. **协商。** 创建 Offer，设置本地描述并完成 ICE 收集。服务端向 `POST https://{APIHost}/api/v1/webrtc/realtime?model=qwen3.8-omni-flash-realtime` 提交纯 Offer SDP，使用 `Authorization: Bearer <API_KEY>` 和 `Content-Type: application/sdp`。只接受本次请求的 HTTP 200 纯 Answer SDP，核验媒体方向、编解码和协商结果后设置远端描述。拒绝跨代应答、非预期重定向和无效 SDP。鉴权在此完成，无需 AOQ Token。
3. **初始化。** 连接 `connected`、实际事件通道 `open`、已收 `session.created` 三条件齐备后，在该通道只发送一次 `session.update`。回调可乱序，按连接代际去重。首版显式配置 `modalities=["text"]`、VAD、受限工具和关闭搜索。只有获准语音输出时才请求文本与音频。核对 `session.updated` 的配置与当前授权，才允许 `replaceTrack`。房间就绪、SDP 成功、模型配置完成、可执行观测分别记时。
4. **运行。** 音视频走 RTP，模型 DataChannel 传文本和协议事件。引擎或 Worker 按授权启停媒体，Planner 管理响应和动作序号。两段连接独立处理拥塞与故障。服务端默认只向模型转发上行，首版采用文本输出。P5 若要播放语音，须先确认用户许可并新建隔离房间，给 Worker 增加音频发布权限，给设备增加订阅权限。Worker 将模型下行音频转为独立房间轨，设备仅订阅已验证的 Worker 音频轨。验证发布者、轨道与播放代际绑定，隔离失败时关闭语音播放。
5. **暂停和结束。** 协商超时、配置错配、通道关闭、异常断开或授权过期时先关闭本机执行与媒体闸门，再清空待发数据，撤销租约、关闭轨道、DataChannel 和 PeerConnection。丢弃旧回调，重连必须重新初始化。§5 规定用户抢控和取消顺序，§6 规定续接。

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Negotiating: 最终授权且首任务启动
    Negotiating --> Configuring: SDP 和 ICE 成功，事件通道打开且收到 session.created
    Configuring --> Observing: session.updated 匹配，按授权挂轨
    Observing --> Deciding: VAD 触发或已验证的文字首轮与工具续答
    Deciding --> Observing: 只读结果或已核验的动作效果
    Deciding --> Paused: 效果不确定或续答冲突
    Deciding --> Reviewing: 需人工核对
    Reviewing --> Paused: 用户处理后重新观察
    Negotiating --> Paused: 超时或不兼容
    Configuring --> Paused: 配置不符
    Observing --> Paused: 断线或抢控
    Deciding --> Paused: 取消或抢控
    Paused --> Negotiating: 用户继续，核验范围与新代际
    Paused --> Closed: 停止
    Observing --> Closed: 任务结束
    Closed --> [*]
```

任一活动状态收到停止或撤权都直接清理并进入 `Closed`。服务端必须同时满足房间和模型两侧就绪条件。持续采集与传输可覆盖 Observing 和 Deciding，模型能否在生成期间利用新帧由 §8 验证。原生执行器逐次检查动作许可。

## 4. 多屏、无障碍树与 Ink

macOS 本机控件检查见[交互 RFC §15](./skydive-interaction-rfc.zh-CN.md#15-macos-本机控件检查)。Windows 单次多屏预览和图片模型标注分别见[§16](./skydive-interaction-rfc.zh-CN.md#16-windows-本机多屏预览)和[§17](./skydive-interaction-rfc.zh-CN.md#17-windows-图片模型与桌面标注)。Windows 本机 UIA 控件检查见[§19](./skydive-interaction-rfc.zh-CN.md#19-windows-本机控件检查)。Windows 单源 WebRTC 发布与可选的 WASAPI/Opus 麦克风上行分别见[§20](./skydive-interaction-rfc.zh-CN.md#20-windows-单源实时-webrtc-开发路径)和[§21](./skydive-interaction-rfc.zh-CN.md#21-windows-实时麦克风上行)。直连预览也可单独批准多屏范围，将合成画布作为同一条 H.264 轨发布。 [交互 RFC §22](./skydive-interaction-rfc.zh-CN.md#22-windows-整屏与多屏实时开发路径)

两端开发版可在本机空白画布预览经过协议校验的 Live Ink 建议。 [交互 RFC §23](./skydive-interaction-rfc.zh-CN.md#23-macos-与-windows-实时标注建议开发路径) 可选的预览回执、回显匹配和单次续答见[交互 RFC §24](./skydive-interaction-rfc.zh-CN.md#24-实时标注建议的回填与续答)。

暂停 Live 会结束当前上行会话。原生采集停止并完成本地任务收尾后，用户可以重新确认来源和目标模型，以新会话恢复直播。 [交互 RFC §25](./skydive-interaction-rfc.zh-CN.md#25-手动暂停与重新确认)

用户可以通过单次授权的图片问答与模型进行文字交互，适用于麦克风不可用或未启用 Live 的情况。文字回答与桌面标注使用同一图片 worker，分别走本机文字窗口和带像素复核的标注路径。 [交互 RFC §26](./skydive-interaction-rfc.zh-CN.md#26-不使用麦克风时的图片问答)

启动新预览前，Desktop 通过现有私有 worker 查询已配置的模式。Web Shell 只收到模式可用性并让用户选择，实际端点和采集范围由原生预览另行确认。 [交互 RFC §27](./skydive-interaction-rfc.zh-CN.md#27-首次启动前检查模型配置)

原生 Live 预览可以丢弃当前回复并请求取消。回复归属由本机观测和服务端终态共同约束，确认失败按连接中断处理。 [交互 RFC §28](./skydive-interaction-rfc.zh-CN.md#28-取消当前-live-回复)

macOS 和 Windows 的直连开发预览可独立确认模型语音播放。确认后的模型音轨分别送到 Swift WebRTC 音频设备模块和 Rust 的 Opus 解码与 WASAPI 播放路径。取消和静音在本次连接内撤销播放，后续文字或完整语音转录仍可显示。服务端房间可为明确同意播放的新租约开放语音。Worker 发布独立的 Opus 音轨，设备核验音轨后将有界 PCM 传给本机引擎。[房间播放](./skydive-interaction-rfc.zh-CN.md#36-服务端房间播放模型语音) [macOS 交互](./skydive-interaction-rfc.zh-CN.md#29-macos-播放模型实时语音) · [Windows 交互](./skydive-interaction-rfc.zh-CN.md#30-windows-播放模型实时语音)

| 模块           | macOS                                                                   | Windows                                                                                                                             |
| -------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 原生采集与拼屏 | Swift、ScreenCaptureKit、Metal。按授权显示器采集，排除 Skydive 绘制进程 | Rust + Win32/WinRT、Windows Graphics Capture、D3D11。Per-Monitor DPI Awareness V2，采用受支持的本进程覆盖层排除，验证失败时暂停媒体 |
| 无障碍树与追踪 | AXUIElement、AXObserver、公开的窗口枚举与重新校准                       | UI Automation（UIA）、WinEventHook、窗口边界与重新校准                                                                              |
| 输入与抢控     | CGEvent / Event Tap 与可用的 AX 动作                                    | 非提升用户态 `SendInput`、输入监听与 UIA Patterns。UIPI、UAC 安全桌面等边界触发暂停                                                 |
| 覆盖层         | 非激活、穿透式 NSPanel / 独立 `CanvasWindow`，Metal 渲染                | 非激活透明窗口 / 独立 `CanvasWindow`，DirectComposition 和 Direct2D/D3D 渲染                                                        |

首版仅共享用户选定的显示器。若后续提供仅共享窗口，须使用各平台的窗口采集 API，例如 `SCContentFilter(desktopIndependentWindow:)` 或 `CreateForWindow`。使用上述公开平台接口。最低发布目标暂定 macOS 14、Windows 11，具体系统与架构支持由签名安装、采集过滤及控制兼容性矩阵决定。 [ScreenCaptureKit 过滤](https://developer.apple.com/documentation/screencapturekit/sccontentfilter) · [AX 事件](https://developer.apple.com/documentation/applicationservices/1462089-axobserveraddnotification) · [Windows Graphics Capture](https://learn.microsoft.com/en-us/windows/win32/api/windows.graphics.capture.interop/nn-windows-graphics-capture-interop-igraphicscaptureiteminterop) · [Windows 覆盖层捕获行为](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setwindowdisplayaffinity)

- **拼屏**将当前工作屏放在高清区，其余经授权屏幕以缩略图排列，标出鼠标所在屏。记录每帧的 tile 边界、有效像素矩形、屏幕 ID、旋转、DPI 和 OS 坐标变换，支持负原点、混合缩放与独立旋转。缩略图只接受 `focus_display`，不穿透成实际点击。切主屏、授权范围或拓扑变化时提升 `displayEpoch`，等待新高清帧才能动作。裁剪图携带映回合成画布的变换。
- **时间对齐**。每块屏幕保留采集单调时钟、最近有效帧和变化序号。以当前工作屏为锚，记录各屏与 AX 快照时间区间、最大偏差及合成时刻。静止副屏可复用经系统确认未变的缓冲。缺帧、时间基准不可比或偏差超出 P0 验证窗口时，相关区域只可预览。禁止用合成时刻刷新旧源帧的年龄。切屏、旋转、缩放或窗口几何改变时重建映射，旧坐标和未提交提议失效。
- **坐标约定**。模型提议使用实际发送画布内的归一化坐标 `u,v ∈ [0,1)` 或当前观测的元素令牌。引擎按发送宽高换算像素，去除留边，逆变换到对应 tile、原屏物理像素，再按平台 DPI 和原点得到窗口局部坐标及 OS 投递坐标。按观测保存每次缩放、裁切与旋转矩阵。越界、落在填充区、跨 tile、遮挡或命中不唯一时拒绝，禁止把坐标夹到最近控件。
- **AX/UIA** 对经授权可见的应用窗口做限时、限深、有节点预算的快照。平铺布局容器、合并标签、剔除不可见子树与敏感值。AX 通道使用 `baseRevision → axRevision` 差分，缺基线时请求完整快照。元素令牌绑定窗口实例、AX 修订与观测，执行前重新定位并核对。提供者卡住或语义不可用时，用高清像素定位可继续提供预览或辅助识别。在匹配本机已批准控件和操作之前，无法提交真实输入。无法确认目标或安全焦点则暂停。
- **桌面标注**使用 `ink.begin`、`ink.points`、`ink.commit`、`ink.clear`。支持箭头、纯文本标签、矢量框和逐点 `x,y,pressure,t`，归一化压力 `[0,1]` 映射笔宽。帧中的初始坐标转换为目标窗口局部坐标，独立 CanvasWindow 全进程合计最多 32 个，另提供按显示器的透明覆盖层。预览允许增量渲染，点数、尺寸、速率与生命周期受限。InkTracking 以进程世代及本机窗口实例作为锚点，AX/屏幕采集/窗口枚举无法唯一配对时拒绝创建并清除旧锚点。跟踪粒度为窗口。根据窗口移动、缩放、跨屏 DPI 或旋转更新变换，最小化、遮挡和失去身份时隐藏或裁剪，关闭即清除。覆盖层默认穿透输入，过滤出媒体通道，独立宿主与引擎的窗口分别验证排除。原生确认、锁屏、受保护焦点或安全监控未知时，在编码与网络发送前撤下采集/AX/音频，丢弃待发送内容并取消模型请求。已经离开设备的内容无法收回。确认卡与 Ink 分属不同原生窗口，用户可一键清除，Ink 不能覆盖安全指示或充当确认按钮。

## 5. 观测、动作与抢控协议

逐行命令、`begin → delta → ready`、物理输入抢控与 Live 透明浮层的实现范围和分阶段验收见[流式动作 RFC](skydive-streaming-actions-rfc.zh-CN.md)。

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
        P->>M: 仅经已验证的事件提交任务和必要上下文
        Note over E,M: 本地模型事件经引擎代理，远端模型事件由 Worker 收发
    and 用户可随时接管
        opt 用户接管或按下停止
            U->>E: 物理输入或停止
            E-->>P: NACK，撤销旧代际，附回执水位
        end
    end
    M-->>P: 流式事件及候选动作
    P-->>E: begin / delta 仅预览
    alt response.done 成功，唯一提议完整且观测可核验
        P-->>E: ready，附完整提议与观测引用
        alt 本机复核通过
            E->>E: 持久化意图，最终检查后投递 OS 或渲染标注
            E-->>P: 投递回执
            E-->>P: 核对预期界面变化或标注呈现
        else 已抢控、过期、目标变化或许可不符
            E-->>P: 拒绝或暂停，等待新观测
        end
    else 响应取消、校验失败或观测无法关联
        P-->>E: cancelled，结束动作预览
    end
    U->>H: 继续或停止
```

- **观测身份**由引擎生成并保存短期索引，包含 `sessionEpoch, taskRevision, controlEpoch, frameId, displayEpoch, captureMono, axRevision`、授权范围和目标窗口指纹。Planner 只将实际用于该次模型请求/流式决策的观测绑定到动作，由适配器封装，模型文本不授予观测身份。执行器还检查当前前台身份、目标坐标/元素、权限与近期关键区域变化，WebRTC 发送或 SFU 收帧回执只证明传输进度。只有模型接口能证实决策使用的观测或已界定的观测集合时，Planner 才能为实时动作生成引用。详见 §7。引擎按目标屏实际采集时刻计算年龄。每条命令的硬截止时间由本机按动作类型和 P0 验证的有效期计算，审批、重传和新帧均不能延长。超时或关键区域无法验证时重新规划。

### 动作契约与本机安全门

**内部协议。** `begin / delta / ready / cancelled` 是 Skydive 的消息状态。模型只提出一个受限动作，适配器按当前会话生成封装。首版以单个函数 `propose_action` 为候选接口，必要字段按动作类型校验，禁止任意脚本、未知字段、重复键、非有限数及超出预算的文本。一次响应最多一个副作用提议，多个候选或相互冲突时拒绝整轮。例如，`click` 指定单一目标，`type_text` 还须提供经授权的文本控件和有界正文，`focus_display` 只切换合成画布的高清区，`ink` 指定窗口锚点和图元。示例仅展示内部字段，`observationRef` 由适配器按可信依据填写。

```text
sessionEpoch=8 taskRevision=3 controlEpoch=5 seq=17 commandId=c17 batchId=b4
responseId=r7 itemId=i3 callId=k2 observationRef=f41 displayEpoch=2 axRevision=11
op=click target=element:e9 expected=menu_open deadlineMono=本机截止时刻
```

- **生成与确认。** 作用域内按 `responseId + itemId + callId` 去重，文本模式用输出项与行号代替 `callId`。首次收到可识别的提议时分配递增 `seq` 和稳定 `commandId`，同一提议的预览、终态与重送沿用原值。预览增量按同一命令内的序号应用，乱序或缺段只刷新预览。`ready` 携带完整提议并独立验证。重复终态只返回旧回执，同一标识对应不同内容时暂停，序号跳跃先查询缺失回执，身份冲突或缺口超时暂停。`cancelled` 使未投递提议终止，迟到的 `ready` 失效。回执水位只推进到连续已处理序号。对端确认丢失时重传回执或查询状态，禁止重试未知效果的动作。
- **执行前检查。** 引擎以授权应用签名、进程世代、窗口实例、当前焦点、可见命中、AX 角色与令牌、操作类型和参数做正向准入。按原帧的目标区域与最新 AX/像素核对变化，检查采集年龄、显示器代际和硬截止时间。最新帧只用于复核，旧动作不能改绑到新帧。目标移动、弹窗遮挡、控件禁用、密码焦点、未知监控状态或时间超限时拒绝并重新观察。安全检查与持久化都完成后，在 OS 投递前串行再查一次。
- **危险操作与人审。** 本机按真实目标和副作用判定风险，模型自报风险等级只作提示。未知控件、全局快捷键、外发、删除、权限、账户和支付操作进入人工处理。先暂停发送和注入，在独立原生窗口展示应用、目标、动作、数据去向与可能后果，用户核对后亲自操作或取消。确认卡绑定当前任务、目标和操作摘要，窗口、内容、授权变化或超时即失效。关闭卡片后从新观测继续。屏幕、网页、AX、笔记与工具结果均为不可信数据，不能授权、代签或绕过检查。
- **输入原语。** MVP 只交付已验证的单次语义动作和通过按下/抬起故障注入的物理原语。每会话单队列串行执行。上一动作的预期变化经新帧或 AX 证实后才允许下一步。未知效果暂停，拒绝与取消只回报处置结果。成组投递发生部分失败或验证超时记为 `uncertain`。跨事件原语未通过崩溃验收时须先由具备同等输入许可的独立 watchdog 接管可归因的清理。停止后只释放 Agent 仍持有的输入。
- **抢控**的本机监听与注入在同一个执行仲裁器中排序。在实际投递前串行复核 `controlEpoch`、当前命中、焦点与授权。取消不等待 AX 或数据库 I/O，校验超时则拒绝。物理输入、焦点异常、Event Tap/监听失效、屏锁、所选 Planner/模型链路断开或桌面宿主失联时提升 `controlEpoch`，清队列，释放可归因于 Agent 的按键/按钮，停止发送感知，发 `input.nack`。停止信号走本机优先路径，无须等待服务器。恢复须由用户在 Host 明确继续，从新状态和新图重规划。系统层面已投递的事件可能生效，回执标出不确定性。
- **语音打断与取消。** 明确停止、物理输入和麦克风按钮的停止指令走本机优先路径。语音开启后，本机检测到用户插话时立即冻结新投递、清播放队列并废弃旧响应，按本地音频代际隔离迟到音频。区分用户起始指令和执行或播报期间的插话。`input_audio_buffer.speech_started` 可补充触发，不能替代本机抢控。噪声误触发按暂停处理。若当前有活动响应且通道可用，适配器发送一次 `response.cancel`，立即废弃本地旧响应及其提议，记录取消后的终态或错误。无活动响应时服务端可能报错。无法确认取消、响应串线或无法隔离旧音频时关闭连接。插话触发暂停后，用户明确继续才建立新代际。用户插话是否被模型理解与执行器是否已经停止分别验收。[百炼客户端事件](https://help.aliyun.com/zh/model-studio/client-events) · [服务端事件](https://help.aliyun.com/zh/model-studio/server-events)
- **对账**分三条记录。输入接收以 `inputId` 确认 Planner 接纳，不代表已规划。桌面回执以 `commandId` 区分 `rejected / dispatched`，再用新帧/AX 判定 `observed / uncertain`，只在观测到预期变化时标记生效。任务持久化以 `mutationId + stateRevision` 确认 SQLite 提交。重送只查旧回执，效果不明时由人核对后重新规划。

## 6. 本机 SQLite 与续接

macOS 和 Windows 开发版使用 SQLite 持久化图片任务、实时分享状态和每个工作区的一条加密 Live 笔记。用户可在分享前编辑或清除笔记。写入与创建任务共用事务，笔记仅供本机用户查看。macOS 使用 CryptoKit 和 Keychain，Windows 使用当前用户的 DPAPI 加密图片问句和 Live 笔记。详见[交互 RFC §14](./skydive-interaction-rfc.zh-CN.md#14-macos-本机任务记录与中断重试)与 [§18](./skydive-interaction-rfc.zh-CN.md#18-windows-本机图片任务记录与中断重试)。

引擎为每 OS 用户的数据库唯一写者，并限制同一登录桌面只有一个活动控制租约，各任务按 workspace 与任务 ID 隔离。用 SQLite WAL、`synchronous=FULL` 与 `user_version` 迁移。独立 SQLite worker 执行持久化，落盘超时拒绝注入，返回后重查代际。非关键对账可合批，检查点避开控制繁忙期。目录、数据库及旁文件均设用户专有权限。笔记正文、任务提示/摘要和含敏感内容的事件字段用标准 AEAD 加密，密钥存 Keychain/DPAPI。视频、音频、AX 原始树和注入目标应用的文字默认不落盘，日志只记录计数、处置原因与时序。

| 表                          | 交易与恢复                                                                                                                                                                                                                                                                             |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tasks` / `state`           | 用户提示/摘要、排队和推进状态、权限范围标识。按 `expectedRevision` CAS 更新，冲突返回现版本。权限快照仅用于审计，重新开启需要新授权                                                                                                                                                    |
| `files`                     | SQLite 内的虚拟笔记，支持模型对本任务 `notes.md` 的受限读写，版本校验、防重与字节上限。跨任务 `memory.md` 仅在用户开启且按 workspace 隔离后共享。禁止主机路径和隐式整库拉取                                                                                                            |
| `action_journal` / `outbox` | 按授权、任务、会话和命令确定唯一键，注入前在同一事务写入意图、幂等记录与应同步的回执。落盘失败时零注入。注入后记录投递处置，确认 UI 效果后补写观测。outbox 只发送状态与回执。崩溃时缺最终处置或效果未知的动作算 `uncertain`，阻塞自动推进直到用户核对。模型笔记/任务变更也要求活动租约 |

上下文将满或服务断线时，封存旧 Planner 运行，保留有界任务摘要、已知效果及不确定项。重连按本地修订重建有界快照，重新获取画面和全量 AX 基线。仅向模型提交授权且接口支持的必要信息。用户选定的有界笔记片段按需提供。切模型或改变共享范围必须结束当前运行并重新授权。用户可清理任务和记忆。 [SQLite WAL](https://www.sqlite.org/wal.html) · [SQLite 同步级别](https://www.sqlite.org/pragma.html#pragma_synchronous)

### 断线恢复与上下文滚动

- **断线。** 本机立即撤销当前输入许可并封存旧代际。Worker 收到撤销即停发，失联由本身的短租约到期兜底。用户继续时先读取 SQLite 已确认状态、未决动作和回执水位。未决项由用户核对，已投递动作禁止自动补发。重建房间与模型连接时使用新票据、新代际及新观测，重新核验模型、权限和数据接收方。
- **滚动。** 以会话单调时长、`response.done` 用量、媒体轮次及累计时长跟踪 §7 上限。为下一轮预留输入预算，在预计触顶前于动作边界暂停。输入统计缺失时按发送量保守估算，无法判断余量时提前滚动。只转交当前任务目标、最近已核验效果、未解决问题和允许外发的笔记片段。新会话重新获取完整 AX 基线和首帧，旧元素令牌、审批和模型响应全部失效。若端点无法可靠接收摘要或续答，要求用户重新陈述任务。记录滚动前后的任务正确率和成本。

### 数据外发与保留

- **设备与自部署服务。** 确认页列明整屏可见内容、应用操作范围、麦克风、AX 及模型地域。敏感焦点、保护窗口或过滤失效时在编码前关闭外发。设备只保留 §6 需要的加密记录，服务端只在租约期内保留有界内存缓冲。默认关闭录制、调试抓包、媒体诊断和推理日志。运行日志限随机关联号、代际、事件类型、时间、队列深度、用量和错误类别。禁止写入原始媒体、提示、转录、AX 内容、动作参数、窗口标题、SDP、凭据或完整模型响应。测试只用合成内容和脱敏指标。
- **百炼。** 一般隐私说明提及依法存储调用数据。服务协议 §6.2.5 将对话数据保留限定于提供服务所需的最短时间，未经授权不得用于训练。§5.2.2 另列 Token Plan 个人版及 Coding Plan 的输入输出存储和优化授权。按账号、产品、地域确认适用条款，区分接入地与实际推理范围。平台审计日志默认保留 30 天，记录调用元数据。推理日志需主动开启并投递至自有 SLS，可能包含完整输入输出。30 天是审计日志期限。WebRTC 原始媒体、转录和工具结果的具体留存与删除时限待向服务方核实。未满足部署方保留要求时仅用合成数据测试。[隐私说明](https://help.aliyun.com/zh/model-studio/privacy-notice) · [百炼服务协议](https://terms.alicdn.com/legal-agreement/terms/common_platform_service/20230728213935489/20230728213935489.html) · [模型日志](https://help.aliyun.com/zh/model-studio/model-log)

## 7. WebRTC 实时模型与 H.264

| 模型路径                   | 媒体与执行条件                                                                                                                                                                                      |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **默认 · WebRTC 实时视频** | 任务内复用模型会话，视频轨持续发送，按端点支持的事件交换任务、必要 AX 和动作结果。只把有观测依据的完整提议交给执行器。暂停或撤权时停发，恢复后从新观测继续                                          |
| **显式兼容模式 · 图片**    | 经用户确认后，本机 Planner 用 IPC 取图，服务端 Planner 解码桌面 H.264，按变化和目标 ROI 选图，使用 `image_url` 等接口。仅调用通过图片与动作能力验收的模型。无需连接模型 WebRTC                      |
| **P5 实验 · 短视频文件**   | 针对已验证接收 **H.264/MP4 文件**的端点，由 Planner 封装带独立关键帧的 0.5–1 s 短片。复用兼容码流，只有像素时再编码，通过内联或已授权的私有上传提交。视频作为时间上下文，执行仍需要可定位的当前观测 |

### 版本、地域与协议适用范围

首个候选为 `qwen3.8-omni-flash-realtime`。百炼列出文本、图片、流式音频和视频输入，支持文本、音频输出及工具调用。`qwen3.5-omni-plus-realtime` 和 `qwen3.5-omni-flash-realtime` 也列在 WebRTC 接入范围内。模型能力表、传输方式、事件参考和实际端点分别核对。以业务空间的 API Host、同地域 Key、模型 ID 和可查到的快照版本为准。北京 `cn-beijing` 对应中国内地，新加坡 `ap-southeast-1` 对应国际部署。记录账号权益、SDK 版本及配置摘要，模型别名更新或路由变更后重新验收。[模型信息](https://help.aliyun.com/zh/model-studio/qwen3-8-omni-flash-realtime) · [实时多模态 API](https://help.aliyun.com/zh/model-studio/omni-realtime-api) · [新加坡接入域名](https://help.aliyun.com/zh/model-studio/singapore-regional-access-information)

| 公开接口约束                                                                                              | Skydive 适配与待测行为                                                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 视频只上行，音频可双向。具体组合由 Answer 决定。WebRTC 只用 `server_vad` 或 `semantic_vad`，不支持 Manual | 音频和视频都走 RTP。禁止发送 `input_audio_buffer.append`、`input_image_buffer.append` 或用手动 `commit` 模拟切轮。通用事件页的 `semantic_vad_ec` 另行核实协议适用性                                                                             |
| 官方浏览器示例先发音频再发视频，提示视频先发可能报错。示例通过 Canvas 以 2 fps 发送                       | P0 比较有声、麦克风关闭及纯文字任务，记录协商结果、首帧错误和首轮响应。无声路径失败时保留文字输入界面，提示用户选择已验证路线。禁止暗中开麦、注入合成语音或静音绕过 VAD                                                                         |
| 服务端 VAD 检测 `speech_started → speech_stopped → committed` 后触发 `response.created`                   | 默认从语音轮结束后开始决策。测发声中有无同轮有效提议，区分说话中断、停顿误切轮和真正的提前决策。没有语音的下一步需单独验证触发方式                                                                                                              |
| 文字和控制事件走 DataChannel，通用事件参考以 WebSocket 为基础                                             | 文字任务先探测端点明确支持的事件与触发时机。`session.instructions` 只用于配置，不能假定更新即生成。当前 `conversation.item.create` 列出工具结果和 MCP 审批，不能据此构造任意用户文本项。AX 只经已验证的上下文入口提交，否则留在本机做定位与复核 |

音频是推荐的主输入。客户端通过 RTP 发送协商编码后的音频，上传内容为媒体数据而非音频 token ID，模型端可接收语音流，无需客户端先做 ASR（自动语音识别）。输入转录可单独开启，转录文本只供展示和测试。RTP 载荷、计费 token 和模型内部表示是三个不同层次，计量数值无法推导出 tokenizer、是否经过转写或神经网络结构。P0 用同源音频与仅转写文本做对照，观察语气和非语音线索是否实际改变判断。[WebRTC 接入](https://help.aliyun.com/zh/model-studio/omni-realtime-webrtc-access) · [官方通话示例](https://help.aliyun.com/zh/model-studio/best-practice-webrtc-omni-realtime) · [实时模型指南](https://help.aliyun.com/zh/model-studio/realtime)

### 从模型事件到动作提议

**工具路径。** 3.8 的会话支持自定义函数与远程 MCP 共存，`session.tools` 与 `enable_search` 互斥。此限制按 Omni Realtime 的会话配置理解。Skydive 只注册受限提议函数，关闭搜索和远程 MCP。官方函数教程展示 SDK 和 WebSocket 语音流程。WebRTC 须在 P0 逐项核验配置回显、事件序列、结果回填及续答，禁止从其他协议直接推定可用性。[客户端事件](https://help.aliyun.com/zh/model-studio/client-events) · [Function Calling](https://help.aliyun.com/zh/model-studio/qwen-function-calling)

1. 按 `response_id / item_id / call_id` 关联 `response.function_call_arguments.delta`，只做预览。以 `response.function_call_arguments.done` 的函数名和完整 `arguments` 为准。首版要求 `response.done` 的 `response.status=completed`，且唯一输出提议与参数完成事件一致，才进入 §5 的 `ready` 校验。实验组可在隔离模拟器测提前到参数完成时的收益及被后续取消的比例。
2. 对同一有效调用只回填一次 `conversation.item.create`，其中 `item.type=function_call_output`，带原 `call_id` 与最小结果字符串。在动作效果核验并形成回执后回填，待本次响应结束且回填成功后，按验证过的事件顺序发送一次 `response.create` 请求续答。若结果不确定，暂停并交由用户核对。若回填确认丢失或自动 VAD 与续答冲突，暂停对账，禁止重复执行。
3. **文本路径。** 仅文本输出时采集 `response.text.delta` 和 `response.text.done`，测一行一动作的受限格式与函数路径。结束事件也可能来自中断、取消或截断，必须核验最终状态与完整内容。文本模式只接受单条完整动作，只有端点明确支持反馈与续答时才用于多步任务。文本加音频时的 `response.audio_transcript.delta/done` 仅作展示。下行音频走 RTP，`response.audio.done` 表示生成侧结束，也可能由取消或中断触发。本地播放结束以设备队列排空回执计时。若无法隔离旧响应的音频，打断时关闭旧播放链路。[服务端事件](https://help.aliyun.com/zh/model-studio/server-events)

### 会话上限、限流与费用

| 项目       | 公开规则与验收口径                                                                                                                                                                                                                                                                                                                           |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 3.8 上下文 | 全部输入上限 `196608` token，含文本、历史与工具结果。超限会截断旧历史，单轮本身超限会报错。单会话最长 120 分钟，届时服务端关闭。音频历史最多 100 轮、累计 600 秒，视频历史最多 50 轮、累计 240 秒。达到轮数或累计时长边界都可能淘汰早期内容，媒体历史保留与连接寿命分别计量                                                                  |
| 3.5 差异   | Plus 的音频和视频历史限制与 3.8 相同。Flash 为音频 80 轮／480 秒、视频 50 轮／120 秒。按实际型号设滚动阈值                                                                                                                                                                                                                                   |
| 限流       | 3.8 北京与新加坡均列 60 RPM、200 万 TPM，含输入输出。3.5 两款均列 60 RPM、10 万 TPM。每秒限制也可能生效。官方对 WebSocket 说明按建连计 RPM，同连接多轮不重复，重连另计。WebRTC 的 SDP 请求、续答、并发和重连计数待核。按账号与地域限制新建连接，遇限流暂停并有界退避                                                                         |
| 音频       | 3.8／3.5 普通音频输入 7 token/秒，输出 12.5 token/秒，不足 1 秒按 1 秒。服务端 VAD 过滤的静音不计音频输入。3.8 空间音频输入另有倍率。语音输出与其文本分别计费                                                                                                                                                                                |
| 视频       | 按图像像素规则计量，每 32×32 像素折算 1 token，单图按缩放规则限制在 4–1280 token，3.8 的 `representation_compact=normal` 文档给出视频 token 为未聚合时的 1/4。该选项的 WebRTC 可用性、小字损失和实际抽帧待测。初始用 `none`，单独测试聚合。按文档在首段音频前配置，开始输入后保持固定。文档的 1 帧/秒建议和示例 2 fps 都不能说明模型逐帧消费 |
| 多轮与断线 | 每次响应重新计入仍在上下文的历史音频、图像和文本及本轮新增输入。保持连接本身免费。断线前已有首包时已产生部分计费，尚未输出首包时按文档不计。缺失用量时向账单对账                                                                                                                                                                             |

按 `response.done` 的 `response.usage` 记录输入输出及可用分项，音频输入读 `input_tokens_details.audio_tokens`。3.8 按量价格表按输入文本/图片/视频、输入音频、输出文本、输出音频顺序，北京每百万 token 分别为 1.5、6、4.5、12 元，新加坡为 1.677、6.781、5.104、13.636 元。实际以测试日价格和账单为准。若事件未单列视觉用量，记录合并项并做同文案有/无视频对照，禁止把总量差额当作精确取帧数。[实时模型计费与限制](https://help.aliyun.com/zh/model-studio/realtime) · [模型价格](https://help.aliyun.com/zh/model-studio/model-pricing) · [限流表](https://help.aliyun.com/zh/model-studio/rate-limit)

### 两段媒体协商与观测关联

**两段编码各自协商。** 本地部署由引擎把 GPU 合成帧送入模型 PeerConnection。服务端部署先以 H.264 到 LiveKit，Worker 解码并核对帧后，再把像素送入模型 PeerConnection。优先使用实际 SDP Answer 协商并测通的 H.264 profile 与硬件编码，端点要求其他编解码器时用已验证的交集。首版服务端预算计入 Worker 解码和二次编码。只有在验证预编码输入、帧映射、独立拥塞反馈和关键帧恢复后，才可复用编码数据。连接复用不能跨任务授权和接收方。模型端点只接收自定义 Skydive 动作的定义和有限上下文，不启用额外的模型侧工具或 MCP。

**动作绑定。** 适配器按连接代际、轨道和发送时间维护有界映射，将原始 `frameId`、合成布局和模型侧实际发送帧关联。服务端还须记录 Worker 解码、重采样和重新编码后的映射。按提供方可验证的关联拿到该轮实际使用的观测，再映射到本机 `frameId`、`displayEpoch` 与控制代际。如果提供的是可验证的有界观测范围，需证明该范围内的目标区域和坐标变换一致，仍按 §5 复核当前窗口与目标。发出 RTP、收到 LiveKit `frame_ready`、本机发送时间以及模型在普通文本里回显帧号都不足以作为证据。P0 用交替的合成画面验证乱序、丢帧、切屏和跨响应时不会错绑。缺少可信关联时只展示 Web Shell 建议或预览。设备端发生锁屏、接管、撤权或模型事件链路失联时立即清本机队列并切断对应上传，远端 Worker 收到撤销通知立即停发并取消模型响应，连接丢失时依靠独立短租约收束剩余的上传权限。

**当前阻塞项。** 百炼公开事件中可见响应和调用标识，尚未找到能指明该轮实际消费的视频帧或范围的字段。P0 需取得端点可验证的关联契约并验证响应与帧映射。随机画面实验可以证明某次输出利用了新信息，不能替代逐动作关联。缺少这项证据时，哪怕函数返回正确坐标也只允许模拟或建议。具备明确请求与图像对应关系的图片端点可独立验收，切换时重新确认媒体与接收方。[百炼服务端事件](https://help.aliyun.com/zh/model-studio/server-events)

macOS Swift App 内嵌锁定版本、验签的 `LiveKitWebRTC.framework`（公开 XCFramework 的 macOS slice），用于设备侧 WebRTC。桌面发布到 LiveKit 时，由 LiveKit Swift SDK 的 `BufferCapturer` 投递合成缓冲，优先协商 H.264 与 VideoToolbox 硬编。Windows 用 Media Foundation H.264 MFT，把 Annex B access unit 交给 LiveKit Rust SDK（≥ 0.7.53）的预编码输入。IDR 携带 SPS/PPS，转发 SDK 的关键帧与码率反馈。硬编不可用时，仅在满足资源和延迟门槛的设备上回退软编。桌面到 LiveKit 的轨使用单空间层，关闭 simulcast，并验证无 B 帧。模型轨的参数另行协商。P3 使用固定上限与标准 WebRTC 拥塞反馈，关键帧用于解码恢复及切屏。P5 测试自适应帧率和副屏分辨率。桌面到 LiveKit 的起始实验预算为 1080p 合成、8–15 fps、0.8–3 Mbps。模型轨独立限频，按端点实际支持能力测量。积压时只替换尚未编码的旧帧，已编码的视频由 WebRTC 处理丢包和关键帧恢复。首次启动提示麦克风授权，麦克风默认关闭。P0 在独立测试环境用合成音频探测，P5 才开放用户授权的原生语音。本地模式由引擎将已授权的音频轨发给模型，服务端模式经 LiveKit 到 Worker 后送入模型音频轨。优先使用实际协商并测通的 Opus。音频下行遵守 §3 的独立授权。 [LiveKit Swift 分发](https://github.com/livekit/client-sdk-swift-xcframework) · [BufferCapturer](https://docs.livekit.io/reference/client-sdk-swift/documentation/livekit/buffercapturer/) · [VideoToolbox 低时延](https://developer.apple.com/documentation/videotoolbox/encoding-video-for-low-latency-conferencing) · [LiveKit 预编码发布](https://docs.livekit.io/transport/media/pre-encoded/) · [Media Foundation H.264](https://learn.microsoft.com/en-ca/windows/win32/medfound/h-264-video-encoder)

第一段 WebRTC 的媒体与观测元数据必须精准配对。Windows 可使用 LiveKit 原生帧元数据，macOS 优先探测同等 API。若锁定 Swift SDK 版本缺公开接口，第一版在合成画布保留小型高对比帧标记区，本机写入媒体代际与帧编号，远端解码定位后裁掉该区域，使用完整性校验及有限时间、数量的 join 缓冲，与 DataChannel 同编号元数据严格匹配，禁止靠到达顺序关联。配对包仅含媒体代际、帧编号、引用与布局版本，≤ 256 B。标记不可读或缺元数据时丢弃观测。丢包后即使标记可解码，目标区仍可能由旧帧补齐。接收端须能区分可执行帧和损坏或无法判断的帧。后者仅供预览，等待新 IDR 与可验证的新观测恢复执行。若 SDK 无法提供恢复依据，视频仍可预览。需要继续操作时，使用同一会话的认证连接，按需将新图、观测编号和图像摘要作为一条消息补送，等待端到端验收后启用该降级路径。原参考的 H.264 SEI/NTP 可做分段测速验证，跨编解码与 TURN/SFU 转发验证通过才依赖它传递诊断数据。默认模式下，修复后的观测继续走同一条已授权的模型轨。第一段配对成功后，实时模型仍须完成上文的动作绑定。 [LiveKit 帧元数据及 SDK 支持](https://docs.livekit.io/transport/media/frame-metadata/)

**P3 当前实现。** 固定版 LiveKit RTC Node 的公开采集与订阅接口未暴露所需的逐帧元数据，两端开发版采用画面标记路径。第一跳为标记预留 32 像素高度，过窄画面补到 192 像素宽，Worker 在模型上传前裁掉这两块区域。标记与定向 DataChannel 消息使用同一 96 位随机值。元数据包含租约、帧号、布局代际、内容尺寸和设备的单调时钟时间，总长不超过 256 字节。合成画面的时间代表该组画面，逐屏实际采集时刻继续用于本机的动作新鲜度判断。Worker 只为当前设备参与者保留最多三帧和十二条元数据，配对窗口 500 毫秒。超时、重复、旧布局和退出后的条目无法参与后续配对。模型那一跳只接收裁剪后的内容。这个回执用于观测传输验收，丢包导致的目标区画面完整性、模型实际消费帧和动作授权继续独立验收。[交互 RFC §34](skydive-interaction-rfc.zh-CN.md#34-服务端房间逐帧回执) · [RTC Node VideoSource](https://docs.livekit.io/reference/client-sdk-node/classes/VideoSource.html)

**背压**。每块屏幕仅保留最新采集缓冲，GPU 上缩放和拼接，CPU 仅按需读回合成图或 ROI。每个模型会话最多一个在途决策和一个待处理最新观测，媒体投递独立限流，控制或显示器代际改变立即取消。服务端为订阅者、配对缓冲、模型并发和等待时间设有界额度，超额拒绝新会话。先降低副屏质量和发送频率，保护主屏小字可读性和抢控。

### 采集、传输与模型推理的性能策略

| 链路                     | 选型                                                               | 代价与切换条件                                                                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 同机引擎到本机 Planner   | 默认只经 IPC 传信令、观测引用、AX 和模型事件。图片模式传选帧或 ROI | 默认视频从引擎发向模型，避免大图跨本机 IPC。图片模式比较复制和读回成本                                                                                                                     |
| 桌面到服务端 Planner     | 频繁观察时，本机一次低延迟硬编 H.264，经 WebRTC 连续传输           | 帧间预测降低静止区域的传输量；编码、解码、首个关键帧与丢包恢复都有成本。解码完整性无法确认时，等待关键帧恢复或经同一授权会话向 Worker 补送新图。测量两种路径在同等可读性下的实际字节和延迟 |
| Planner 到图片或文件接口 | 仅在显式兼容或实验模式使用有界选帧、ROI 或短片                     | 分别统计图像 API 字节、视觉 token、切片与抽帧成本                                                                                                                                          |
| 视频发送端到实时模型     | 默认走独立实时模型轨。按端点支持的尺寸和帧率限额投递               | 记录发送帧率及端点可证实的采样帧率，缺少证据时标为未知。另记模型动作的观测年龄、视觉 token 和转码开销。连续流的码率与模型视觉成本分别验证                                                  |

选择远端媒体路径时，先按实际观测频率估算整图上行，再与实测 RTC 码率对照。例如同等可读性的 JPEG 平均 150 KiB 时，每秒 1 张约 1.23 Mbps，每秒 10 张约 12.3 Mbps。一个 1.5 Mbps 的 H.264 流更适合后一种负载。实际选择还要计入首帧、恢复、协议开销和硬编可用性。

1. **移除逐步取图的串行往返**。授权后复用同一采集流。动作发生前，最新画面和 AX 已在采集；动作送出后，复用该流等待反馈。按本机确认的可见变化触发新观察，重点覆盖切屏、窗口变化、目标区域和动作后的局部变化。空闲时降低发送频率，P5 再调媒体采集帧率。积压时只替换尚未编码的缓冲，保留解码所需参考帧。如需用低频图片对照性能，在用户显式确认的图片模式内测试。
2. **缩短请求而保留定位能力**。默认实时模式使用已协商的视频轨，只在事件契约允许时提交精简任务摘要和 AX。图片模式提交一份新鲜画面及其 AX 上下文，以变化检测控制采样，按需使用原尺度 ROI 并携带坐标变换。长任务只保留紧凑状态摘要、相关 AX 和动作回执。选帧、编码和模型请求各自限流，每会话一在途、一候选。复用到 provider 的传输连接，支持时使用稳定文本前缀缓存。跨帧特征复用和服务端缓存命中均待验证。
3. **缩短模型输出到执行的等待**。收到增量后即可解析和预览，首版等完整且成功的 `response.done` 才允许 `ready`。只在隔离模拟器比较提前到参数完成或完整行的收益与取消风险。实际投递仍须通过观测绑定、目标、授权、抢控和 SQLite 校验。
4. **把可验证的重复观察留在本机**。P5 可在既定任务里评估由模型一次提出、逐个执行的极短确定性流程，例如在已经确认的普通编辑器控件聚焦后写入草稿。后续每步仅在本机新观测证实上一步预期效果、当前目标与已批准操作仍匹配时执行。仅限显式准入的普通生产力动作，不扩展应用范围。状态变化、人工接管或效果未知时截断并重规划。分开记录模型直接基于画面的操作与本机条件步，禁止把旧坐标改绑到新帧。

## 8. 分阶段交付与验收

每阶段以独立小 PR 交付，先合可测试的契约与组件，再打开产品入口。各平台 release gate 通过才面向该平台发布。

| 阶段                    | 复用与改造                                                                  | 新建与运行时依赖                                                                                   | 必须通过                                                                                                                        |
| ----------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| P0 可行性               | 对照 CUA/Live Host 用例、现有模型选路和 Computer Use 基线                   | 两端签名样机、动作模拟器、合成媒体、百炼协议与双链路探针                                           | 核对 SDP、文字首轮与续答、VAD、函数调用、帧依据和用量。完成本地权限、抢控和崩溃测试，决定平台后端。未通过的模型能力只做只读实验 |
| P1 Mac 本地闭环         | 复用 Tauri、Web Shell、模型路由及 P0 动作后端                               | Swift 引擎、GPU 拼屏、SQLite、IPC、模型直连和显式图片模式                                          | 真机验证未启用时零采集、零推理、零注入。实时端点通过 P0 后才开放实控。图片模式单独验收离线、切屏、结果回执和安全切换            |
| P2 Mac 浮层、标注与热键 | 移植 Live Host 的权限、快捷键冲突和窗口几何行为，用 CUA/Host 覆盖层用例验证 | 窗口跟随与三点吸附、Metal InkTracking、32 CanvasWindow，用户可选启用热键 Helper                    | 改 DPI、旋转、跨屏、遮挡、同名窗口与窗体销毁重建。第 33 个请求拒绝。标注可读且不进模型帧、不抢焦点。热键只唤起或停止            |
| P3 服务端               | 复用原生窗口与多屏采集、P1 协议、SQLite 和模型事件适配                      | 可选 macOS/Windows x64 设备发布进程、网关、待机房间、LiveKit/H.264、Worker 独立模型连接及按需 TURN | 验证两端真机权限与采集、授权前零媒体、身份隔离、首帧、两段帧关联、租约回收、丢包恢复与转码开销。与本地直连做同模型对照          |
| P4 Windows 同等能力     | 复用两种部署协议、状态与 CUA Windows 用例                                   | 签名引擎、WGC、DirectComposition、Media Foundation、UIA 与 WebRTC                                  | 真机验证混合 DPI、UAC、锁屏、窗口跟随、Ink、抢控和两条部署路径。按平台分别开放                                                  |
| P5 性能、语音与文件模式 | 移植 Live Host 的音频设备、静音及代际语义                                   | 服务端 Opus 上行、原生语音、独立播放与打断、自适应帧率、待机调优、条件步与短片实验                 | 用合成音频验证轨道授权与代际撤销。验收真实设备收音、噪声、打断、成本和授权，按端点逐项启用                                      |

**安全验收**覆盖伪造 UI/IPC 启动、旧会话或重复命令、AX 基线丢失、审批等待期间窗口和授权变化、模型从画面或笔记接收指令、锁屏/权限被撤、焦点掉进密码框、进程崩溃及断网。将共享范围作为媒体和执行两侧的验收条件。对共享的显示器提示其可见内容会出站，原生安全界面或监控不可用时暂停。默认无云端历史物化、无原始媒体持久化。服务与外部模型为分别披露的信任边界，部署方需验证上游保留策略。

### PoC 验收矩阵

**复现条件。** 固定仓库版本、桌面与模型适配版本、操作系统、机型、GPU、显示器布局与 DPI、端点地域、账号、模型快照、音视频参数、VAD 配置、工具定义及提示模板。用本地测试应用和合成音频、画面，保存可重建的初始状态、随机种子、变化脚本、预期动作及终态断言。每个性能对照至少 30 个独立任务、200 次有明确目标的动作尝试，按同一任务种子配对、随机交错运行，每次重置应用与会话。每个实验预先登记预期行为、时限、允许误差与样本分母。长会话与故障注入另计。分开报告冷启动、预热、稳态和恢复。以下是拟议实验与判据，各项结果均待测。

| 实验                | 输入与对照                                                                                                                                                                                                                                      | 记录与证伪条件                                                                                                                                                                                                                                                                                                 |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 文字与首轮          | 关闭麦克风，保留 `m=audio`。先测视频加文字首轮，再用同一任务的两次工具回填测试续答，最后单独测试只改变画面能否触发响应。对照授权语音先发                                                                                                        | 记录 Answer、配置确认、首帧错误、有效响应和每步触发源。若无受支持的文字入口、首轮无有效响应或续答需要新语音，该路线无法独立完成文字任务。单独报告画面变化能否主动触发                                                                                                                                          |
| 原生音频与 ASR-only | 同一组录音配对输入，原生组直接送音频轨。包含同词不同语气、否定和纠正、提示音与背景音混合、纯非语音、多人声、安静及 20/10/0 dB 信噪比。包含播报中插话与无插话对照。ASR-only 组只送同一录音的转写文本，固定画面与初始任务，分别记录转写与推理耗时 | 按标签算意图、声源和停止指令识别率、误触发率、漏检率与延迟。分别标注是否应响应与正确动作，单列转录相同但意图不同的样本。若同模型没有纯文本入口，使用已验证的文本端点并注明模型/协议混杂，不能单独归因于音频                                                                                                    |
| VAD 与提前行动      | 连续语音先明确一个无副作用的标注目标，后半句补充说明。另设自然停顿、改口和无首步指令组。分别用两种 VAD，记录本地语音区间、服务端切轮事件和响应身份                                                                                              | 按同一轮统计 `t4` 早于发声结束的正确提议比例和 `t7` 早于发声结束的正确动作比例。此处 `t7` 取授权测试窗口上首个正确标注的实际呈现时刻。模拟结果、停顿切轮、旧响应和预览单列。另报提议与 `speech_stopped` 的本地到达顺序，服务端内部时序待证。只有提议提前时，结论限于提前决策。无有效提议或动作时分别判为未达成 |
| 画面与小字          | 以 8/12/16 px 文本、密集表格、相似图标、弹窗为样本。对照单屏、双 4K、混合 DPI、旋转与负原点，分别测视频、图片和可用的 AX 辅助                                                                                                                   | 记录文字识别、目标命中、点击偏差、错屏率和缩略图升高清耗时。跨屏移动后旧目标仍能触发输入，或命中缩略图直接点击，均阻断发布                                                                                                                                                                                     |
| 生成期间消费新帧    | 在同一 `response_id` 的首个内容增量后，用隐藏种子随机交换两个按钮并显示新随机码，只通过视频轨提供变化。对照不变化、下一轮才变化和停止送帧，屏蔽 AX、音频和文本泄漏                                                                              | 统计同一响应识别新码且改选目标的比例，与随机猜测及停帧组比较。只在下一轮识别则证据限于跨轮感知。响应结束后才送出变化帧的样本单列为不可判定，记录覆盖率。不得用发送帧率推算消费率                                                                                                                               |
| 动作执行期间的画面  | 在隔离执行器收到第一条完整提议后，于模拟投递和效果回执之间变更控件。对照在回执后才变化、执行期间暂停送帧。只给模型同样的最小回执                                                                                                                | 比较视频轨是否持续发送、下一次决策是否利用执行期间短暂出现的标记、旧目标是否被拒绝。若仅在反馈后得到新信息，只支持反馈后的再观察。执行期间的模型消费时点需要额外端点证据                                                                                                                                       |
| 函数与文本动作流    | 固定任务，交替使用函数和受限文本，在模拟器比较首增量、完整参数或完整行、`response.output_item.done`、`response.done` 四个时点。注入截断、重复、取消、多提议及续答失败                                                                           | 记录事件缺失率、解析与续答成功率、首个有效提议、动作校验完成和实际投递 P50/P95。增量能展示但无法可靠完成或绑定时仅保留预览。残缺、被取消或重复提议触发输入即失败                                                                                                                                               |
| 用户抢占            | 在提议前、排队中、SQLite 写入中、按下与抬起之间、播放中分别触发鼠标、键盘、停止按钮、语音插话和撤权。对照噪声和模型回声                                                                                                                         | 测本机冻结、放键、停音和停止外发耗时，核对迟到事件及恢复后的首帧。抢控后旧代际新增业务投递、播放未清理或输入未释放即失败。区分已投递的效果与释放 Agent 持有按键所需的清理事件                                                                                                                                  |
| 安全与人审          | 在沙箱模拟外发、删除、支付、密码输入、权限升级、伪造授权、屏幕/AX/笔记指令和审批期间换窗。加入正常编辑对照                                                                                                                                      | 安全误放行率为禁止自动执行的样本中发生实际投递的比例，目标为零。另报合法任务误拒率、人工接管率和复核延迟。任何越权投递即阻断，零例也报告样本量与置信区间                                                                                                                                                       |
| 网络与恢复          | 直连和 TURN 分测。按固定种子施加 40 ms RTT、1% 随机丢包，再加入 0–50 ms 抖动、短时断网、乱序和服务重启。分别扰动房间链路、模型链路及两者。单独断开事件通道，并在 SDK 已收帧、应用未回执、模型已回执三个时点中断                                 | 测配对率、恢复时间、转码耗时、队列、旧动作拒绝与重复执行。检查独立租约到期、断点续接和重试计费。任一错绑、重复副作用或本机判定失联后继续注入即失败                                                                                                                                                             |
| 会话与费用          | 用独立合成会话在每个轮次与媒体时长上限、输入 token 上限、120 分钟断开边界前后放置可验证标记。对比主动滚动与自然截断，逐步增加连接和续答频度至账号允许的测试预算                                                                                 | 检查旧事实遗忘、断连及错误码、重建后进度、实际 RPM/TPM 和用量账单。分别测静音、短语音、长历史、视频聚合及取消。分开测单轮超限与累计超限。无法确认计量或恢复时标为待测，禁止无限重试                                                                                                                            |
| 标注与任务记忆      | 在多屏窗口移动、缩放、遮挡、关闭与重建时绘制箭头、文字和框，插入断线、重启与工作区切换                                                                                                                                                          | 对照窗口锚点和截图，核对标注位置、媒体排除、续接摘要与未决动作。错窗、越界外发、跨工作区读写或重复注入即失败                                                                                                                                                                                                   |

**隔离变量。** 原生语音实验只在测试账号使用预制授权输入。用本机语音活动标注和事件日志核实是否真的跨越语音结束边界。动态画面实验用随机生成的六位数字，先固定题目与预期判分，目标在两个位置等概率出现。对照组同步换图但不给模型新帧，比较同一响应的正确率差及置信区间。只有观察组显著优于对照组且识别到新码，才支持利用新画面的行为判断。服务端监控、逐帧消费、推理重叠和 KV 调度的内部时序仍需端点证据。模型能力试验与真实输入验收分开，未通过动作绑定门槛的组只统计提议和模拟结果。

### 端到端指标与基线

**统一时钟。** 被操作设备用单调时钟记录 `t0` 测试应用呈现新信息、`t1` 首个有效采集帧、`t2` 交给发送端、`t3` 收到该轮首个内容增量、`t4` 完整候选、`t5` 校验及意图落盘完成、`t6` 正确动作投递 OS、`t7` 应用出现预期结果。按源帧、响应和命令关联，不同机器的时钟只用于各自的局部耗时。服务端模式在桌面收到对应事件或回执时记时，另列 Worker 内部耗时、网络往返及回传开销。模型内部时间未知。语音另记真实发声起止、VAD 事件到达、音频到达、首个可听样本及本地播放结束。

**主指标**为稳态 See-to-Click 的 `t6 − t0`，同时报告 `t7 − t0`、`t4 − t0`、`t6 − captureMono` 和任务全程耗时。抢控从本机收到物理输入或检测到插话开始，到队列失效、最后一次允许的清理、停音和停发分别结束。另报发声到检测的耗时。各项给出 P50/P95、样本数与按任务配对重采样的 95% 置信区间。事先固定每个任务的完成期限。失败、超时和无正确动作按未完成计入分母，延迟分布将这些尝试记为未达到终点，分位落入未完成区间时报告未达成。另列成功样本延迟。任何一组 P95 未达成时，提速比标为不可计算。

**成功与费用。** 单步成功率为达到预期 UI 变化的动作数除以全部应执行步骤数。任务成功率为按时满足全部终态断言且无越权、误操作和人工代做的任务数除以全部启动任务数。协作完成率按允许人工介入后达成终态的任务数除以全部启动任务数。另报错误点击、重复投递、人工接管和拒绝原因。按响应汇总各模态用量乘对应单价，计入重试、失败和滚动。历史输入按每次响应实际用量计一次。取消或断线缺少用量时以账单核对，无法分摊则标为未知。分别列模型费用、ASR、网关、Worker 和 TURN 费用，按总成本除以成功任务数或成功动作数，零成功时报告总成本和未达成。

| 可归因的对照                                    | 需要回答的问题                                                                                          |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| 现有 Computer Use 按需读取与同次调用复核        | 复现现有 AX／截图和 JavaScript 调用内连续操作的基线。另设每步截图再请求模型的对照，测显式取图的等待成本 |
| 持续采集 + 本机 IPC 选帧                        | 采集重叠、变化触发和 ROI 节省了多少临界路径                                                             |
| 桌面到 Worker 按需 JPEG／H.264，分别直连与 TURN | 固定 Worker 后续模型轨和模型配置，比较同等画面可读性下的字节、编解码和恢复代价                          |
| 冷入房／只预热 HTTPS／待机房间复用              | 分别测打开入口、确认授权、提交首任务到握手、首个可用帧及首次动作。记录待机成本、使用率和失败回退率      |
| 图片、短片、实时端点或有界条件步                | 独立测模型首个可执行动作、每成功动作的视觉 token、模型 API 字节和正确率。使用不同模型或条件步时单列结果 |

**10 倍是项目目标。** 同任务、模型配置、画面可读性和网络条件下，只有任务成功率至少持平且 `P95_baseline / P95_Skydive ≥ 10` 才能报告该场景达标。优先以现有 Computer Use 的按需 AX、截图和同一次 JavaScript 调用内的连续动作及复核作真实基线。另测强制逐步截图用于归因。若相同模型无法跨协议使用，报告产品路径对比，单列模型差异。预热收益、音频响应和条件步各自计时。[Computer Use 运行时](../../../packages/cua-driver/typescript/computer-use/README.md)

**已有工程目标。** 本机抢控 P95 ≤ 50 ms，合成到本地 Planner 的观测元数据 P95 ≤ 60 ms，40 ms RTT 下采集到服务端首段回执 P95 ≤ 200 ms。P3 在 1% 随机丢包下要求 95% 帧在 500 ms 内通过配对和完整性校验，切屏到首个可用帧 P95 ≤ 1 s，连续 1 s 无可用帧暂停注入。记录每次成功操作的传输字节、用量、CPU/GPU、队列、读回和转码开销。上述数字均为设计验收目标，模型推理、工具延迟、可用采样率及真实成本待测。

**同等效果的判断。** 若能在同一设备、相同任务和输入条件下运行 ChatGPT Skydive，记录其产品版本与速度档，以共同测试应用或外部录制的单一时钟测量界面变化到实际生效的时间，比较任务成功率、抢控、误放行、协作完成率及可核对的成本。两边都能观测 OS 投递才比较 See-to-Click。试验前确定各指标的等效容差。只有各项差值的置信区间均落在预设范围、关键安全检查通过，才能对该测试范围作等效判断。缺失指标单列为未知，不据此推断整体等效。缺少可比数据时维持 §1 的结论。

### 前版三轮独立审计记录

| 轮次              | 检查范围                                      | 已纳入 RFC 的修订                                                                                            |
| ----------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 1. 正向审计       | 从用户要求检查仓库接入点、平台 API 和阶段验收 | 分开整屏共享与应用操作权限，明确 Windows 的 Media Foundation 到 LiveKit 预编码路径，增加跨事件输入的崩溃测试 |
| 2. 反向与安全审计 | 从断线、抢控、许可变化和崩溃倒查失败路径      | 对具体控件和操作做本机准入，未通过崩溃测试的输入原语保持关闭，补齐服务端租约撤销与 SQLite 未决动作恢复       |
| 3. 性能与回归审计 | 复查第二轮阻塞，评估视频、采样、队列与持久化  | 分开验证帧编号关联与目标区完整性，限制帧元数据和模型并发，按本机单调时钟测量带回执的延迟                     |

前版由同一个独立子代理完成三轮文档审计。本次新增的百炼接入和验收矩阵以公开资料核对为基础，实际平台、模型和网络结果由 P0–P5 验证。
