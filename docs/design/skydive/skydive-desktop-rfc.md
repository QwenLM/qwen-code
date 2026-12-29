# RFC: Qwen Code Skydive desktop collaboration

[English](skydive-desktop-rfc.md) | [简体中文](skydive-desktop-rfc.zh-CN.md)

Status: Proposed. Repository baseline: `7fcb9bc0c8f3`. Skydive is a working name. Qwen Code owns the interaction design and protocol.

## 1. User experience and design evidence

In **Qwen Code desktop Web Shell**, the user clicks **Skydive**, configures a multimodal model with a realtime WebRTC video track in Qwen model settings, then confirms the displays to share, apps to control, and realtime media recipients before starting a task. Visible content on shared displays enters the feed. The app allowlist separately constrains input, AX, and window annotations. For “Circle the Export button on my second screen,” Skydive promotes that screen to full detail, finds the control with the accessibility tree, and draws a box with `ink` that follows the document window. Moving the mouse takes over. **Resume** replans from a fresh observation and the action record. **Stop**, closing the window, or quitting the desktop host revokes the session. Skydive starts off by default. Browser Web Shell, LAN/mobile entry points, and general agent tools have no launch authority.

The [Skydive interaction RFC](skydive-interaction-rfc.md) defines the entry tooltip, first-run consent, three-position snapping, display following, arrows, and labels.

The research informs the separation of desktop host, engine, and hotkey responsibilities, continuous observation, separate media and control tracks, multi-display composition, shared control, and separate receipts. Analysis 2's four figures show the serial baseline, continuous audiovisual input, concurrent tracks, and receipt semantics. Analysis 3's three figures cover process boundaries, WebRTC streaming, and takeover. OpenAI confirms continuous observation and realtime safeguards. The static analysis describes specific protocols, frameworks, and client mechanisms. Visual feature reuse, incremental KV injection, and attribution of speed gains to individual layers remain inferences. This design binds inference capabilities to available model APIs. [Analysis 1](skydive-analysis-1.md) · [Analysis 2](skydive-analysis-2.md) · [Analysis 3](skydive-analysis-3.md) · [OpenAI announcement](https://openai.com/index/meet-skydive/)

The [system card addendum notes](chatgpt-skydive-system-card.md) cover OpenAI's disclosures about GPT-6.1 Terra, desktop actions, and synchronous safety checks before execution. The addendum leaves production media transport and native process details unspecified.

| Current repository                                                                                                                                                                                                              | Integration                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Desktop](../../../packages/desktop/README.md) uses Tauri 2 to start a dedicated `qwen serve` and load Web Shell on loopback. The [native entry point](../../../packages/desktop/src-tauri/src/main.rs) already checks origins  | Add the button, status, and task panel to Web Shell. Tauri owns native process lifecycle, startup confirmation, and private channels. Reuse `require_runtime_origin` and check the exact origin of the current managed daemon, window, and navigation generation                                                                                                                                                       |
| [CUA Driver](../../../packages/cua-driver/README.md) has macOS/Windows runtimes, embedding-host authorization, snapshot tokens, and action results                                                                              | Reuse its design and fixtures for semantic snapshots and results. The Skydive native engine is the sole executor in the first release, avoiding simultaneous injection by two executors                                                                                                                                                                                                                                |
| [Live Host](../../../packages/live-host/README.md) and [Qwen Live](../../../packages/qwen-live/README.md) have a separate voice and local memory pipeline                                                                       | Draw on their capture, cancellation, and SQLite patterns. The desktop host owns Skydive's lifecycle, with separate sessions and a dedicated database                                                                                                                                                                                                                                                                   |
| [Model capabilities](../../../packages/core/src/models/types.ts) include `capabilities.vision`. The [Chat adapter](../../../packages/core/src/core/openaiContentGenerator/converter.ts) supports images and certain video files | Reuse trusted-workspace routing and credential resolution from [createRuntimeContentGeneratorView](../../../packages/core/src/models/content-generator-config.ts). Default WebRTC uses a separate realtime adapter. Image mode reuses Chat. Pin the provider, endpoint, model, and credential reference at startup. End the session when trust or routing changes. Qwen model settings remain the sole selection entry |

## 2. Architecture and deployment

```mermaid
flowchart TB
  subgraph Client["User device · Interactive login session"]
    UI["Web Shell composer<br/>packages/web-shell/client/components/composer/"]
    Host["Qwen Desktop · Tauri Host<br/>packages/desktop/src-tauri/"]
    Local["Managed qwen serve · Model settings<br/>Local mode hosts Planner · packages/serve/src/skydive/"]
    Helper["Optional hotkey helper<br/>macOS LaunchAgent / Windows user process"]
    Engine["Skydive native engine · One per desktop session<br/>Capture / Shared control / Floating bar / Ink"]
    Mac["macOS Swift / AX / Metal<br/>Proposed packages/desktop/skydive/macos/"]
    Win["Windows Rust / UIA / DirectComposition / WebRTC-rs<br/>packages/desktop/skydive/windows/"]
    DB[("Local SQLite · Required in both modes<br/>Tasks / Notes / Receipts")]
    UI -->|"Restricted Tauri invoke"| Host
    Host <-->|"Authenticated control IPC"| Engine
    Host <-->|"Private inherited channel / Configuration"| Local
    Helper -->|"Reveal or stop only"| Host
    Engine -->|"Choose one platform build"| Mac
    Engine -->|"Choose one platform build"| Win
    Engine <-->|"In-process single writer"| DB
    Engine <-->|"Local mode · IPC signaling / AX / actions and receipts"| Local
  end
  subgraph Reuse["Existing repository capabilities"]
    Live["Live Host · packages/live-host/<br/>macOS overlay / Audio permissions / Capture lifecycle"]
    Cua["CUA Driver · packages/cua-driver/<br/>Snapshots / Action contracts / Tests"]
  end
  Embedded["Optional runtime · In-process CUA SDK/C ABI"]
  Live -.->|"Port overlay, consent, and audio cases"| Mac
  Cua -.->|"Direct reuse of contracts and tests"| Engine
  Cua -.->|"Load only after P0 validation"| Embedded
  Engine -->|"Same-process action backend if selected"| Embedded
  subgraph Service["Server-mode runtime dependencies"]
    Gateway["Session gateway · Authentication / Grants"]
    RTC["LiveKit SFU · WebRTC / STUN / TURN"]
    Remote["Server Planner worker<br/>Subscribe / decode / correlate / publish model track"]
    Gateway -->|"Authorize room creation"| RTC
    Gateway -->|"Allocate task lease"| Remote
    RTC <-->|"Media subscription / DataChannel"| Remote
  end
  Host -->|"Server mode · HTTPS session request"| Gateway
  Engine <-->|"Server mode · H.264 / DataChannel"| RTC
  Model["Multimodal LLM · Realtime WebRTC endpoint by default"]
  Engine <-->|"Local mode · WebRTC video track / relay DataChannel events"| Model
  Local -->|"Local mode · HTTPS model signaling"| Model
  Remote <-->|"Server mode · Separate WebRTC video track / DataChannel"| Model
```

### Reuse decisions by requirement

The [capability inventory](cua-driver-live-host-capabilities.md) is the source baseline. **Reuse directly** means using an existing implementation, contract, or test. **Adapt** means integrating an existing capability with Skydive's authorization, observation, or lifecycle. **Build** identifies requirements that neither package currently meets.

| Skydive requirement                                         | Reuse directly                                                                                                            | Adapt                                                                                                                                               | Build                                                                                                                           |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Desktop entry, tooltip, and explicit start/stop             | Qwen Desktop Tauri host, Web Shell composer and Tooltip, and managed `qwen serve`                                         | Extend desktop origin checks and model settings entry to bind the user's launch intent                                                              | Skydive consent UI, native process lifecycle, control IPC, and session lease                                                    |
| First-run screen, microphone, and Accessibility permissions | Live Host permission-state and source-switch test cases                                                                   | Port refusal, revocation, and retry behavior under Skydive's app identity                                                                           | Swift/Windows consent UI and local capture gate, with separate screen, mic, and action grants                                   |
| Hotkey, floating bar, and display following                 | Live Host shortcut-conflict and work-area clamping cases                                                                  | Port the lifecycle to the native host and replace freeform drag placement                                                                           | Optional reveal/stop helper and a bar that follows the pointer's window and snaps left/center/right when dragged horizontally   |
| Screen capture and multi-display composition                | Live Host Appshot, single-display sampling and stale-frame cases, and CUA window screenshot fixtures                      | Apply scope filtering, lifecycle revocation, and overlay exclusion to the native engine                                                             | Swift ScreenCaptureKit and Windows WGC capture, GPU composition, coordinate mapping, and `displayEpoch`                         |
| AX/UIA, targeting, and focus                                | CUA window identity, element tokens, snapshot contracts, and fixtures                                                     | Connect native enumeration and tree reads to Skydive scope, coordinates, and freshness checks. A validated build can use the in-process CUA adapter | AX deltas bound to display generations, observation references, and refresh after display switches or missing baselines         |
| Input, effect checks, and takeover                          | CUA cases for `click`, `type_text`, `set_value`, and related boundaries, plus `ActionResult` and `verify_state` contracts | Route verified primitives through one executor and map action receipts and postconditions to Skydive state                                          | Frame, focus, and lease checks, local takeover and action admission, invalidation of pending actions, and crash reconciliation  |
| Ink and 32 CanvasWindows                                    | CUA cursor/PiP and Live Host overlay cases for occlusion and click-through tests                                          | Apply overlay exclusion to annotations and consent windows                                                                                          | `ink` commands, arrows, text, vector rectangles and pressure strokes, Metal/DirectComposition rendering, and InkTracking        |
| Task state, context, and resumption                         | Existing SQLite choice and migration experience                                                                           | Draw on bounded `qwen-live` memory, generation, and shutdown patterns with task/workspace-specific access                                           | Skydive SQLite schema, task notes, action intent journal, and outbox                                                            |
| Multimodal model and local deployment                       | Qwen model settings, trusted-workspace routing, credential resolution, and image provider adapters                        | Prefer a configured route that meets the realtime requirements. Users may choose image mode explicitly                                              | Local Planner, authenticated IPC, model WebRTC signaling and event adapter. The engine publishes the model video track directly |
| Server mode, WebRTC, and H.264                              | Public platform media SDKs. CUA recordings and Live Host JPEG samples as comparisons                                      | Connect authorized capture buffers to the realtime encoder and validate codec, integrity, and observation correlation on each hop                   | Gateway, remote Planner, short leases, LiveKit session, separate model PeerConnection, verifiable action binding, and recovery  |
| Voice                                                       | Live Host device, mute, audio generation, and stale-output cases                                                          | Port the audio lifecycle, self-checks, and resampling. Keep voice authorization separate                                                            | P5 adds native voice input and output to the first realtime adapter. The microphone stays off the media path without consent    |
| macOS and Windows                                           | CUA fixture apps, signing experience, and platform compatibility evidence                                                 | Evaluate CUA primitives, permissions, displays, and apps independently on each platform                                                             | Package and validate both Skydive platform modules against a shared action and reuse boundary                                   |

### Runtime dependencies and executor choice

| Dependency scope                     | Components and conditions                                                                                                                                                                                                                                                                                   |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Required in both deployments         | Qwen Desktop/Web Shell, managed `qwen serve`, the signed platform engine and OS capabilities, and in-process SQLite. Default mode also requires a configured and validated realtime model endpoint and a sender WebRTC SDK. macOS embeds `LiveKitWebRTC.framework` and Windows uses a native WebRTC library |
| Required in local mode               | Local Planner and private IPC. In default mode the engine owns the model PeerConnection, and the Planner brokers HTTPS signaling and authorized model events. No Skydive gateway or LiveKit SFU is required                                                                                                 |
| Required in server mode              | HTTPS session gateway, LiveKit SFU, device and worker WebRTC SDKs, H.264 encoding and decoding, and server Planner. In default mode the worker also opens a separate model PeerConnection. Reuse device media dependencies. Deploy TURN when a relay is needed                                              |
| Optional runtime                     | Hotkey helper, a validated in-process CUA SDK/C ABI, a separate input-cleanup watchdog, the image-mode Chat provider, and a validated voice adapter                                                                                                                                                         |
| Source, contract, or test references | CUA Driver contracts and tests, Live Host UX and device references, and `qwen-live` SQLite memory patterns. Skydive startup requires no Live Host, `qwen-live`, or CUA Driver daemon/MCP process                                                                                                            |

P0 chooses the primitive action backend for each platform. CUA Driver runtime reuse is confined to the engine process. Prove that primitives use public platform APIs, verify common window identity and native permissions under Skydive's app identity, lease revalidation immediately before action, zero further injection after takeover, and cleanup on stop or revocation before using the primitives. The current C ABI has session and cancellation APIs. P0 verifies whether it can prevent stale actions immediately before OS dispatch. Bundle the SDK only in a build whose platform action backend passes the gates. Skydive retains admission and serial arbitration. Platforms that fail use a minimal native implementation with only primitives that pass the same tests. Pin one action backend per session and observe again after an unconfirmed dispatch to avoid replaying through a second backend. [CUA SDK and C ABI](../../../packages/cua-driver/rust/include/cua_driver_abi.h) · [Live Host implementation](../../../packages/live-host/src/main/index.ts)

| Module path                                                           | Responsibility                                                                                              |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `packages/web-shell/client/components/composer/` · Existing directory | Add the toolbar entry, tooltip, and state within the managed desktop WebView                                |
| `packages/desktop/src-tauri/src/skydive.rs` · Proposed                | Native consent, signature verification and engine startup, IPC, and stop                                    |
| `packages/desktop/skydive/macos/` · Proposed                          | Swift app, AppKit floating bar, ScreenCaptureKit, multi-display AX, Metal, LiveKitWebRTC, and hotkey helper |
| `packages/desktop/skydive/windows/` · Proposed                        | Rust/Win32 engine, WGC, UIA, DirectComposition, Media Foundation, and hotkey helper                         |
| `packages/serve/src/skydive/` · Proposed                              | Local Planner, trusted model routing, HTTPS signaling, model events, and private observations               |
| `packages/skydive-service/` · Proposed                                | Gateway, Planner worker, and model WebRTC sender in optional server deployment. LiveKit runs separately     |

| Deployment                    | Desktop to Planner                                                                                                                                   | Default model media path                                                                                                                                                                            | Credentials and state                                                                                                                                                                                                                                                             |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Standalone local, default** | Private same-device IPC exchanges SDP, model events, AX, observation references, actions, and receipts                                               | The native engine sends the GPU-composited desktop to the configured endpoint as a continuous WebRTC video track. It relays model DataChannel events to the Planner for parsing and action wrapping | `qwen serve` exchanges SDP using local credentials and passes only the required session material through IPC. SQLite stays on device                                                                                                                                              |
| **Server deployment**         | The native engine publishes H.264 to self-hosted LiveKit. The worker subscribes, decodes, and correlates frames. It reconciles state via DataChannel | The worker publishes paired, integrity-checked frames on a separate model WebRTC video track and exchanges model events on its DataChannel                                                          | The desktop authenticates the registered service, account, and device over HTTPS. The service verifies the selected model mapping and uses service-side credentials. Qwen API keys/OAuth tokens stay on device. Service context is bounded to the session. SQLite stays on device |

The **default model profile** is a multimodal endpoint validated under §7 for realtime WebRTC video, typed tasks, and verifiable action output. Qwen model settings prefer eligible configured models and keep the actual endpoint and model under user control. When no realtime configuration is available, offer setup or explicit image mode with separate confirmation of the recipient. Local image mode sends images over IPC and can work offline with a local endpoint. Pause on disconnection or capability failure. Changing mode, model, or recipient requires fresh confirmation. Consent names the model endpoint that receives continuous screen content, the self-hosted service in server mode, and the allowed scope for outgoing AX and voice.

Capture, input dispatch, Ink, OS permissions, and durable state stay on the device being controlled. The Planner parses proposals, and the engine checks the grant, target, and observation generation before dispatch. The model has no direct interface to the native executor.

## 3. Host, hotkeys, and session establishment

The development build has a separate hotkey helper supervised by Qwen Desktop. It uses an inherited private pipe for entry and stop events and lives for the Desktop process. The release design below covers login startup and macOS XPC registration. [Interaction RFC §12](skydive-interaction-rfc.md#12-development-hotkeys-on-macos-and-windows)

- **Desktop entry.** A desktop-only Tauri capability passes a one-time launch intent bound to the trusted main frame, `runtimeId`, workspace, origin, `navigationEpoch`, and scope. Recheck the binding at confirmation and discard it on navigation or workspace change. A trusted native confirmation window shows the screens, apps, model, and destination before capture starts. The host passes desktop authority to its managed daemon over a new private inherited channel separate from the stdout/stderr logs in [runtime.rs](../../../packages/desktop/src-tauri/src/runtime.rs). Ordinary HTTP/RPC, LAN access, and shared workspace tokens cannot reach it. The native engine's UDS or Windows named pipe is restricted to the current user and checks OS peer identity and a one-time launch nonce provided by the host. Pass the nonce to the intended child over the inherited endpoint. Separate the host, Planner, and helper interfaces for lifecycle, action proposals, and reveal/stop. Invalidate the lease on disconnection or replacement of a managed component. Users handle passwords, OS permissions, and consent through native UI.
- **macOS.** The desktop release ships a signed and notarized Swift `Skydive.app`. The host verifies its signature and protocol version before launch. The app owns screen recording, AX, and input monitoring permissions. An optional sandboxed hotkey helper registers a user LaunchAgent with `SMAppService` and uses authenticated XPC only to reveal the desktop entry or stop. **Windows** uses a signed user-mode helper and `RegisterHotKey`. Users opt in to auto-start. If the shortcut conflicts, the user can rebind it. The user still clicks the desktop entry after revealing it with a shortcut. Quit and update stop the session and release input before replacing signed components. [Apple SMAppService](https://developer.apple.com/documentation/servicemanagement/smappservice)
- **Remote sessions.** HTTPS bootstrap returns short-lived LiveKit grants scoped to one room and role. This hop sends media only to the disclosed LiveKit server and task Planner. The Planner publishes the model track to the separately disclosed endpoint after task authorization. Explicitly enable device `canPublish` for the consented screen/mic sources and `canPublishData`, with `canSubscribe` disabled by default. Grant the Planner subscription to that source and data publishing. The worker receives an audio-only publication grant and the device gains subscription only for a new lease with playback consent. Give neither room management nor recording rights. Use standard LiveKit signaling. The client verifies `sessionId`, generation, expected peer, and `stateRevision`, then publishes only after confirmed authorization and a successful handshake. P3 prepares signaling and a media-free room before the first task under the conditions below. Use directed reliable DataChannel messages with an application limit of 8 KiB per packet. Larger messages use a separate bounded transfer. Frame correlation uses compact non-retransmitted packets. Rate-limit full AX and task snapshots separately, and prioritize control and heartbeats through separate queues. The local engine pauses on heartbeat loss, queue timeout, or disconnect. At Stop the device stops capture, flushes its queues, and leaves the room first. The server revokes the task lease, cancels model requests, and tears down the room. Retire the room generation and disable token renewal and task subscription. On client loss the server expires the lease independently and reclaims the task and model connection. Short-lived grants bound the join window. Resume revalidates authorization in a new session generation. [LiveKit grants and tokens](https://docs.livekit.io/frontends/reference/tokens-grants/) · [LiveKit data packets](https://docs.livekit.io/transport/data/packets/)

### Processes and communication after launch

```mermaid
flowchart TD
  UI["User clicks Open Skydive in Web Shell"]
  Q["Process 1 · Qwen Desktop Tauri Host"]
  D["Process 2 · Running qwen serve"]
  N["Process 3 · Signed Skydive native engine"]
  H["Optional process 4 · Hotkey helper"]
  P{"User completes screen/microphone setup<br/>and confirms this session's scope?"}
  M{"Deployment mode"}
  G["Server process 1 · Session gateway"]
  S["Server process 2 · LiveKit SFU"]
  W["Server process 3 · Planner worker"]
  Local["Local control loop<br/>3 device processes + optional helper"]
  Remote["Server control loop<br/>3 device processes + 3 service processes + optional helper"]
  UI -->|"Tauri invoke"| Q
  Q <-->|"Private channel · Validate workspace and model"| D
  Q -->|"Verify and spawn · Inherited endpoint and nonce"| N
  N <-->|"UDS / Named Pipe · hello, status, start, stop"| Q
  H -->|"Restricted XPC / Named Pipe · Reveal or stop"| Q
  N -->|"Native UI · Check OS permissions"| P
  P -->|"Screen unapproved or cancelled"| Closed["Return to desktop consent with capture off"]
  P -->|"Confirmed · Microphone can be skipped"| M
  M -->|"Local"| Local
  N <-->|"Local mode · Signaling, model events, action and receipt IPC"| D
  M -->|"Server"| G
  Q <-->|"HTTPS bootstrap · Room grants"| G
  G -->|"Create room"| S
  G -->|"Allocate lease"| W
  N <-->|"Server mode · WebRTC / DataChannel"| S
  S <-->|"Subscribe to media / Exchange control events"| W
  Model["Configured realtime multimodal model"]
  N <-->|"Local mode · WebRTC video / model events"| Model
  D -->|"Local mode · HTTPS SDP"| Model
  W <-->|"Server mode · Separate WebRTC video / model events"| Model
  W --> Warm["Readiness probe passed · No media"]
  Warm -->|"Start first task · Verify first frame"| Remote
```

- **Counting model.** Web Shell is UI inside the Desktop WebView. `qwen serve` is running before the click. The click launches one native Skydive process. Enabling the hotkey helper raises the local app process count from 3 to 4. SQLite and rendering run in Skydive. The local Planner runs inside managed `qwen serve`. Server mode adds the gateway, LiveKit SFU, and Planner worker at the deployment. Count browser-engine children, standalone TURN, model services, standalone Live Host and CUA Driver daemons for other features separately. A selected CUA SDK runs within the engine and preserves the process count. Primitives that require an independent input-cleanup watchdog add one local process when enabled.
- **Qwen Desktop ↔ Skydive.** Desktop uses a macOS UDS or Windows Named Pipe for bounded, length-prefixed JSON control messages. The launch `hello` verifies the version, peer, and one-time nonce. Skydive reports `permission.status`. After consent, Desktop can send `session.prepare` for the remote session. It sends `session.start` when the first task begins. The native engine reports status and stop receipts. On `session.stop` or IPC disconnection, it revokes the action lease locally, stops capture, then cleans up UI and media. This channel carries the control plane. The selected deployment carries media or sampled frames over its own route.

### Server-mode WebRTC warmup and the first frame

Deliver basic warmup in P3. Track **signaling prepared**, **room ready**, and **first usable media frame** separately. Use standard LiveKit join and media negotiation. [LiveKit connection](https://docs.livekit.io/intro/basics/connect/) · [Client signaling and media negotiation](https://docs.livekit.io/reference/internals/client-protocol/)

```mermaid
sequenceDiagram
    actor U as User
    participant H as Qwen Desktop
    participant E as Skydive native engine
    participant G as Gateway / LiveKit
    participant P as Server Planner
    participant M as Configured realtime model
    U->>H: Click Skydive and select a registered server
    H-->>G: Optionally preconnect HTTPS without user content
    U->>H: Confirm destination and sharing/action scope
    H->>G: Bootstrap short-lived room grant
    H->>E: session.prepare bound to the grant
    E->>G: Room.connect with no media
    G->>P: Allocate expiring standby lease
    E<<->>P: Round-trip readiness probe verifies session and peer
    U->>H: Start first task
    H->>E: session.start
    E->>G: Publish fresh H.264 keyframe with observation metadata
    G->>P: Media and control
    P-->>E: frame_ready(frameId)
    P->>M: Negotiate separate model WebRTC after task authorization
    P->>M: Publish verified video and exchange model events
```

1. **Prepare signaling.** After the user opens Skydive and selects a registered server, optionally warm DNS, TLS, and HTTPS to the gateway. Assess any additional preparation available in the pinned SDK during P0. Desktop launch, ordinary chat, and local deployment leave this path cold.
2. **Ready the room.** After final consent, start `Room.connect` while the floating bar awaits the first task. Use a short-lived grant. The standby worker processes only readiness control messages. A directed DataChannel round-trip probe verifies the current session generation and expected peer before marking control ready. Media remains unpublished. Screen, microphone, AX, task text, and model requests stay off until task start.
3. **First publication.** On the first task, reuse the standby room bound to the current `runtimeId`, workspace, model, destination, scope, and session generation. If connection is still in progress, use the same attempt. After rechecking authorization, the engine starts capture and publication and sends the first independently decodable keyframe for the active stream. Measure residual latency from publish to `frame_ready(frameId)`. Media subscription and encoder initialization may still need negotiation. Include it in cold and warm measurements.
4. **Fallback and cleanup.** Keep one standby room per activation with an initial 30 s idle limit. On cancellation, expiry, grant change, or destination change, close the old connection and reclaim its worker lease. If a task has started and its grant still matches, close a failed attempt before cold-connecting with a fresh ticket and generation. Keep the input gate closed until the first frame is acknowledged and a realtime decision is bound to a valid observation under §7.

### P3 first-hop verification

`packages/skydive-service` provides a Node.js gateway and room worker that run separately from LiveKit. Development acceptance uses only synthetic H.264 video. The gateway manages rooms through the server SDK, and the worker decodes the first frame through the Node RTC SDK. The device and worker use separate credentials, and only the gateway holds the LiveKit signing secret. One gateway instance supports one enrolled device and one active lease. Production integration needs account and workspace binding. [Service setup and tests](../../../packages/skydive-service/README.md) · [LiveKit tokens](https://docs.livekit.io/frontends/reference/tokens-grants/)

```mermaid
sequenceDiagram
    participant D as Fixture device
    participant G as Session gateway
    participant S as LiveKit SFU
    participant W as Room worker
    D->>G: Create lease
    G->>S: Create a two-participant room
    G-->>D: Device ticket with publication disabled
    W->>G: Claim the worker ticket for this lease
    D->>S: Join with control only
    W->>S: Join without automatic subscription
    D->>W: Directed readiness RPC through the SFU
    W->>G: Report the verified readiness challenge
    W-->>D: Echo the challenge through the SFU
    D->>G: Explicitly start
    G->>S: Allow device screen-track publication
    D->>S: Publish synthetic H.264 screen track
    W->>S: Check the lease, subscribe and decode the first frame
    W-->>D: Return only dimensions and lease ID
    D->>G: Stop, or let the lease expire independently
    G->>S: Delete the room
```

The standby lease lasts at most 30 seconds, and each role has a join window of up to 15 seconds. Device renewals and worker heartbeats are independent. After five seconds without a worker heartbeat, the gateway reclaims the room. Readiness binds the device's LiveKit participant SID. The worker subscribes only to that participant's screen track and revokes the lease if the first frame misses its five-second window after publication is enabled. A stop request records revocation even while a start request is updating the SFU grant. On startup the gateway removes its marked rooms from the dedicated SFU. Disable automatic room creation so an old ticket cannot recreate a deleted room. The first-frame receipt verifies transport and decoding from the fixture publisher to the worker. Native client connections and per-frame observation binding remain in later acceptance steps. [Room management API](https://docs.livekit.io/reference/other/roomservice-api/)

### P3 development verification of the independent model connection

Enabling the model route adds one leased aiortc/PyAV transport subprocess to the gateway, LiveKit SFU and room worker. The gateway discloses the HTTPS model destination, the device echoes it when starting the task, and the worker verifies it against the deployment configuration. The worker exchanges model SDP after an admissible first frame. The subprocess keeps the sender empty until the model confirms the configuration. It negotiates H.264 packetization mode 1 at Level 3.1 or higher and sends up to 720p at eight frames per second with inactive audio. The worker relays only text previews. The Node-to-Python pipe admits one outstanding write and Python holds one latest candidate. The LiveKit SDK's decoded-frame queue and per-action observation binding still need acceptance. [Interaction RFC §32](skydive-interaction-rfc.md#32-the-second-connection-from-worker-to-model) · [aiortc API](https://aiortc.readthedocs.io/en/latest/api.html)

### P3 desktop device publication

Qwen Desktop opens the macOS Swift or Windows x64 Rust engine through existing workspace verification and local IPC. In the development or installable acceptance build, choose the enrolled **Live via room** route. The engine starts a device publisher after separate sharing approval. The optional device runtime requires Node.js 22 and the matching native LiveKit RTC Node binding. The acceptance build ships both. The engine sends rate-limited raw frames through a private pipe with one in flight. The publisher acquires authorization for the screen track and sends it to LiveKit as H.264. The model credential and second-hop aiortc/PyAV transport are managed by the server. SQLite remains on the device. The worker's first decoded frame controls the sharing indicator. Real source capture on both OSes and per-action observation binding have separate acceptance criteria. [Interaction RFC §33](skydive-interaction-rfc.md#33-connect-macos-and-windows-to-a-server-room)

This development path uses the RTC Node encoder on the first hop. The per-platform hardware encoding and pre-encoded publishing paths in §7 are performance targets. P3 acceptance must measure the extra pipe copy, negotiated codec settings and encoding latency on both platforms.

```mermaid
flowchart LR
    Desktop[Qwen Desktop / Web Shell] -->|Workspace check and local IPC| Native[macOS Swift or Windows Rust engine]
    Native -->|Private pipe with approved window or composite| Publisher[Device publisher]
    Native -->|Workspace task state| SQLite[(Device SQLite)]
    Publisher -->|Device credential and short lease| Gateway[Session gateway]
    Publisher -->|H.264 screen track and directed observation metadata| SFU[LiveKit SFU]
    SFU -->|H.264 subscription| Worker[Room worker and decoder]
    Worker -->|Independent WebRTC| Omni[Bailian multimodal model]
    Worker -->|Directed room acknowledgement and text| SFU
    SFU --> Publisher
    Publisher -->|Private pipe| Native
```

### P5 server voice uplink development verification

The gateway and worker enable voice independently. The device explicitly requests microphone authorization on lease start before the gateway expands the SFU grant from screen to microphone. The worker checks the lease, device participant and audio track SID for start and stop events. The model connection negotiates a dedicated `sendonly` Opus track after the first matched video frame. The device can activate the microphone once the answer accepts `recvonly` and the worker receives the matching model `session.updated`. Default screen leases retain inactive audio. [Interaction RFC §35](skydive-interaction-rfc.md#35-server-microphone-uplink-development-verification) · [Bailian WebRTC access](https://help.aliyun.com/zh/model-studio/omni-realtime-webrtc-access)

The Swift engine on macOS and the Rust engine on Windows open the local microphone after explicit session consent and matching track subscription acknowledgement. The engine sends 48 kHz mono PCM with a recording epoch over the private pipe. The device publisher and worker use Opus RTP. The worker decodes it to 20 ms frames of 48 kHz mono PCM and passes it through the private pipe for encoding by the model transport. The model transport keeps one pending audio candidate and clears it on generation changes. Mic Off keeps the screen track active and retires the current audio SID. In-flight media tail latency, native capture on Windows and macOS, and real Bailian VAD have separate acceptance checks. Voice playback uses separate authorization.

```mermaid
sequenceDiagram
    participant Native as Native engine and floating bar
    participant Device as Device publisher
    participant Gateway as Session gateway
    participant Worker as LiveKit and room worker
    participant Model as Bailian realtime model
    Native->>Device: Start publisher after session consent
    Device->>Gateway: Request screen and microphone grant
    Device->>Worker: Publish H.264 screen track and observation reference
    Worker->>Model: Negotiate independent Opus uplink after first frame pairs
    Model-->>Worker: Accept audio track and confirm session configuration
    Worker-->>Device: Microphone ready
    Device-->>Native: Microphone ready, stays off
    Native->>Device: User presses Mic, request new recording epoch
    Device->>Worker: Publish microphone track and announce SID
    Worker-->>Device: Subscribed to that SID
    Device-->>Native: Confirm current recording epoch
    Native->>Device: Start recording and send PCM over private pipe
    Device->>Worker: Opus RTP
    Worker->>Model: Re-encoded Opus RTP
    Native->>Device: Mic Off, revoke local capture and send stop
    Device->>Worker: Retire the current SID
    Worker->>Worker: Unsubscribe and clear the recording generation
```

Server rooms use the same microphone revocation order for **Cancel response**. The native engine passes the response ID pinned at the click to the device publisher. The worker verifies the lease and forwards the request to the model transport, which holds the Bailian event channel and current response state. It rechecks the target, sends one `response.cancel`, and acknowledges a cancellation terminal for the same response. Authorized video continues during the wait and reply text is suppressed. A missing terminal event or an overlapping response revokes the room. [Interaction RFC §28](skydive-interaction-rfc.md#28-cancel-the-current-live-response)

## 4. Multi-display composition, accessibility, and Ink

See [Interaction RFC §15](./skydive-interaction-rfc.md#15-local-control-inspection-on-macos) for macOS control inspection, [§16](./skydive-interaction-rfc.md#16-local-multi-display-preview-on-windows) for the Windows one-shot multi-display preview, and [§17](./skydive-interaction-rfc.md#17-windows-picture-models-and-desktop-ink) for Windows picture model annotations. See [§19](./skydive-interaction-rfc.md#19-local-control-inspection-on-windows) for local Windows UIA control inspection. Windows single-source WebRTC publishing and opt-in WASAPI/Opus microphone uplink are documented in [§20](./skydive-interaction-rfc.md#20-single-source-live-webrtc-development-on-windows) and [§21](./skydive-interaction-rfc.md#21-live-microphone-uplink-on-windows). The direct preview also supports an independently approved multi-display scope and a single H.264 canvas. [Interaction RFC §22](./skydive-interaction-rfc.md#22-realtime-full-display-and-multi-display-development-on-windows)

Both desktop engines can stage validated Live Ink suggestions on a local blank canvas. [Interaction RFC §23](./skydive-interaction-rfc.md#23-live-ink-suggestions-on-macos-and-windows) The opt-in preview receipt, exact echo, and single continuation are documented in [Interaction RFC §24](./skydive-interaction-rfc.md#24-live-ink-preview-receipt-and-follow-up).

Pausing Live ends the current publishing session. Resuming requires fresh source and destination consent after native capture and local task cleanup. [Interaction RFC §25](./skydive-interaction-rfc.md#25-manual-pause-and-fresh-consent)

Users can ask typed questions about an approved picture when the microphone is unavailable or Live is off. The same picture worker returns text for a local answer window or coordinates for Ink that passes a fresh pixel check. [Interaction RFC §26](./skydive-interaction-rfc.md#26-picture-questions-without-a-microphone)

Before opening a new preview, Desktop checks which modes are configured through the existing private workers. Web Shell receives only mode availability and prompts the user to choose. The native preview separately confirms the destination and capture scope. [Interaction RFC §27](./skydive-interaction-rfc.md#27-check-model-configuration-before-opening)

The native Live preview can discard the current response and request cancellation. It checks the locally observed response and the provider's terminal event, and closes the connection when it cannot confirm cancellation. [Interaction RFC §28](./skydive-interaction-rfc.md#28-cancel-the-current-live-response)

The direct macOS and Windows development previews offer separate consent for model speech. The confirmed model track feeds the Swift WebRTC audio device on macOS and the Rust Opus decoder and WASAPI player on Windows. Canceling or muting revokes playback for the connection. Completed text or audio transcripts can still be displayed. Server rooms can enable playback on a new, explicitly consented lease. The worker publishes a dedicated Opus track and the verified device subscriber sends bounded PCM to native playback. [Room playback](./skydive-interaction-rfc.md#36-play-model-voice-through-a-server-room) [macOS interaction](./skydive-interaction-rfc.md#29-play-realtime-model-voice-on-macos) · [Windows interaction](./skydive-interaction-rfc.md#30-play-realtime-model-voice-on-windows)

| Module                         | macOS                                                                                                 | Windows                                                                                                                                                                  |
| ------------------------------ | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Native capture and composition | Swift, ScreenCaptureKit, and Metal. Capture approved displays and exclude Skydive's rendering process | Rust with Win32/WinRT, Windows Graphics Capture, and D3D11. Per-Monitor DPI Awareness V2. Use supported exclusion for own overlays and pause media if verification fails |
| Accessibility and tracking     | AXUIElement, AXObserver, public window enumeration, and recalibration                                 | UI Automation (UIA), WinEventHook, window bounds, and recalibration                                                                                                      |
| Input and takeover             | CGEvent / Event Tap and available AX actions                                                          | Non-elevated `SendInput`, input monitoring, and UIA Patterns. Pause at boundaries such as UIPI or the UAC secure desktop                                                 |
| Overlay                        | Nonactivating click-through NSPanel / independent `CanvasWindow`, rendered with Metal                 | Nonactivating transparent windows / independent `CanvasWindow`, rendered with DirectComposition and Direct2D/D3D                                                         |

The first release shares user-selected displays. A future window-only source would require platform window capture APIs such as `SCContentFilter(desktopIndependentWindow:)` or `CreateForWindow`. Use public platform APIs. Initial release targets are macOS 14 and Windows 11. Signed installation, capture exclusion, and control compatibility determine the supported OS and architecture matrix. [ScreenCaptureKit filters](https://developer.apple.com/documentation/screencapturekit/sccontentfilter) · [AX notifications](https://developer.apple.com/documentation/applicationservices/1462089-axobserveraddnotification) · [Windows Graphics Capture](https://learn.microsoft.com/en-us/windows/win32/api/windows.graphics.capture.interop/nn-windows-graphics-capture-interop-igraphicscaptureiteminterop) · [Windows overlay capture behavior](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setwindowdisplayaffinity)

- **Composition.** Render the active display at full detail and other authorized displays as thumbnails. Mark the display under the mouse. Per frame, record tile bounds, valid pixel rectangles, display ID, rotation, DPI, and OS coordinate transforms, including negative origins and mixed scaling or rotation. Thumbnails accept only `focus_display` with no click-through target. Main display, scope, or topology changes increment `displayEpoch` and require a fresh full-detail frame. Crops carry their transform back to the composite.
- **AX/UIA.** Snapshot authorized, visible app windows with a deadline and depth/node budgets. Flatten layout containers, associate labels, and exclude invisible subtrees and sensitive values. Send `baseRevision → axRevision` deltas and request a full baseline if it is missing. Element tokens are scoped to a window instance, AX revision, and observation. Resolve and check again at execution. If the provider stalls or semantic access is unavailable, use full-detail pixel targeting for preview or as an identification aid. A local approved control and action must match before real input. Pause when target or focus safety cannot be established.
- **Desktop annotations.** Use `ink.begin`, `ink.points`, `ink.commit`, and `ink.clear`. Draw arrows, plain-text labels, vector boxes, and samples with `x,y,pressure,t`, mapping normalized pressure `[0,1]` to stroke width. Map initial frame coordinates into target-window coordinates. Cap independent CanvasWindows at 32 across the process and offer transparent per-display overlays. Render incremental previews under point, size, rate, and lifetime caps. InkTracking anchors to a process generation and local window instance. Reject creation and discard old anchors if AX, capture, and window enumeration cannot be matched uniquely. Window-level tracking updates the transform on moves, resizes, cross-display DPI changes, and rotation. Hide or clip when minimized, occluded, or identity is lost, and clear on close. Overlays are click-through by default and excluded from media. Verify exclusion separately for windows owned by the host and by the engine. While native consent UI, screen lock, protected focus, or unknown safety monitoring is present, gate capture/AX/audio before encoding and egress, drop unsent data, and cancel model requests. Media already transmitted cannot be recalled. Confirmation cards use separate native windows. The user can clear annotations, which cannot cover safety indicators or act as consent controls.

## 5. Observation, action, and takeover protocol

See the [streaming actions RFC](skydive-streaming-actions-rfc.md) for the implementation scope and phased acceptance of line commands, `begin → delta → ready`, physical-input takeover, and transparent Live overlays.

```mermaid
sequenceDiagram
    actor U as User
    participant H as Web Shell / Tauri
    participant E as Native engine
    participant P as Planner
    participant M as Realtime WebRTC multimodal model
    U->>H: Click Skydive and confirm scope, model, and destination
    H->>E: Grant the current session
    par Continuous observation
        E->>P: Observation f41 metadata and AX delta
        alt Local deployment
            E->>M: Publish authorized desktop video track
        else Server deployment
            E->>P: Send H.264 via LiveKit
            P->>M: Send paired frames via separate model video track
        end
        P->>M: Typed task and bounded AX over the model DataChannel
    and User can take over at any point
        opt User takes over or presses Stop
            U->>E: Physical input or Stop
            E-->>P: NACK, invalidate generation, include receipt watermark
        end
    end
    M-->>P: Model events, complete proposal, and verifiable observation association
    P-->>E: begin / delta / ready or cancelled
    alt Current observation, matching target and grant
        E->>E: Persist intent and validate before OS dispatch
        E-->>P: Dispatch receipt
        E-->>P: Fresh frame or AX to check expected effect
    else Takeover, stale context, changed conditions, or denial
        E-->>P: Reject or pause, wait for new observation
    end
    U->>H: Resume or Stop
```

- **Observation identity.** The engine mints and indexes short-lived observations containing `sessionEpoch, taskRevision, controlEpoch, frameId, displayEpoch, captureMono, axRevision`, scope, and target-window fingerprint. The adapter binds the command to the observation actually used for that request or streaming decision. Model text cannot confer observation identity. The executor checks foreground identity, target coordinate or element, permissions, and recent changes in relevant regions. A WebRTC send or SFU receipt confirms transport progress only. The Planner attaches an observation reference to a realtime action only if the model interface verifies the observation or bounded observation set used for the decision. See §7. Beyond the provisional execution budget, continue only when a recent frame proves the scope, target, and relevant region still match. Replan when the relevant region cannot be verified. Each command has a hard deadline that approval cannot extend.
- **Actions.** A small typed vocabulary accepts one command per line or structured model output. The Planner strictly parses it and supplies `commandId, batchId, seq, observationRef`. Each session has a bounded serial execution queue. The next action with a UI side effect waits for a fresh result triggered by relevant region or AX changes. Expiry yields uncertainty. `begin/delta` updates the virtual pointer, text, or Ink preview. Only a fully validated `ready` can dispatch a click, key event, or write. `cancelled` discards uncommitted previews. The native engine positively admits the signed app identity, window instance, recognized control, specific operation, and session scope. For example, write plain text only in a recognized field of an approved editor. The user handles unknown controls, pixel clicks or key presses with unclear effects, global shortcuts, external sends, deletions, authorization, account changes, and payment submission. The MVP uses validated single-call semantic actions and input primitives that pass failure injection between down and up. Verify partial group dispatch and record it as `uncertain`. Multi-event input that fails the crash gate stays disabled until a separate local watchdog with the necessary OS input permission can recover Agent-owned input. After Stop, the only input exception is releasing input still owned by the Agent. The UI pauses immediately on crash. Screen, AX, and note text are observations and cannot change capabilities or grants.
- **Takeover.** A local execution arbiter orders input monitoring and injection. Recheck `controlEpoch`, current hit target, focus, and grant immediately before dispatch. Cancellation does not wait for AX or database I/O. Reject if validation times out. On physical input, unexpected focus, monitoring failure, screen lock, loss of the selected Planner/model link, or desktop host loss, increment `controlEpoch`, flush queued work, release Agent-owned held input, stop streaming observations, and send `input.nack`. Stop takes the priority local path without waiting for the server. The user explicitly resumes through the host and the Planner starts with fresh state and frames. Input already submitted to the OS may take effect. The receipt records uncertainty.
- **Reconciliation.** Record Planner acceptance by `inputId` independently of planning. Record desktop `rejected / dispatched` by `commandId`, then `observed / uncertain` using fresh visual or AX evidence. Assign success only when the expected change is observed. A durable task receipt names `mutationId + stateRevision` after SQLite commits. Redelivery reads the existing receipt. For uncertain effects, the user inspects the UI before replanning.

## 6. Local SQLite and resumption

The macOS and Windows development previews persist picture tasks, Live sharing status, and one encrypted Live note per workspace in SQLite. The user can edit or clear the note before sharing. The note is saved in the same transaction as task creation and stays visible to the local user only. macOS uses CryptoKit and Keychain, and Windows uses current-user DPAPI to encrypt picture questions and Live notes. See [Interaction RFC §14](./skydive-interaction-rfc.md#14-local-task-history-and-retry-on-macos) and [§18](./skydive-interaction-rfc.md#18-local-picture-task-history-and-retry-on-windows).

The engine is the sole writer of the per-user database. One control lease can be active per interactive desktop. Partition tasks by workspace and task ID. Use SQLite WAL, `synchronous=FULL`, and `user_version` migrations. A separate SQLite worker handles writes. Refuse injection on timeout and recheck the generation after the commit. Batch noncritical reconciliation and schedule checkpoints away from busy control periods. Restrict the directory, database, and sidecars to the OS user. Encrypt note bodies, task prompts/summaries, and sensitive event fields with standard AEAD and keep the key in Keychain/DPAPI. Raw media, raw AX trees, and injected input text stay off disk by default. Logs carry counts, disposition reasons, and timings.

| Table                       | Transactions and recovery                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tasks` / `state`           | Task prompt/summary, queue and progress state, and authorization-scope identifiers. Compare and swap on `expectedRevision` and return the current version on conflict. Permission snapshots are audit records and fresh consent is required to reopen                                                                                                                                                                                                                                                |
| `files`                     | SQLite-backed virtual notes. Allow bounded, versioned, idempotent read/write of a task's `notes.md`. Share `memory.md` across tasks only after user opt-in and within a workspace. Reject host paths and implicit database pulls                                                                                                                                                                                                                                                                     |
| `action_journal` / `outbox` | Scope the unique key to grant, task, session, and command. In one transaction before injection, persist intent, idempotency record, and the receipt to synchronize. A write failure prevents injection. Record dispatch outcome and append verification after observing the UI. The outbox sends state and receipts only. On crash, missing outcomes and unknown effects become `uncertain` and block automatic progression pending user review. Model note/task writes also require an active lease |

At context exhaustion or disconnect, retire the old Planner run and retain a bounded task summary, observed effects, and uncertainties. Reconnect using the local revision and a bounded snapshot, fresh frame, and full AX baseline. Share bounded user-selected note excerpts on demand. Changing model or sharing scope ends the run and requires fresh authorization. Let users clear tasks and memory. [SQLite WAL](https://www.sqlite.org/wal.html) · [SQLite synchronization](https://www.sqlite.org/pragma.html#pragma_synchronous)

## 7. Realtime WebRTC models and H.264

| Model path                               | Media and action requirements                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Default · Realtime WebRTC video**      | Open an authorized model session for each task. Stream screen video over the upstream media track. Exchange typed tasks, required AX, and model events through the DataChannel. Only valid proposals with bound observations reach the executor. Stop sending and cancel in-flight decisions on task completion, revocation, or pause. Resume from fresh observations |
| **Explicit compatibility mode · Images** | After confirmation, the local Planner requests frames over IPC. The server Planner decodes desktop H.264, selects images by change and target ROI, and sends them through `image_url` or an equivalent API. Use a model validated for images and action proposals. This mode needs no model WebRTC connection                                                         |
| **P5 experiment · Short video files**    | For endpoints validated for **H.264/MP4 files**, the Planner packages a 0.5–1 s clip with an independent keyframe. Reuse compatible encoded units, encode from pixels when required, and submit inline or via an authorized private upload. Video provides temporal context. Execution still requires a current observation that grounds the target                   |

**First adapter to validate.** Model Studio's `qwen3.8-omni-flash-realtime` is the first test candidate. The documentation specifies an external video track and DataChannel text and model events. The offer must retain `m=audio`, and WebRTC requires VAD mode. In P0, test the first typed turn with the microphone off, follow-up decision triggers, cancellation, and action output in the target region and account. An audio negotiation slot does not permit attaching an unauthorized microphone. If the candidate requires speech to trigger decisions or cannot verify action attribution, qualify another realtime WebRTC endpoint. Users can still choose image mode. The default realtime profile can ship only after at least one endpoint passes end-to-end acceptance. Record capabilities by provider, endpoint, model, transport, and version, and repeat tests on configuration changes. [Model Studio WebRTC access](https://help.aliyun.com/en/model-studio/omni-realtime-webrtc-access) · [Qwen Omni Realtime](https://help.aliyun.com/en/model-studio/realtime)

**Independent codec negotiation.** In local deployment the engine feeds GPU-composited frames to the model PeerConnection. In server deployment the first hop sends H.264 to LiveKit, then the worker decodes, verifies, and feeds pixels to the model PeerConnection. Prefer a hardware-encoded H.264 profile negotiated and tested against the actual SDP answer. Use another validated common codec if required. The first server version budgets for worker decoding and re-encoding. Reuse encoded data only after testing pre-encoded ingest, frame mapping, independent congestion feedback, and keyframe recovery. Connection reuse stays within the same task grant and recipient. The model endpoint receives only the custom Skydive action definitions and bounded context. Extra provider-side tools and MCP remain disabled.

**Action binding.** The adapter tracks submitted video frames for each response turn. It uses verifiable provider correlation to identify the observations used that turn, then maps them to local `frameId`, `displayEpoch`, and control generation. A verified bounded set is sufficient only when the target region and coordinate transform are consistent across the set and the engine can revalidate the current target under §5. RTP send, LiveKit `frame_ready`, local send time, and a frame number echoed in ordinary model text are insufficient. P0 tests alternating synthetic scenes, reordering, loss, display switches, and responses crossing turns. Without trusted correlation, show advice or a preview in Web Shell only. Device lock, takeover, revocation, or loss of the model event link flushes local work and cuts off the relevant upload immediately. The worker stops publishing and cancels model responses upon revocation. An independent short lease bounds remaining upload authority if the connection is lost.

The macOS Swift app embeds a pinned, signature-checked `LiveKitWebRTC.framework` (macOS slice of the public XCFramework) for device-side WebRTC. For desktop-to-LiveKit publishing, feed composited buffers through the Swift SDK's `BufferCapturer` and prefer H.264 negotiation and VideoToolbox hardware encoding. Windows uses a Media Foundation H.264 MFT and the pre-encoded source in LiveKit Rust SDK (≥ 0.7.53) to publish Annex B access units. Attach SPS/PPS to IDRs and forward keyframe and rate feedback from the SDK. Where hardware encoding is unavailable, allow software only on devices meeting resource and latency gates. The device-to-LiveKit track uses one spatial layer, disables simulcast, and is tested without B-frames. The model track negotiates independently. P3 uses fixed ceilings and standard WebRTC congestion feedback, with keyframes for recovery and display switches. P5 tests adaptive frame rate and thumbnail resolution. Start at 1080p composite, 8–15 fps, and 0.8–3 Mbps. Keep encoder and model sampling rates independent. Replace stale frames before encoding and let WebRTC handle encoded packet loss and keyframe recovery. First-run setup requests microphone permission and starts with the mic off. Add live voice in the final stage with explicit user activation and verified audio model support. The local engine can publish an authorized audio track directly to the model. In server mode the worker forwards authorized audio from LiveKit to the model audio track. Prefer negotiated and validated Opus. [LiveKit Swift distribution](https://github.com/livekit/client-sdk-swift-xcframework) · [BufferCapturer](https://docs.livekit.io/reference/client-sdk-swift/documentation/livekit/buffercapturer/) · [Low latency VideoToolbox](https://developer.apple.com/documentation/videotoolbox/encoding-video-for-low-latency-conferencing) · [LiveKit pre-encoded publishing](https://docs.livekit.io/transport/media/pre-encoded/) · [Media Foundation H.264](https://learn.microsoft.com/en-ca/windows/win32/medfound/h-264-video-encoder)

The first WebRTC hop requires exact media-to-observation metadata correlation. Windows can use LiveKit's native frame metadata. Probe the equivalent API on macOS. If the pinned Swift SDK lacks a public API, reserve a small high-contrast marker region in the composite. Encode the media generation and frame number locally. The receiver decodes and crops the marker, validates its integrity, and pairs it with matching DataChannel metadata under time and count caps. Never join by arrival order. The correlation payload carries only media generation, frame ID, reference, and layout version, capped at 256 B. Drop observations with unreadable markers or missing metadata. After packet loss, a marker can decode while the target region is concealed from older pixels. The receiver must distinguish executable frames from damaged or ambiguous frames. The latter support preview only. Resume execution after a new IDR and a verified fresh observation. If the SDK cannot establish recovery, video still supports preview. To continue control, send a fresh still image with its observation ID and image digest in one message over an authenticated connection for the same session. Gate this fallback on end-to-end validation. The reference design's H.264 SEI/NTP scheme is an option for timing diagnostics after codec and TURN/SFU validation. Forward repaired observations on the same authorized model track in default mode. Successful first-hop correlation still requires model action binding. [LiveKit frame metadata and SDK support](https://docs.livekit.io/transport/media/frame-metadata/)

**Current P3 implementation.** The public capture and subscription APIs in the pinned LiveKit RTC Node version lack the required per-frame metadata. Both development clients use a 32-pixel marker strip on the first hop, with narrow frames padded to 192 pixels. The worker crops out the strip and padding before uplink to the model. The marker and directed DataChannel message carry the same random 96-bit identifier. Metadata is at most 256 bytes and contains the lease, sequence, layout generation, content dimensions and device monotonic timestamp. The composite timestamp refers to the frame set. Per-display capture times remain relevant to local action freshness. The worker keeps up to three frames and twelve metadata records for the current device participant, with a 500 ms pairing window. It rejects expired, duplicate, obsolete-layout and revoked observations. The acknowledgement verifies observation transport. Target-region decode integrity, actual model frame consumption and action authorization have separate acceptance criteria. [Interaction RFC §34](skydive-interaction-rfc.md#34-per-frame-acknowledgement-in-a-server-room) · [RTC Node VideoSource](https://docs.livekit.io/reference/client-sdk-node/classes/VideoSource.html)

**Backpressure.** Keep only the latest capture buffer per display. Scale and composite on the GPU and read back the composite or ROI on demand. Allow one in-flight decision and one latest pending observation per session, with a separate media send limit. Cancel immediately on a control or display generation change. Bound server subscriptions, frame joins, model concurrency, and queue delay. Reject excess sessions. Reduce thumbnail quality and model sampling rate first to protect active display legibility and takeover.

### Capture, transport, and inference performance

| Hop                            | Selected path                                                                                                           | Costs and switching criteria                                                                                                                                                                                                                                                                           |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Device engine to local Planner | Default IPC carries signaling, observation references, AX, and model events. Image mode carries selected frames or ROIs | The engine sends default video directly to the model. Measure copy and readback costs in image mode                                                                                                                                                                                                    |
| Device to server Planner       | For frequent observations, hardware-encode H.264 once on the device and stream over WebRTC                              | Inter-frame prediction reduces static-region bytes. Encode, decode, first keyframe, and loss recovery have costs. When decode integrity is indeterminate, recover via a keyframe or send a fresh still to the worker over the same authorized session. Measure bytes and latency at matched legibility |
| Planner to image or file API   | Use bounded frames, ROIs, or clips only in explicit compatibility or experimental modes                                 | Measure image API bytes, visual tokens, packaging, and sampling costs separately                                                                                                                                                                                                                       |
| Video sender to realtime model | Use a dedicated model track by default, within the endpoint's resolution and frame rate limits                          | Measure send and actual sampling rates, action observation age, visual tokens, and transcoding costs. Test bitrate and model visual costs separately                                                                                                                                                   |

To choose a remote media path, estimate still-image bandwidth at the observed rate and compare it with measured RTC bitrate. At matched legibility, a 150 KiB average JPEG costs roughly 1.23 Mbps at one image per second and 12.3 Mbps at ten. A 1.5 Mbps H.264 stream fits the latter workload better. Include first frame, recovery, protocol overhead, and hardware encoder availability in the actual decision.

1. **Remove serial per-action snapshot round trips.** Reuse the same capture stream after consent. Frame and AX acquisition run before dispatch, and the same stream observes feedback after dispatch. Trigger fresh observations on relevant visible changes, including display switches, window changes, target regions, and local effects. Reduce model sampling when idle and tune media capture rate in P5. Replace only unencoded buffers under load and preserve decoder references. Compare sparse stills in explicitly authorized image mode.
2. **Shrink requests while preserving grounding.** Default realtime mode uses the negotiated video track with compact task and AX events. In image mode, send a fresh selected image with AX context and use change detection to control sampling. Use native-scale ROI when useful, with its coordinate transform. Retain a compact state summary, relevant AX, and action receipts for longer tasks. Bound sampling, encoding, and model requests separately, with one request in flight and one pending observation per session. Reuse provider connections and cache stable text prefixes where supported. Cross-frame feature reuse requires a verified realtime endpoint.
3. **Reduce the wait between model output and execution.** Validate each complete executable `ready` in the existing bounded action stream. A complete action can proceed before trailing text. Preserve the reference to the actual model observation, local focus/grant/lease checks, SQLite persistence, and human takeover. Observe again when the UI is uncertain. Reconcile dispatched actions with unknown effects as before.
4. **Keep verifiable repeat observations on-device.** P5 may evaluate very short deterministic sequences proposed together by the model and dispatched one at a time, such as focusing an approved editor field and then typing draft text. Each subsequent step requires a new local observation proving the previous expected result and matching the already approved target and operation. Limit the path to explicitly admitted ordinary productivity actions within the grant. UI changes, takeover, or unconfirmed effects cut the sequence and trigger replanning. Account separately for model-grounded actions and local conditional steps. Never rebind old coordinates to a fresh frame.

## 8. Staged delivery and acceptance

Ship each stage as separate small PRs. Merge verifiable contracts and components before enabling the product entry. Enable each platform after its release gate passes.

| Stage                                 | Reuse and adapt                                                                                 | Build and runtime dependencies                                                                                                                             | Required evidence                                                                                                                                                                                                                                                                                                               |
| ------------------------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0 Feasibility                        | Compare CUA/Live Host cases and reuse model routing                                             | Signed prototypes on both platforms, executor comparison, and two-hop WebRTC/H.264 probes                                                                  | Select executor and freeze synchronous screenshot baseline. Verify scope, correlation, revocation, takeover, and injection crash handling. Use a real candidate to verify SDP codec, consecutive typed decisions with mic off, action output, and observation binding. Qualify another realtime endpoint if the candidate fails |
| P1 Mac local loop                     | Reuse Tauri, Web Shell, model routing, and the P0 executor                                      | Swift engine, GPU composition, SQLite, IPC, and realtime model adapter. Default mode opens only device-to-model WebRTC. Image mode is a separate choice    | On a real device verify capture stays off before activation, first typed task via realtime video, actions and result receipts. Test display changes, stale results, takeover, and cutoff on Stop. Test offline use and safe switching in image mode separately                                                                  |
| P2 Mac floating bar, Ink, and hotkeys | Port Live Host permissions, shortcut conflicts, and window geometry. Use CUA/Host overlay cases | Window following and three-position snapping, Metal InkTracking, 32 CanvasWindows, and a user-optional hotkey helper                                       | Change DPI, rotate, switch displays, occlude, test same-title windows, and destroy/recreate windows. Reject window 33. Keep legible Ink out of model frames and away from focus. Hotkeys reveal or stop only                                                                                                                    |
| P3 Server                             | Reuse native window and display composition, P1 protocols, SQLite, and model event adapter      | Optional macOS/Windows x64 device publisher, gateway, standby room, LiveKit/H.264, Planner worker, second WebRTC connection, and TURN when needed          | Verify permission and capture on both platforms, weak networks, ICE/TURN, cold connects, consent gating, two-hop frame-to-action correlation, lease teardown, and the live Realtime endpoint                                                                                                                                    |
| P4 Windows parity                     | Reuse both deployment protocols, state, and CUA Windows cases                                   | Signed Windows engine, WGC/DirectComposition, Media Foundation, UIA, and platform WebRTC sender                                                            | Test mixed DPI, UAC, lock, window following, Ink, and takeover on real devices, plus realtime model paths for direct local publish and server relay                                                                                                                                                                             |
| P5 Performance, voice, and file mode  | Port Live Host device, mute, and generation semantics                                           | Server Opus uplink, authorized native voice, playback and interruption, adaptive frame rate and quality, standby tuning, conditional steps, and file video | Verify track authorization and generation revocation with synthetic audio. Measure actual device permissions, noise, latency, interruption, and cost separately. Check the 10× performance target and encoded-data reuse before enabling each enhancement                                                                       |

**Security acceptance** covers forged UI/IPC activation, stale or duplicate commands, lost AX baselines, window and scope changes while waiting for approval, instructions in screen or note content, screen lock, permission revocation, password focus, crash, and disconnect. Test the sharing scope for both the media and execution paths. Warn at activation that visible content on shared displays will leave the device when applicable. Pause when native safety UI or monitoring fails. The default persists neither cloud history nor raw media. The service and external model are disclosed separately, and the operator verifies upstream retention.

### Measuring the 10× speedup target

The **primary metric** is steady-state **See-to-Click P95** with consent and the connection ready. Timestamp the prescribed visible change in the fixture app. End when the correct action passes local checks and is dispatched. Also measure actual UI effect, full-task success, and elapsed time. A 10× result requires `P95_baseline / P95_Skydive ≥ 10` with the same tasks and model configuration, matched small-text legibility, and no drop in success. Report cold first-action and impaired-network results separately. Warmup improves startup and is excluded from the steady-state ratio. Count refusals, timeouts, wrong clicks, and unfinished attempts to avoid selecting only fast successes.

| Controlled comparison                                                    | Question to answer                                                                                                                                                  |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Synchronous snapshot → full image to model → dispatch → next observation | Reproduce the old Computer Use per-step snapshot baseline using existing capture, dispatch, and model configuration                                                 |
| Continuous observation and local IPC frame selection                     | How much do capture overlap, change triggers, and ROI save on the critical path?                                                                                    |
| On-demand JPEG versus H.264 on the device-to-server hop, direct and TURN | Do actual bytes and latency at matched legibility pay for device encode, decode, and recovery?                                                                      |
| Cold join versus HTTPS preconnect versus standby room reuse              | Measure entry, consent, and first task submission to handshake, first usable frame, and first action. Record standby cost, reuse rate, and fallback rate            |
| Images, clips, realtime endpoints, or bounded conditional steps          | Measure first executable action, visual tokens and API bytes per successful action, and correctness. Report changes in model or use of conditional steps separately |

An initial **200 ms** warm budget example allocates **65 ms** from visible change to usable Planner input, **100 ms** from model request to the first complete action, and **35 ms** to downlink, local persistence, validation, and dispatch. Use this budget to find bottlenecks. A measured 2 s baseline requires 200 ms to reach 10×. Measure wall-clock end-to-end P95 rather than adding per-stage percentiles. If mandatory inference after same-model optimization still has a 450 ms P95, a 2 s baseline bounds the gain to about 4.4×. Evaluate realtime endpoint tuning or verifiable conditional steps in P5 and report those configurations separately against accuracy and cost. Claim 10× only for scenarios that meet the end-to-end target.

Fix model, tasks, displays, hardware, and network per comparison. Collect at least 30 independent tasks and 200 action attempts with known targets in each comparison. Cover static small text, scrolling, display changes, dual 4K, and rapid AX changes, plus direct connectivity, 40 ms RTT, TURN, and impaired conditions. Record P50/P95/P99, first token, first complete action, actual Observation Age, bytes and visual tokens per successful action, CPU/GPU, queue waits, readback, and transcodes. Measure cross-host acknowledged latency on a device monotonic clock keyed by `frameId`. Keep existing initial P95 gates of ≤ 50 ms for local takeover, ≤ 60 ms from composite to local Planner, and ≤ 200 ms from capture to server acknowledgment at 40 ms RTT. P3 still tests 95% of frames passing association and integrity within 500 ms under 1% random packet loss, P95 ≤ 1 s from display switch to a usable frame, and pause after 1 s without one. Pin the baseline in P0, retest in P1/P3 and Windows P4, and report a P5 attainment matrix. Time first-hop frame receipt and the first valid model action separately.

### Three independent audit rounds

| Round                               | Review scope                                                                        | Resolutions in this RFC                                                                                                                                                       |
| ----------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Forward audit                    | Trace user requirements to repository integration, platform APIs, and stage gates   | Separate full-display sharing from app control, specify the Windows Media Foundation to LiveKit pre-encoded path, and add crash testing for multi-event input                 |
| 2. Reverse and security audit       | Trace failures from disconnect, takeover, permission changes, and crashes           | Admit specific controls and actions locally, disable input primitives that fail crash testing, and define server lease revocation and SQLite recovery for unresolved actions  |
| 3. Performance and regression audit | Recheck second-round blockers and evaluate video, sampling, queues, and persistence | Verify frame correlation and target-region integrity separately, bound frame metadata and model concurrency, and measure acknowledged latency on the device's monotonic clock |

One independent subagent completed all three document audits. P0–P5 validate execution on real platforms, models, and network conditions.
