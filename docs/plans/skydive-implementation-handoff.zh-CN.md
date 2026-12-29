# Skydive 实施交接

## 从这里接手

工程基线为 `feat/qwen-code-avatar` 的 `eb8f96e8b88f790f3cbea740ab0bb9856cac07d9`。这是可安装的开发验收版。普通 Desktop 仍按原配置工作，验收包通过 **Open Skydive** 显式开启。现有用户路径包括无模型的 **Local preview**、已确认图片的 **Picture**、直连 **Live / Live Ink preview**、以及已登记设备的 **Live via room**。先在 Windows 真机验证安装，并在已授权的 macOS 上验证采集，再测百炼。通过平台和模型门槛后，才接通生产目标窗 Live Ink、渐进草稿写入和物理抢控续做。

- [架构 RFC](../design/skydive/skydive-desktop-rfc.zh-CN.md) §2–7 是架构、协议、数据与信任边界，§8 是 P0–P5、PoC 矩阵与现有 Computer Use 基线。
- [交互 RFC](../design/skydive/skydive-interaction-rfc.zh-CN.md) §1–5 是用户体验，§6–39 记录已接入的开发路径，§39 有验收包和模式选择说明。
- [流式动作 RFC](../design/skydive/skydive-streaming-actions-rfc.zh-CN.md) §1 将产品路径与夹具证据逐项对照，§6.8–6.9 是四项联合验收和能力开放条件。
- 当前工作区的 `.qwen/e2e-tests/skydive-interaction.md` 保留各轮命令、反例和历史结果，`.qwen/scripts/verify-packaged-skydive-entry.mjs` 保留实际 WebView 验收脚本。这两个文件是 Git 忽略的本机证据。新 checkout 可用上面的 RFC、下文链接的 README 和随源码提交的测试复跑。
- 三份未跟踪研究 PDF 属于参考资料，无构建或运行时依赖。安装包、已授权的测试 App、模型密钥、设备登记和临时 SFU 状态均需由对应验收环境提供。

## 已接通的链路

```mermaid
flowchart LR
    W["Web Shell · Open Skydive"] -->|"Tauri IPC · 当前文档和工作区"| D["Qwen Desktop · 助手监督"]
    D -->|"私有进程控制管道"| H["原生 Live Host · macOS Swift / Windows Rust"]
    K["可选热键助手"] --> D
    H -->|"本机任务 / 修订"| S[("SQLite · 本机")]
    H -->|"窗口 / 多屏 / AX 或 UIA / Ink"| P["原生平台 API"]
    H -->|"图片请求 / SDP 信令私有 IPC"| Q["Qwen CLI 模型 Worker"]
    Q -->|"图片 HTTPS / Offer 到 Answer"| M["已配置的多模态模型"]
    H <-->|"直连 WebRTC · 媒体 + DataChannel"| M
    H -->|"私有媒体与控制管道"| DP["随包 Node 设备发布器"]
    DP <-->|"登记 / 短期租约"| G["Room Gateway"]
    DP <-->|"第一跳 WebRTC"| L["LiveKit SFU"]
    L <-->|"授权订阅 / 回传事件"| R["Room Worker + Python Model Peer"]
    R <-->|"独立第二跳 WebRTC"| M
    H -.->|"草稿执行仍是组件与测试接线"| C["CUA Driver · 生产目标窗写入待接通"]
```

**运行时依赖按模式引入。** Local preview 用本机助手和平台 API，Picture 使用 Qwen 模型配置和图片端点，二者不需要 WebRTC。直连需要兼容的实时模型。macOS 以 ScreenCaptureKit 采集、VideoToolbox 编码，包内含固定版本的 LiveKitWebRTC framework；Windows 使用 WGC、原生 Rust/WebRTC 与 Media Foundation。房间另需随包 Node 发布器和 LiveKit RTC Node 平台绑定、Gateway、LiveKit SFU、Worker、Python 模型适配器和独立模型凭据。Qwen CLI 私有 Worker 解析直连密钥并转发 SDP，房间模型密钥留在服务端。Live Host 是新原生助手承担的职责。原 Live Host 提供交互和平台实现参考。CUA Driver 目前用于独立的草稿执行验证，普通 Live 和图片审阅可独立运行。

| 项目                      | 当前实现与已有证据                                                                                                                                                                                             | 尚缺证据或实现                                                                                                                                  |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop 入口和悬浮条      | 按钮与上方 `Open Skydive` 提示，鼠标和键盘均可操作；原生授权后才共享；浮条左右拖动、左中右锚点、鼠标跨窗/跨屏跟随、键盘位置菜单、显式热键、关闭与导航清理。macOS 已在实际 WebView 测试提示、启动、复用和退出。 | Windows 安装后同场验证；两平台真实窗口跟随、混合 DPI、旋转、锁屏、UAC、设备变化及撤权。浮条跟随与已批准的采集源切换分别验证。                   |
| 本机查看、Picture、AX/UIA | 两平台有单窗与多屏查看路径；Picture 发一张经确认的截图，支持文字答案和已确认窗口标注。控件检查提供 AX/UIA 只读入口；窗口身份、坐标和画面有效性有本机检查。                                                     | 两平台真机复跑选择器、只读控件检查、采集权限和撤销。整屏或多屏布局与控件树仍需建立可供生产动作复核的同代观测；无可靠绑定时保留只读或审阅。      |
| 透明标注                  | Picture 支持标签、箭头、框、逐点压力宽度，AppKit/Metal 与 Win32/DirectComposition 跟随目标窗口；有独立画布和 32 个窗口的上限。Live 的 **Review Ink** 支持增量语法，目标窗呈现器也已接入受验证绑定的测试路径。  | 默认 Live 事件仍进入审阅；生产目标窗绑定、点击穿透、窗口失效后的清理和实际转发解码零浮层回流分别验收。                                          |
| 音视频与抢停              | H.264 实时采集与拼屏有开发路径；Opus 麦克风输入和模型输出各有授权、撤轨及代际处理。现有暂停、停止热键、取消生成、屏幕/麦克风撤权和屏幕布局退役。                                                               | 真机麦克风、系统授权 UI、物理耳机/扬声器、回声、插话和播放尾部时延。取消生成与生产动作撤销是两条链路。                                          |
| 服务端房间                | Device → SFU → Worker 与 Worker → 模型是两条独立连接。首跳对可见 H.264 标记与可靠消息配对，裁掉标记后转接；测试覆盖每个布局的解码、EOF/短输入/进程退出、租约和回收。已集成提供方协商路径。                     | 真实云接收、帧被该次推理使用、远端限流、长连接、真实网络和生产部署。首跳帧回执只证明 Worker 已配对；第二跳协商或视频 RTP 也不证明模型选用了它。 |
| 本机状态                  | SQLite 是任务、修订和本机续看的主存储；工作区范围内保存 Picture 问句和 Live 本地笔记，敏感文本由系统密钥存储支持的本机密钥保护。没有将原始媒体放进任务库。                                                     | 生产动作持久化回执、崩溃后对账、会话滚动及用户明确续做。长会话任务并发与模型可见记忆仍是设计工作。                                              |
| 安装分发                  | macOS arm64 打过正常验收包，有嵌入 Swift、framework 和热键的签名与资源校验。Windows x64 已在 Mac 交叉编译完整 Desktop 和助手并打出 NSIS，安装包通过解包及 payload 校验。                                       | Windows 安装执行和原生交互验证；面向用户的签名、公证、受众发布、更新策略和平台开放仍未完成。                                                    |

**定位入口。** [Web Shell 按钮](../../packages/web-shell/client/components/desktop/SkydiveButton.tsx) · [Tauri 宿主管理](../../packages/desktop/src-tauri/src/skydive.rs) · [macOS 原生浮条](../../packages/desktop/skydive/macos/Skydive.swift) · [macOS Live 执行与呈现](../../packages/desktop/skydive/macos/LiveSession.swift) · [Windows 原生浮条](../../packages/desktop/skydive/windows/src/preview.rs) · [Windows 采集](../../packages/desktop/skydive/windows/src/capture.rs) · [Picture Worker](../../packages/cli/src/skydive/picture-worker.ts) · [直连信令 Worker](../../packages/cli/src/skydive/realtime-worker.ts) · [Gateway](../../packages/skydive-service/src/gateway.ts) · [Worker](../../packages/skydive-service/src/worker.ts) · [模型 Peer](../../packages/skydive-service/model/peer.py) · [CUA macOS set_value](../../packages/cua-driver/rust/crates/platform-macos/src/tools/set_value.rs)

## 流式动作的四项进度

| 能力                    | 现在可用的入口                                                                                                                                       | 已有的夹具与接手点                                                                                                                                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 逐行极简命令            | 显式 **Live Ink preview**，以及逐行模式的开发房间。DataChannel 传 JSON 模型事件，文本 delta 里的 LF 分隔 `LABEL / ARROW / BOX / PEN / POINT / END`。 | 双端可在终态前展示完整行，需真实端点确认文本事件、早到行与失败终态。应用命令 `TYPE` 和 `skydive-draft/1` 仍为测试/提案。                                                                                                  |
| `begin → delta → ready` | **Review Ink** 已能边出完整点边画，Picture 已能审核后绘图。                                                                                          | macOS 夹具用独立段提交在同一回复终态前写入自有 AppKit 草稿，并读回；Windows 便携分支写内存草稿，原生隐藏 Win32 EDIT 分支已交叉链接。没有生产跨应用写入。半行、完整行及 `response.text.done` 均不能授权编辑。              |
| 松键、NACK、回传和纠偏  | 用户可主动暂停/停止，也可取消当前回复。                                                                                                              | macOS 合成抬键仅投给测试进程，但已贯通原生回调、`input.nack`、SQLite `observed / skipped`、新解码画面和剩余段续写；Windows 直连与房间模拟端点覆盖回执合同。真正物理抢控、最后投递点、未知结果核对和真实模型续做均待验收。 |
| 屏幕原生标签与 Ink      | 已确认的 Picture 标注可定位在原生目标窗；Live 的逐行预览在独立画布。                                                                                 | 双端共享的目标窗呈现路径已有正确绑定、同窗更新、失效清理和迟到事件测试。macOS 原生回环使用合成源，Windows 原生测试待真机执行。模型使用了哪一帧仍需提供方可验证观测契约。                                                  |

函数建议的 `preview_only` 只确认建议进入审阅。动作回执必须来自设备真实投递及读回。当前 macOS Driver 已有 `set_value` 撤销检查，Swift 有 CUA SDK 操作令牌与读回/回执夹具；跨进程 CUA 草稿测试在修复夹具启动后返回 `verify_state: unknown / untrusted_source`，未取得真实目标应用写入或读回。串行 MCP stdio 的按请求取消、守住最后可撤销点、条件写入与独立读回仍需接通。按 `skydive-streaming-actions-rfc.zh-CN.md` §6.5 复现后再选生产驱动入口。

## 验收证据与重跑入口

本文整理时重新核对了 Git、可见产物和房间服务的默认测试。`npm test --workspaces=false` 在 `packages/skydive-service` 内构建通过，14 项通过，15 项因房间及原生夹具环境未配置而跳过，0 项失败。以下平台、模型和其他套件结果来自此前的实施记录。

- **仓库与本机组件。** 已跑过 `npm run build`、`npm run typecheck`、CLI bundle、Web Shell 选择器 18 项、macOS 原生几何/Metal/SQLite/WebRTC/受保护输入，以及 Windows 便携 Rust 套件。Windows 依赖系统窗口的用例交叉链接通过，环境依赖项有跳过，原生断言仍待 Windows 执行。
- **macOS 安装版。** 历史验收核对 6,591 项 CLI 资源、1,691 项房间资源、嵌套签名和五项实际 WebView 检查。签名的 `--test-live-capture` 返回 `77`，停在既有录屏权限预检，真实像素尚未通过。当前工作区未找到标准的 Desktop 验收 `.app`，重建入口见 [Desktop 打包说明](../../packages/desktop/README.md#package-desktop-with-skydive)。
- **Windows 安装产物。** 本机仍可找到 [Windows x64 NSIS 验收包](</private/tmp/qwen-skydive-win-desktop.v1WOkA/target/x86_64-pc-windows-gnullvm/release/bundle/nsis/Qwen Code Desktop Skydive_0.0.1_x64-setup.exe>)，63,642,812 字节，SHA-256 `0b79571a7a34840e050bea253cdb51fa5dca2d650aea9b06f745c469ec34df07`。在 macOS arm64 采用 LLVM-MinGW `x86_64-pc-windows-gnullvm` 和 NSIS，验证解包及 4,233 项标准运行时、1,691 项房间资源，预览与热键、Node、LiveKit FFI、WebView2 loader 和 libunwind 皆在 payload。临时目录可能被回收。仓库的 Windows 原生构建入口走 MSVC。当前证据到构建、打包、解包为止。
- **房间和双向音频。** LiveKit v1.14.1 与 Python 模拟端点的套件曾通过 29 项。隔离测试替换 Worker 的模型 SDP 请求，使用真实的两段 WebRTC、本机发布器和 Native Peer。包内发布器经独立进程处理连续租约，可见合成布局分别解码。已跑 macOS 安装版麦克风、播放静音/取消及双工隔离；合成 PCM 通过正式音频管道，Core Audio 混音实际渲染。Mic Off 后继续收到新的模型播放频率；静音模型后同一麦克风轨继续被模拟端点解码。真实麦克风、声学回声、屏幕内容、实际百炼及 Windows 音频均待分开实测。
- **平台脚本。** macOS 按 README 准备 `QWEN_SKYDIVE_WEBRTC_ARCHIVE` 对应固定版本 `150.7871.10`，运行 `packages/desktop/skydive/macos/build-preview.sh --test`、`--test-protected-input`、`--test-live`、`--test-live-window`、`--test-window-rebind`、`--test-live-input`。真实采集跑 `--test-live-capture "/absolute/path/Skydive Capture Test.app"`，由验收人员为保留原路径和签名的夹具授权。Windows 真机在 `packages/desktop/skydive/windows` 跑 `cargo test --locked`，再显式运行下节的原生用例。
- **服务与模型脚本。** [房间 README](../../packages/skydive-service/README.md) 涵盖 npm 安装构建、临时 LiveKit、`SKYDIVE_TEST_LIVEKIT_*` 与 `SKYDIVE_TEST_MODEL_PYTHON`、包内发布器和原生音频用例。没有配置环境时要核对跳过项。用 [模型协议探针](../../packages/desktop/README.md#skydive-model-protocol-probe) 的免密钥浏览器回环验证 H.264 解码和事件；再用用户授权的百炼配置跑合成编号卡，按模型、版本、地域和音频模式记录实际事件。密钥只放对应的运行时配置/环境。

## 下一阶段工作与完成标准

1. **补齐平台验收，优先使用已打出的 Windows 包。** 先在 Windows x64 安装并启动，检查普通 Desktop 无入口与验收版模式选择。按 [Desktop README](../../packages/desktop/README.md#package-desktop-with-skydive) 执行 `node scripts/smoke-packaged.js '<安装目录>/qwen-code-desktop.exe' com.alibaba.qwen-code.skydive.acceptance --installed`；需重建时，在 `packages/desktop` 执行 `npm ci --workspaces=false`、`npm run build:skydive --workspaces=false`。运行 `live_window_pins_exact_capture_item`、`native_live_ink_overlay`、`native_window_ink_loopback`、`live_window_captures_clean_pixels_under_native_ink` 四个 ignored 原生测试，以及 `direct_draft_applies_one_segment_and_returns_durable_receipts`。macOS 重建验收包，由用户给签名夹具所需权限后复跑。两平台分别验收单窗、整屏、多屏、多 DPI、关闭/平移/跨屏、实际解码零标注回流、屏幕和语音授权与拒绝/撤销。直连与房间分别记录，真实硬件采集和合成媒体分别记结果。
2. **跑真实模型和网络矩阵，确定每条路线可以开放的能力。** 先合成卡走直连，确认 SDP、会话配置回显、VAD 前后、麦克风关闭的首轮与续答、文本增量、函数调用/结果回填、取消、计费和限流，再在房间重复。通过生成中切换随机编号卡验证某次回复是否读到变化；另向提供方核实某个输入段或响应可以绑定哪一帧或窄观测区间。没有独立观测证据则继续只读审阅。验证原生音频相对 ASR-only 的语气、噪声、非语音声响、打断和回声，及小字、多屏、动态 UI、抖动/丢包下的重协商、会话上限、上下文滚动和成本。真实模型与区域用实际配置记录，provider 文档、第三方推测和实测各有独立证据。
3. **先交付可撤回的标注，再打开目标窗 Live Ink。** 复用现有 LF 解析和原生呈现器，保持普通函数/逐行审阅路径。取得足够可信的观测契约后，把当前窗口标识、进程和源代际、裁剪区域、DPI/坐标映射、回复/布局/控制代际绑定到授权。单目标窗更新原浮层，撤销和源失效立即收起，迟到事件不可恢复画面。端点无法提供绑定时，按流式 RFC §2.3 独立交付 Picture 的单张图流式标注；当前 Picture 完整答案路径继续可用，增量状态和终态/失败/取消清理待实现。另验收 Canvas 上限、无点击劫持、画面不回流。
4. **接通生产草稿与抢控对账。** 先用独立进程的隔离编辑器及模拟模型，打通正常 UI → 协商 → `TYPE` 独立提交 → 本机允许的草稿操作 → 驱动最后投递 → 独立读回 → SQLite。先做一个有限、无副作用扩散的文本段场景。用户共享、应用编辑及物理按键控制独立授权。松键时本机关闸，回收只属于 Agent 的合成按下，立即报告 NACK；未投递为 `skipped`，独立读回后为 `observed`，竞争或读回缺失记 `uncertain` 并禁止重放。断线仅补发回执，明确继续加新观测、已核对回执和新控制代际，才允许端点只补剩余段。真机与相容真实端点分别复验。提供方缺少独立提交或反馈时，以经验证的整轮或单段 Picture 短请求交付，并按较弱能力标注。
5. **完成端到端发布验收与后续工程。** 按流式 RFC §6.8 联合跑一条“标注保存按钮、写两段草稿、松键、续做”用例。加入旧观测、伪造/重复事件、用户修改插入位、危险 UI 和授权变化的负例，危险操作执行前本机复核及人审，无明确授权禁止执行。把真实部署的 Worker 监督、租约/断线、TURN 和容量、日志脱敏、留存/删除、签名分发与阶段开放按平台落实。生产上下文滚动、多任务与本地笔记续接、码率/帧率与可选短片实验分别推进。P0–P5 的完整门槛见架构 RFC §8，已通过的夹具可复用为回归。

每项以“构建 × OS × 捕获范围 × 直连/房间 × 模型版本与地域”为单位记录通过、失败或未测。计时使用设备单调时钟，记录首帧、首行、首个可见效果、独立提交、真实读回、同一回复终态、物理输入、关闸、末次投递和停音，报告 p50/p95、样本数、失败率、每成功任务的传输量与模型费用。以现有 Computer Use 的按需 AX/截图和同一 JavaScript 连续操作为基线；同任务测完整函数、逐行审阅、独立短请求和同一回复提前提交。只有真实读回早于同一回复终态，才记为同一回复提前执行。撤销后旧代际投递、重放已生效段和越权写入必须为零。当前没有真实模型组合的齐备数据，无法宣称达到 ChatGPT Skydive 的同等实操体验或性能。
