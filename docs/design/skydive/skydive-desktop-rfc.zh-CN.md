# RFC：Qwen Code Skydive 桌面协作

[English](skydive-desktop-rfc.md) | [简体中文](skydive-desktop-rfc.zh-CN.md)

状态：提案。仓库基线：`7fcb9bc0c8f3`。Skydive 是工作名，交互和协议由 Qwen Code 实现。

## 1. 用户体验与设计依据

用户在 **Qwen Code 桌面版 Web Shell** 点击 **Skydive**，选中支持视觉输入的模型，分别确认要共享的整块显示器、可操作的应用和数据目的地，再启动任务。共享屏幕上的可见内容都会进入画面，应用白名单单独限制键鼠、AX 与窗口标注。比如用户要求「在第二块屏幕上圈出文档的导出按钮」，Skydive 先把副屏提升为高清、结合可访问性树找到控件，再用 `ink` 画一个随文档窗口移动的框。用户动鼠标可接管，点 **继续** 后，模型从新观测和已执行记录接着做。点击 **停止**、关窗口或退出桌面宿主即撤销会话。启动时始终关闭，普通 Web Shell、LAN/手机入口和通用 Agent 工具均无启动权限。

沿用调研中的三进程拓扑、持续感知、媒体与控制分轨、主副屏拼接、共享控制及分类型回执。第二篇的四张图分别对应串行基线、连续视听、并行时序及回执语义。第三篇的三张图分别对应进程边界、WebRTC 流与抢控。OpenAI 发布页确认持续感知和实时护栏。具体协议、框架和客户端机制来自静态分析。视觉特征复用、增量 KV 注入以及各层提速归因仍是推断，本文将推理能力绑定到实际可用的模型 API。 [分析 1](skydive-analysis-1.md) · [分析 2](skydive-analysis-2.md) · [分析 3](skydive-analysis-3.md) · [OpenAI 发布页](https://openai.com/index/meet-skydive/)

| 当前仓库                                                                                                                                                                                        | 本 RFC 的接入点                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Desktop](../../../packages/desktop/README.md) 用 Tauri 2 启动独立的 `qwen serve`，在回环地址加载 Web Shell。[原生入口](../../../packages/desktop/src-tauri/src/main.rs) 已有来源检查           | 在 Web Shell 增加按钮、状态和任务面板。Tauri 管理原生引擎、启动确认和私有通道。沿用 `require_runtime_origin`，增加当前受管 daemon 精确 origin、窗口和导航代际校验                                                                                                                                                                                      |
| [CUA Driver](../../../packages/cua-driver/README.md) 已有 macOS/Windows 运行时、嵌入式授权、快照令牌和动作结果                                                                                  | 复用语义快照及结果的设计与测试样例。第一版执行器由 Skydive 原生引擎唯一持有，避免两个执行器同时注入                                                                                                                                                                                                                                                    |
| [Live Host](../../../packages/live-host/README.md) 与 [Qwen Live](../../../packages/qwen-live/README.md) 具备独立的语音和本地记忆链路                                                           | 借鉴采集、取消、SQLite 模式。Skydive 由桌面 Host 生命周期管理，拥有独立会话与数据库                                                                                                                                                                                                                                                                    |
| [模型能力](../../../packages/core/src/models/types.ts) 有 `capabilities.vision`。现有 [Chat 适配](../../../packages/core/src/core/openaiContentGenerator/converter.ts) 能转换图片及部分视频输入 | 桌面专用 Planner 在当前桌面拥有且受信任的 workspace 内，复用 [createRuntimeContentGeneratorView](../../../packages/core/src/models/content-generator-config.ts) 的隔离路由及 provider 转换，冻结 provider、endpoint、model 和凭据引用。失去信任或路由变化时结束运行。按 provider、endpoint、model 验证真实能力。模型配置页保留为用户唯一的模型选择入口 |

## 2. 架构与部署

```mermaid
flowchart LR
  subgraph Client["用户设备 · 当前登录图形会话"]
    UI["Web Shell<br/>点击 / 任务 / 状态"]
    Host["Tauri Host<br/>授权确认 / 原生进程管理"]
    Helper["热键 Helper<br/>唤起界面 / 停止"]
    Engine["原生引擎<br/>拼屏 / AX 或 UIA / 键鼠 / Ink"]
    DB[("本机 SQLite<br/>任务 / 笔记 / 回执")]
    Local["本地 Planner<br/>qwen serve 桌面私有入口"]
    UI -->|"受限 invoke"| Host
    Host <-->|"控制 IPC + 生命周期"| Engine
    Helper -->|"只唤起或停止"| Host
    Engine <-->|"单写者"| DB
    Engine <-->|"私有 IPC：选帧 / AX / 动作"| Local
  end
  subgraph Service["可选自部署推理服务"]
    Gateway["认证与会话信令"]
    RTC["LiveKit + STUN/TURN"]
    Remote["服务端 Planner<br/>RTC 订阅 / 解码 / 选帧"]
    Gateway --> RTC
    RTC <--> Remote
  end
  Host -->|"HTTPS 会话申请"| Gateway
  Engine <-->|"H.264 RTP 上行<br/>DataChannel 双向"| RTC
  Local -->|"用户选定的本地或云端模型 API"| Model["多模态模型"]
  Remote -->|"已绑定服务端模型 API"| Model
```

| 部署                   | 感知到 Planner                                                                                  | Planner 到模型                                                                                                                                   | 凭据与状态                                                                                                                                                      |
| ---------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **本地独立部署，默认** | 私有 IPC 发 1 张合成图或 ROI（感兴趣区域）及 AX 差分。连续采集在原生进程内完成。**无需 WebRTC** | 使用现有 provider 适配。模型端点可以在本机，也可以在云端，启动页显示真实去向。端点在本机时支持离线运行                                           | Qwen 凭据由本机 daemon 解析。SQLite 在桌面设备                                                                                                                  |
| **服务端部署**         | 本机原生引擎推 H.264 到自部署 LiveKit。远端订阅者选帧并经 DataChannel 对账                      | 服务端用预配置的模型别名和凭据。桌面仍须在 Qwen 中选一个有效视觉模型，服务端校验其与已登记的 provider/模型映射一致。两端模型路线都冻结到会话结束 | 用户通过桌面连接预登记、经 HTTPS 验证的服务，服务单独认证其账号及注册设备。Qwen API key/OAuth token 留在本机。服务只保留会话期内有界上下文，SQLite 仍在桌面设备 |

本地模式可以用独立的签名原生组件与现有 Qwen 桌面安装组合运行，服务端模式只迁移 Planner 和媒体基础设施。采屏、键鼠注入、系统权限、标注与持久状态始终属于被操作设备。部署选择是明确的用户操作，失败后暂停并展示当前端点，由用户决定是否切换。Planner 只接收 Skydive 的封闭动作协议。通用工具、Shell、脚本、凭据读取和任意文件访问均不暴露给 Planner。

## 3. 宿主、热键与会话建立

- **桌面入口**通过新增的 desktop-only Tauri capability 发起启动意图。一次性申请绑定受信任主 frame、`runtimeId`、workspace、origin、`navigationEpoch` 和授权清单，确认时二次核对，导航或工作区改变即作废。Host 要求受信任原生确认窗口展示屏幕、应用、模型和目的地，用户确认后才启动采集。Host 通过启动时新建的私有继承通道给受管 daemon 提供桌面能力，与 [runtime.rs](../../../packages/desktop/src-tauri/src/runtime.rs) 的 stdout/stderr 日志通道独立。常规 HTTP/RPC、LAN 及共享 workspace 令牌无法访问。原生引擎的 UDS / Windows named pipe 仅开放给当前用户，使用 OS 对等身份验证与 Host 传递的一次性启动随机值。仅向指定子进程通过继承端点交付随机值，Host、Planner 和 Helper 分别持有会话管理、动作提议和唤起/停止的接口。任一受管组件失联或被替换时撤销租约。密码输入、权限配置与确认界面由用户在 OS/原生 UI 处理。
- **macOS** 的 Swift `Skydive.app` 随桌面安装发布签名和公证包，经 Host 校验发布签名与协议版本后启动，持有屏录、AX 和输入监听许可。可选沙箱热键 Helper 通过 `SMAppService` 注册用户级 LaunchAgent，经受信任的 XPC 对端只唤起桌面入口或触发停止。**Windows** 使用同等职责的签名用户态助手与 `RegisterHotKey`，自启仅在用户启用后注册。快捷键冲突时请用户改键。热键唤起后仍需在桌面点击启用，退出或更新先停止会话，释放输入，再替换签名组件。 [Apple SMAppService](https://developer.apple.com/documentation/servicemanagement/smappservice)
- **远端会话**由 HTTPS bootstrap 返回短时、单房间、限定角色的 LiveKit 访问票据，媒体只发给明确披露的 LiveKit 服务和该任务 Planner。为客户端显式开启 `canPublish`（已同意的屏幕/麦克风源）与 `canPublishData`、关闭 `canSubscribe`。Planner 只订阅该源和发送数据，显式禁止媒体发布。两方都无房间管理和录制权限。按标准 LiveKit 信令建连，客户端核对 `sessionId`、会话代际、预期对端和 `stateRevision`，授权确认且校验成功才发布内容。后续阶段可在用户打开配置面板后做无媒体的短时信令预热，失败刷新票据并完整建连。WebRTC 仍要走 ICE/DTLS，预热收益以实测为准。DataChannel 使用定向可靠消息，应用层每包 ≤ 8 KiB，大消息走单独的有界传输。逐帧配对采用不重传的小包，AX 全量与任务快照单独限流，控制与心跳按独立队列优先处理。控制心跳丢失、队列超时或断线即本机暂停。停止时设备先停采集、清队列并离开房间，服务端撤销任务租约、取消模型请求并回收房间。旧房间的业务代际只用一次，服务端停止续签和任务订阅。客户端失联时由服务端租约独立到期，回收任务与模型连接。短时票据的过期只用于限制加入窗口，恢复需用新会话代际并重新验证权限。 [LiveKit 权限与票据](https://docs.livekit.io/frontends/reference/tokens-grants/) · [LiveKit 数据包](https://docs.livekit.io/transport/data/packets/)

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
- **桌面标注**使用 `ink.begin`、`ink.points`、`ink.commit`、`ink.clear`。支持矢量框和逐点 `x,y,pressure,t`，归一化压力 `[0,1]` 映射笔宽。帧中的初始坐标转换为目标窗口局部坐标，独立 CanvasWindow 全进程合计最多 32 个，另提供按显示器的透明覆盖层。预览允许增量渲染，点数、尺寸、速率与生命周期受限。InkTracking 以进程世代及本机窗口实例作为锚点，AX/屏幕采集/窗口枚举无法唯一配对时拒绝创建并清除旧锚点。跟踪粒度为窗口。根据窗口移动、缩放、跨屏 DPI 或旋转更新变换，最小化、遮挡和失去身份时隐藏或裁剪，关闭即清除。覆盖层默认穿透输入，过滤出媒体通道，独立宿主与引擎的窗口分别验证排除。原生确认、锁屏、受保护焦点或安全监控未知时，在编码与网络发送前撤下采集/AX/音频，丢弃待发送内容并取消模型请求。已经离开设备的内容无法收回。确认卡与 Ink 分属不同原生窗口，用户可一键清除，Ink 不能覆盖安全指示或充当确认按钮。

## 5. 观测、动作与抢控协议

```mermaid
sequenceDiagram
    actor U as 用户
    participant H as Web Shell / Tauri
    participant E as 原生引擎
    participant P as Planner
    participant M as 视觉模型
    U->>H: 点击 Skydive，确认范围、模型和目的地
    H->>E: 授权当前会话
    par 持续感知
        E->>P: 画面 f41 + AX 差分
        P->>M: 基于 f41 的选帧或视频观测
    and 用户可随时接管
        opt 用户接管或按下停止
            U->>E: 物理输入或停止
            E-->>P: NACK，撤销旧代际，附回执水位
        end
    end
    M-->>P: 增量输出，完成一行动作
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

- **观测身份**由引擎生成并保存短期索引，包含 `sessionEpoch, taskRevision, controlEpoch, frameId, displayEpoch, captureMono, axRevision`、授权范围和目标窗口指纹。Planner 只将实际用于该次模型请求/流式决策的观测绑定到动作，由适配器封装，模型文本不授予观测身份。执行器还检查当前前台身份、目标坐标/元素、权限与近期关键区域变化，视频时间戳只用于归因。超过临时执行预算时，只有近期新帧证明授权、目标和相关区域仍匹配才允许计划继续，关键区域无法证明时重规划。每条命令有硬截止时间，审批也不能延长旧命令的期限。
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

## 7. H.264 与多模态接口

| Provider 能力                              | 输入路径与收益                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 图片 + 文本 + 可验证的动作输出，最低门槛   | 本地 Planner 直接选最新帧/ROI。远端 Planner 解码 H.264，再以 `image_url` 等接口发选帧。H.264 可降低桌面到服务的带宽占用，模型侧的请求字节和视觉 token 由变化检测、ROI、限频和历史预算控制                                                                                                                                                                               |
| 已验证接受 MP4/H.264 的视频文件接口        | 对需要时间上下文的任务，用短窗口（起始 0.5–1 s）封装含独立关键帧的 H.264 MP4。有符合目标 profile 的完整码流及关键帧时直接封装，仅有像素缓冲时单独编码，按端点支持以内联或私有可撤销上传发 `video_url`。持续动作以可定位的当前帧作为执行依据，视频只提供时间上下文。计入切片等待、编码、上传及抽帧成本。实测端点能抽到足够的变化证据，并与同模型图片路径对照有收益才开启 |
| 已验证支持持续视频输入和观测引用的实时接口 | 按官方输入协议提供媒体，支持直接接视频的端点可省去图片重编码。流式模型若无法证明动作引用了哪次观察，则只能在 Web Shell 内提供建议或标注预览                                                                                                                                                                                                                             |

以模型注册信息初筛，再用合成图和合成指令探测实际端点的视觉及动作能力。按组合缓存并在配置变化后重测。单一模型需同时满足条件。端点只支持图片时直接走第一档，任何降级仍须符合已确认的数据目的地和媒体类型。 [Model Studio 多模态 API](https://help.aliyun.com/en/model-studio/qwen-api-via-openai-chat-completions)

服务端模式在 Swift App 内嵌锁定版本、验签的 `LiveKitWebRTC.framework`（公开 XCFramework 的 macOS slice），由 LiveKit Swift SDK 的 `BufferCapturer` 投递合成缓冲，优先协商 H.264 与 VideoToolbox 硬编。Windows 用 Media Foundation H.264 MFT，把 Annex B access unit 交给 LiveKit Rust SDK（≥ 0.7.53）的预编码输入。IDR 携带 SPS/PPS，转发 SDK 的关键帧与码率反馈。硬编不可用时，仅在满足资源和延迟门槛的设备上回退软编。两端使用单空间层、关闭 simulcast，按一条媒体轨一次编码并验证无 B 帧。P3 使用固定上限与标准 WebRTC 拥塞反馈，关键帧用于解码恢复及切屏。P5 测试自适应帧率和副屏分辨率。起始预算 1080p 合成、8–15 fps、0.8–3 Mbps，编码与模型采样分离。积压时只替换尚未编码的旧帧，已编码的视频由 WebRTC 处理丢包和关键帧恢复。语音作为末期能力，需独立麦克风授权及经验证的音频模型能力。远端走 Opus，本地仍走 IPC。 [LiveKit Swift 分发](https://github.com/livekit/client-sdk-swift-xcframework) · [BufferCapturer](https://docs.livekit.io/reference/client-sdk-swift/documentation/livekit/buffercapturer/) · [VideoToolbox 低时延](https://developer.apple.com/documentation/videotoolbox/encoding-video-for-low-latency-conferencing) · [LiveKit 预编码发布](https://docs.livekit.io/transport/media/pre-encoded/) · [Media Foundation H.264](https://learn.microsoft.com/en-ca/windows/win32/medfound/h-264-video-encoder)

帧与动作必须精准关联。Windows 可使用 LiveKit 原生帧元数据，macOS 优先探测同等 API。若锁定 Swift SDK 版本缺公开接口，第一版在合成画布保留小型高对比帧标记区，本机写入媒体代际与帧编号，远端解码定位后裁掉该区域，使用完整性校验及有限时间、数量的 join 缓冲，与 DataChannel 同编号元数据严格匹配，禁止靠到达顺序关联。配对包仅含媒体代际、帧编号、引用与布局版本，≤ 256 B。标记不可读或缺元数据时丢弃观测。丢包后即使标记可解码，目标区仍可能由旧帧补齐。接收端须能区分可执行帧和损坏或无法判断的帧。后者仅供预览，等待新 IDR 与可验证的新观测恢复执行。若 SDK 无法提供恢复依据，视频仍可预览。需要继续操作时，使用同一会话的认证连接，按需将新图、观测编号和图像摘要作为一条消息补送，等待端到端验收后启用该降级路径。原参考的 H.264 SEI/NTP 可做分段测速验证，跨编解码与 TURN/SFU 转发验证通过才依赖它传递诊断数据。配对无误才能执行远端建议。 [LiveKit 帧元数据及 SDK 支持](https://docs.livekit.io/transport/media/frame-metadata/)

**背压**。每块屏幕仅保留最新采集缓冲，GPU 上缩放和拼接，CPU 仅按需读回合成图或 ROI。每个模型会话最多一个在途请求和一个待处理最新观测，控制或显示器代际改变立即取消。服务端为订阅者、配对缓冲、模型并发和等待时间设有界额度，超额拒绝新会话。先降低副屏质量和模型采样频率，保护主屏小字可读性和抢控。

## 8. 分阶段交付与验收

每阶段以独立小 PR 交付，先合可测试的契约与组件，再打开产品入口。各平台 release gate 通过才面向该平台发布。

| 阶段                | 交付                                                                  | 必须通过                                                                                                                                            |
| ------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0 可行性           | 两个平台签名样机、媒体与模型探针、测试目标应用                        | 真机多屏与 AX/UIA 对齐、权限拒绝与撤回、覆盖层排除、在按下与抬起间终止引擎后的 OS 输入状态、H.264 编码及解码帧配对。实测一条已配置视觉模型路径      |
| P1 Mac 本地闭环     | Tauri 入口、Swift 引擎、SQLite、图片 Planner 与受限键鼠               | 未点击时零采集/注入/推理。选屏、切主屏、人工抢控、重启去重、常见应用对账及本地模型离线操作。用真实 provider 与故障注入分别验证                      |
| P2 标注与热键       | Mac InkTracking、32 CanvasWindow、独立 Helper                         | 改 DPI、旋转、跨屏拖动、遮挡、同名窗口、窗体销毁与重建。第 33 个请求拒绝。标注不进模型帧、不抢焦点，热键只唤起或停机                                |
| P3 服务端           | 自部署 LiveKit/Planner、短时票据、H.264/帧绑定、远端恢复              | 实际 ICE/TURN 与弱网下的帧关联、会话隔离、配置不符拒启、重新授权。乱序、丢帧和解码补偿测试须零误配并达可用率门槛。确认码流与解码选帧后真实 VLM 回路 |
| P4 Windows 同等能力 | 签名 Windows 引擎与本地/远端适配，UIA、绘图、热键、存储及终止语义对齐 | 混合 DPI 与可见性、UAC/锁屏拒绝、WGC 排除、两条部署路径真实 E2E。Windows 达标后与 Mac 同为支持平台                                                  |
| P5 性能增强         | 带宽调节、按需预热、MP4/H.264 与实时语音/视频适配                     | 各能力独立测量，达不到收益或兼容性门槛时关闭该可选能力                                                                                              |

**安全验收**覆盖伪造 UI/IPC 启动、旧会话或重复命令、AX 基线丢失、审批等待期间窗口和授权变化、模型从画面或笔记接收指令、锁屏/权限被撤、焦点掉进密码框、进程崩溃及断网。将共享范围作为媒体和执行两侧的验收条件。对共享的显示器提示其可见内容会出站，原生安全界面或监控不可用时暂停。默认无云端历史物化、无原始媒体持久化。服务与外部模型为分别披露的信任边界，部署方需验证上游保留策略。

**性能验收**使用同一模型、同一份样例任务、固定屏幕与网络条件比较同步截图基线、IPC、直连 RTC 与 TURN。记录 P50/P95/P99 的捕获、合成、编码、网络、解码、抽帧、模型首 token、意图落盘、提交、UI 反馈和 See-to-Click。用本地单调时钟测量真实依据帧的 Observation Age，以每成功动作的视觉 token、图像传输量和任务成功率一起判断。初始 P95 工程目标为本机抢控 ≤ 50 ms、合成帧到本地 Planner ≤ 60 ms、受控 40 ms RTT 下采集到收到服务端 `frame_ready(frameId)` ≤ 200 ms。第三项包含回执回程，按本机同一单调时钟计算。抢控从检测到用户介入计到执行闸门关闭且 Agent 自有键释放完成，在 fsync、AX 阻塞、弱网与 32 个 CanvasWindow 并发时复测。静态低频任务也报告 H.264 大于按需 JPEG 的情况。测试持续静止、滚动、双 4K 合成与 AX 高频变化，记录队列等待、读回带宽、CPU/GPU、内存、丢帧和转码开销。分别比较桌面到 Planner 的 H.264/JPEG 线上字节和 Planner 到模型的字节及 token。P3 用带动态标记和动态目标区域的测试画面，在 40 ms RTT、1% 随机包丢失的直连和 TURN 场景测帧配对。初始目标是 95% 帧在 500 ms 内通过配对和完整性检查，切屏到首个可用帧 P95 ≤ 1 s，连续 1 s 无可用帧即暂停注入。P0 固化基线和目标机器，端到端速度与成功率必须有实测证据，调研数字不作为发布承诺。

### 三轮独立审计记录

| 轮次              | 检查范围                                      | 已纳入 RFC 的修订                                                                                            |
| ----------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 1. 正向审计       | 从用户要求检查仓库接入点、平台 API 和阶段验收 | 分开整屏共享与应用操作权限，明确 Windows 的 Media Foundation 到 LiveKit 预编码路径，增加跨事件输入的崩溃测试 |
| 2. 反向与安全审计 | 从断线、抢控、许可变化和崩溃倒查失败路径      | 对具体控件和操作做本机准入，未通过崩溃测试的输入原语保持关闭，补齐服务端租约撤销与 SQLite 未决动作恢复       |
| 3. 性能与回归审计 | 复查第二轮阻塞，评估视频、采样、队列与持久化  | 分开验证帧编号关联与目标区完整性，限制帧元数据和模型并发，按本机单调时钟测量带回执的延迟                     |

同一个独立子代理完成三轮文档审计。真实平台、模型和网络条件下的执行结果由 P0–P5 验收。
