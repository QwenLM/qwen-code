本文基于对本地二进制产物（Skydive.app与SkydiveHelper.app）以及宿主 Electron 包（app.asar）的静态逆向分析，梳理它的整体设计与工程取舍，抛砖引玉。


## 同步截屏的问题

早期的桌面端 Computer Use 方案大多采用同步请求模型：客户端截一张静态图编码上传，等模型返回一步坐标或文本动作，本地执行后再等画面稳定，接着截下一张图。这种做法在真实桌面场景下有三个限制：
 * 多轮往返延迟高：每次操作都要经历截图编码、HTTP 上传、模型完整生成以及等待 UI 稳定。哪怕只是完成一次跨窗口复制或填表，累计耗时也会明显拉长，交互很难连续。
 * 多屏分辨率与 token 预算难以兼顾：用户外接多台高分辨率显示器时，把全部屏幕原图送给模型会让视觉 token 开销和带宽迅速上升；如果整体等比压缩，小字号文本和密集控件又会模糊。
 * 实时桌面存在人机输入冲突：浏览器自动化可以跑在后台无头标签页里，但桌面 agent 直接工作在用户当前的桌面上。用户在操作过程中一旦移动鼠标或者敲下快捷键，模型基于上一帧画面算出来的坐标就会点偏，甚至把按下的修饰键留在系统状态里。

Skydive 的架构基本围绕这三个问题展开。


## 进程架构

Codex 的桌面端宿主ChatGPT.app是一个 Electron 应用，但 Skydive 没有把屏幕采集和输入注入逻辑写进 Electron 进程，而是拆成了三个独立进程协同运行。



![Skydive 三进程拓扑与云端连接](./static/analysis-3-pic-1.jpg)
 * 宿主进程（ChatGPT.app）：负责版本分发、配置托管与界面入口。启动时宿主会提取内置Skydive.app的CDHash，同步到~/.codex/skydive/Skydive.app后执行--verify --deep --strict验签；同时在/tmp/codex-skydive-*/settings.sock监听 Unix Domain Socket，通过随机生成的一次性 token 鉴权后，与 Skydive 收发 NDJSON 控制消息。Codex 设置页里关于 Skydive 的配置项并不是在 Electron 中写死的，而是由宿主向 Skydive 拉取描述结构（如开关与滑块等控件定义）动态渲染，用户修改后再回传给原生进程。
 * 热键守护进程（SkydiveHelper.app）：体积只有 255 KB 的后台 LaunchAgent，开启了 App Sandbox。它开机常驻，通过 Carbon API 注册全局热键，支持临时借用系统自带的 Spotlight 或输入法切换快捷键，并在退出时归还。主程序尚未运行时，用户按下快捷键即可由 Helper 拉起主程序；双方建立 XPC 连接时，Helper 会校验对端的代码签名与版本号。
 * 核心引擎（Skydive.app）：约 18.2 MB 的原生 Swift 与 Metal 二进制文件，开启了 Hardened Runtime 但未启用 App Sandbox，以便直接申请屏幕录制、辅助功能等系统权限。版本升级时，宿主先向运行中的主进程发送update-if-idle等当前会话空闲退出，再调用--retire-agent注销旧版 Helper，随后完成原子替换。

登录鉴权方面，Skydive 没有另起一套 OAuth 流程，而是直接拉起codex app-server子进程通过 stdio JSON-RPC（account/login/start等方法）复用宿主凭据，再从后台接口查询服务节点路由（aeonId）和账户额度。


## REALTIME/SD 建连与预热

为了让屏幕画面、语音和桌面操作处于同一条低延迟通路上，Skydive 内嵌了LiveKitWebRTC.framework，将主链路建在https+skydive-v1://chatgpt.com/realtime/sd上，请求头带有User-Agent: Skydive/1.0 (macOS) SkydiveEvents/1、Authorization与ChatGPT-Account-Id。



![传统轮询方案与 Skydive 实时流方案对比](./static/analysis-3-pic-2.jpg)
与标准 WHIP 直接发送application/sdp不同，Skydive 把会话初始化和 SDP 协商合并到了同一次application/jsonPOST 请求里，整包上限为 10 MiB。请求中的session字段承载不超过 8 MiB 的SkydiveAppBootstrap（其中state_snapshot上限 7 MiB，context自定义指令上限 32 KiB），transport字段放本地生成的 SDP offer，同时附带instant_connect与路由节点dot_id：

POST /realtime/sd (Content-Type: application/json, <=10MiB)
Req: {"session": {"model":"...","context":"...","state_snapshot": ... },"transport": {"type":"offer","sdp":"..."},"instant_connect":true}
Resp: {"session": {"id":"..."},"transport": {"type":"webrtc","sdp":"..."} }



在媒体与传输层上，客户端做了三项针对首帧时延的设定：
 * 固定编解码与输入格式：媒体协商锁定 Opus 音频（48 kHz 立体声 PCM）与 H.264 视频，在初始化参数中硬编码开启WebRTC-ForceDtls13、WebRTC-IceHandshakeDtls和WebRTC-Sctp-Snap，将 DTLS 1.3 握手并入 ICE 连接检查阶段。
 * 带外预协商 0 号通道：从LocalPeer创建通道的调用链可以看到，Skydive 显式传入了isNegotiated = true、channelId = 0与空标签""，即直接绑定 SCTP 0 号流作为 JSON 控制通道，省去标准 DCEPDATA_CHANNEL_OPEN的往返握手。
 * 预热票据与 STUN 拒绝回退：为了跳过唤醒时的 HTTP 信令等待，客户端通过WebRTCReservation提前取回一组包含sdp、DTLS 密钥证书、answer、sessionID与dotID的预留票据，加密保存在本地 SQLite 的rtc_reservation表里。下次启动直接复用该票据发起 ICE；若服务端已过期回收，ICE 阶段会直接返回STUN BINDING错误拒绝连接，客户端识别后自动退回常规的POST /realtime/sd建连。


## DATACHANNEL 协议与帧级测速

SCTP 0 号流打开后，客户端并不会立刻进入就绪状态，而是先等服务端发来session.created事件，核验其中的会话 ID、状态版本号（state_revision）与历史会话编号是否和 HTTP answer 一致，校验失败直接关闭连接。
通道上的消息按事件类型走 JSON 双向流，有几条明确的工程约束：
 * 消息上限与分片重组：DataChannel 单条 JSON 事件严格限制在 65,536 字节（64 KiB）以内，用户输入input.text.append限制在 1 到 8,192 字节。超过单包上限的状态变更（memory.update.chunk）、历史分页（memory.history.page）以及最大 8 MiB 的媒体附件（memory.attachment.chunk），都会拆成带index、count与data字段的分片顺序传输，不允许交错发送。
 * 流式增量指令：服务端通过computer.commands持续推送带op（begin、delta、ready或cancelled）的增量更新，文本输入和桌面画笔在delta阶段就开始渲染；高危动作前先推送computer.safety.started与computer.safety.finished。客户端则回传computer.command.results、computer.input.nack以及按需拉取的记忆分片。
 * SEI 时钟锚定与 12 阶段测速：编码后的每帧 H.264 数据会在 SEI 元数据里写入采集时刻的 NTP 毫秒时间戳（input_video_capture_ntp_ms）。服务端下发computer.commands与帧遥测事件时原样带回该时间戳，客户端的AVASTiming模块据此把端到端耗时拆解到 12 个阶段，再通过telemetry.report批量回传。

DataChannel 核心事件与全链路测速阶段如下：

下行事件: session.created | computer.commands (begin/delta/ready) | computer.safety.* | memory.*.request
上行事件: input.text.append | computer.command.results | computer.input.nack | telemetry.report
耗时拆解: inputPreparation -> videoQueueToSend -> sendToFirstToken -> firstToken -> betweenTokens
     -> submitToAccepted -> acceptedToReady -> submitToReady -> captureToReady -> readyToStart
     -> waitToInject -> execution


## 多屏拼接与 AX 树

为了在多显示器环境下控制视觉带宽同时不丢失细节，Skydive 结合了主副屏拼图和结构化无障碍树（AX）两种机制。
多显示器拼图（MultiDisplayComposition）没有把所有屏幕按原始尺寸横排，而是把鼠标当前所在的显示器作为高清大图，用红框标出状态，其余显示器压缩成侧边缩略图条放进同一帧画面。如果模型判断目标窗口在副屏上，只需要向对应缩略图坐标发一次移动并点击，就能把那块屏幕切换为主高清视图。为了避免切屏瞬间出现错位点击，本地的DisplayFrameFence会在切屏时递增画面代际，直接拦截基于旧屏幕坐标生成的过期动作（StaleDisplayInput）。
在视频流之外，Skydive 也维护了一套完整的 AX 树通道。AXEnablementAssertion会主动为 Electron 或 Chromium 进程开启无障碍树支持；随后ComputerUseCore对树结构执行 9 项精简，包括将标题关联到对应控件，拍平冗余布局容器，裁剪不可见子树，并把链接转成简短的 Markdown 文本，最后只把与上一版对比出来的增量变化（diff）喂给模型。
Codex 在浏览器自动化（cua_repl）里也把用 Swift 写的ComputerUseCore编译成了 Wasm 模块复用。放到一起看就很清楚了：原生桌面端与浏览器端底层共享了同一套 Swift 树压缩和 diff 算法，以此保证模型在不同平台上看到一致的结构化上下文格式。


共享控制

在桌面执行层面，为了兼容普通应用、全屏窗口以及锁定鼠标指针的软件，Skydive 支持CGEvent、CGEventPointerLock、IOHIDPostEvent和IOHIDManager四种输入后端，并按系统自身的 IOHID 指针加速曲线对相对位移做插值（TimedPointerMove）。自动输入文本期间，内置的PeriodSubstitutionGuard会临时关闭系统“连按两下空格变成句号”的设置。
针对实时桌面最容易遇到的人机输入冲突，Skydive 设计了一套共享控制（Shared Control）机制。



![人机共享控制与冲突中断流程](./static/analysis-3-pic-3.jpg)
 * 双光标分离：系统将用户物理指针位置与模型的虚拟光标（SkydiveCursorView）拆开渲染，由VirtualInputRouter判定事件发往目标桌面应用、Skydive 悬浮面板还是系统菜单。
 * 物理输入抢占与回退：客户端通过EventTap持续监听本地物理键盘和鼠标。一旦检测到用户介入，立即释放之前按住的所有修饰键和鼠标按钮，进入一段静止等待期，并通过 DataChannel 向云端发送computer.input.nack，要求模型丢弃队列里尚未执行的后续指令，等看到用户操作后的新画面再重新规划。
 * 焦点防窃取与密码框保护：SecureInputFocus会检查系统是否处于密码输入等安全输入状态，防止在受保护上下文中误注入；SystemFocusStealPreventer则用于拦截后台进程或ViewBridge辅助服务在执行过程中抢走前台焦点。
 * 人工确认与点击缓冲：除了云端推送GuardianCard让用户审批高危动作外，本地还支持ClickPacing，在部分点击执行前弹出短暂的倒计时复核提示，方便用户随时拦截。

在系统调用层面，二进制中还存在一个SoftLink模块。它会在运行期遍历已加载的系统框架和私有框架（如WindowServerSPI和AccessibilitySPI），读取__LINKEDIT符号表并用SipHash匹配导出符号名，动态绑定函数指针，从而不在二进制文件里留下明文的私有 API 名称。


## 本地存储与 VFS

Skydive 的任务状态和上下文记忆以本地 SQLite（user_version=4）为主存储，而不是全部实时托管在云端。数据库里包含带乐观锁版本号的state表与pending待发送队列，用来保证断网重连时的状态一致性。
模型可以通过本地虚拟文件系统（VFS）读写任务级笔记（如task1/notes.md）或跨会话共享记忆（memory.md、preferences.md），内容以密文保存在files表中；历史截图（jpeg）和音频片段（wav）则封装在history_blobs表里，单条上限 8 MiB。当模型需要回溯更早的上下文时，云端再按页或按分片发起拉取：

VFS 笔记命令: list | read | write | append | search | patch -> 密文存本地 files 表
历史分页拉取: memory.history.request  -> memory.history.page
附件分片拉取: memory.attachment.request -> memory.attachment.chunk (上限 8 MiB)



这套设计与 Codex 在服务端和 CLI 端把history与notes工具交给模型自主检索的思路基本一致，桌面端只是额外加上了本地密文落盘和按需分片回传这一层边界。


## 桌面标注、权限与远控

 * 桌面标注层与 Metal 渲染：模型除了键鼠操作，还可以调用ink指令在桌面透明覆盖层或独立CanvasWindow（最多 32 个）上绘制矢量框或压感笔迹，底层InkTracking会随目标窗口移动自动更新标注坐标。入口悬浮胶囊则使用BlossomSurface.metal和DockMotionBlur.metal着色器，将麦克风实时计算的 FFT 频谱能量映射为玻璃表面的色彩波动与展开时的运动模糊。
 * 引导式权限配置（SkyPermissions）：由于 macOS 的辅助功能与屏幕录制授权路径较深，Skydive 专门实现了一个观察模块，通过无障碍接口读取“系统设置”当前所在的页面或认证弹窗状态，并在系统设置窗口旁展示带指示箭头的引导浮窗，提示用户把应用图标拖入权限列表。
 * 跨机远程桌面模块（RemoteDesktop）：二进制内部还完整实现了基于 TLS 证书摘要配对的远控链路（RemoteDesktopPairing、RemoteDesktopPeer和RemoteInputExecutor）。它与本地执行器共享同一层抽象，可以把另一台主机的 H.264/H.265 音视频流拉到本地播放，并将模型指令转发过去执行。
 * 编译期日志点混淆：在__oslogstring段中，大多数日志文案在编译期已被替换成类似log[24579732a7739189470a] [0]=%@的 20 位十六进制哈希索引，在保留排障定位能力的同时避免发布包泄露内部上下文。


## 小结

从逆向看到的整体设计来说，Skydive 并不是在传统截图脚本上做小修小补，而是直接按实时音视频客户端的标准重构了整条 Computer Use 链路。WebRTC 预热建连、主副屏拼图配合帧代际栅栏、人机共享控制下的物理输入NACK，以及和浏览器端共用的ComputerUseCore，这些取舍在工程上都比较克制且务实。
相对的代价在于它与 macOS 26 及私有系统接口绑定很深，几乎没有跨平台复用的空间，每次系统大版本更新都会带来不小的适配维护成本。如何在底层系统能力与跨平台可维护性之间平衡，大概是桌面端 agent 接下来都要面对的问题。
