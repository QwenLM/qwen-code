# Qwen Code desktop shell

This package is an isolated Tauri 2 shell around the existing Web Shell. It does not contain a second UI.

Window zoom follows `Cmd`/`Ctrl` + `-`/`=`/`0` and `Ctrl`+wheel (a trackpad pinch), and the chosen factor is restored on the next launch. The shortcuts are captured in the webview and applied by the shell, which owns the factor: the webview engines expose no zoom UI, and WebView2's own zoom control is off by default.

## Runtime layout

`npm run build:runtime` prepares `runtime/qwen-code/` with:

- the current platform's Node.js runtime,
- the bundled `qwen` CLI,
- the built Web Shell under `lib/web-shell/`.

The Tauri app starts `qwen serve` on an ephemeral loopback port with a per-launch bearer token, waits for `/health`, and then opens that same daemon-served Web Shell in the native window.

Use **Settings → Daemon → Local Control** to temporarily share the live daemon with a phone on the same Wi-Fi. The Web Shell displays a QR code, keeps the computer awake while sharing is enabled, and closes the LAN listener when the user turns it off.

## Local development

From this directory:

```bash
npm install --workspaces=false
npm run build:runtime --workspaces=false
npm run dev --workspaces=false
```

The first two steps are one-time setup. After that, `npm run dev` is all you need.

`build:runtime` bundles the current platform's Node.js, the `qwen` CLI, and the built Web Shell into `runtime/qwen-code/`. Re-run it only when you change the CLI or Web Shell source.

Use `QWEN_DESKTOP_WORKSPACE=/absolute/path` to override the initial workspace. The app otherwise restores its saved primary workspace or creates `~/Documents/Qwen` on first launch. `QWEN_DEFAULT_WORKSPACE_DIR=/absolute/path` relocates that first-launch default, matching the Electron shell. Add and switch project workspaces from the Web Shell after startup.

### Skydive development preview on macOS

After building the current Web Shell runtime, build the local interaction preview and start Desktop in debug mode from this directory.

```bash
skydive_preview="$(mktemp -d)/Skydive.app"
./skydive/macos/build-preview.sh "$skydive_preview"
QWEN_DESKTOP_SKYDIVE_APP="$skydive_preview" npm run dev --workspaces=false
```

Click **Open Skydive** in the composer and choose a configured **Live** or **Picture** mode, or **Local preview** for on-device use. Desktop checks model configuration before opening a system permission dialog. The **Draw sample** menu can draw a local arrow, label, box, and pressure stroke on the overlay or pin them to an independent canvas. **Inspect picture** on macOS 14.2 and later reads one cropped picture of the current target. The picture stays in memory. **Show sample marker** places Ink using the picture coordinates. A release build ignores the preview environment variable. [Interaction RFC](../../docs/design/skydive/skydive-interaction-rfc.md#27-check-model-configuration-before-opening)

On macOS 14.2 and later, **Inspect screens** briefly captures the displays approved during setup and opens a local composite. The display under the floating bar gets the main tile. Use `./skydive/macos/build-preview.sh --test` to verify timing, mixed-display coordinates and Metal compositing with synthetic pixels before testing the physical displays. [Multi-display preview](../../docs/design/skydive/skydive-interaction-rfc.md#9-local-multi-display-preview-on-macos)

For **Live via room**, enroll the gateway, SFU and model destination in the debug Desktop environment. When both routes are configured, **Live** opens the direct route and **Live via room** opens the enrolled route. The native confirmation covers the selected source and destinations before Skydive starts the local device publisher. Set `QWEN_DESKTOP_SKYDIVE_REALTIME_DISPLAYS=1` to offer the approved display composite as a source. [Device publisher setup](../skydive-service/README.md#run-the-desktop-device-publisher)

For one-shot picture questions and annotations, launch the debug Desktop with `QWEN_DESKTOP_SKYDIVE_PICTURE=1` and the bundled runtime built from this checkout. Configure a user-level OpenAI-compatible Chat Completions model with `capabilities.vision`, `baseUrl` and `envKey`. Store that key in the Qwen home `.env` so the isolated worker can resolve it without handing the credential to the Swift preview. Review the native picture, click **Ask model**, select the exact destination and confirm with **Send picture**. General questions can produce a local text answer. Select **Allow desktop annotations** when requesting a mark. Ink passes a fresh pixel check before drawing. [Picture questions](../../docs/design/skydive/skydive-interaction-rfc.md#26-picture-questions-without-a-microphone)

After activating **Send picture**, Skydive saves the picture question and task state in `~/Library/Application Support/Qwen Skydive Preview`. The question is encrypted with a Keychain-held key and scoped to the verified Desktop workspace. Inspect a new picture and choose **Ask model** to review or retry the most recent question. **Forget picture tasks** clears that workspace's picture records after confirmation. Run `skydive/macos/build-preview.sh --test-store` from this directory for the keyless SQLite, recovery, and workspace-isolation checks.

### Skydive development preview on Windows

From this directory in PowerShell, use the MSVC Rust toolchain with a Windows C toolchain and CMake on PATH. Cargo builds the bundled libopus as part of the preview.

```powershell
cargo build --locked --manifest-path skydive/windows/Cargo.toml
$env:QWEN_DESKTOP_SKYDIVE_EXE = (Resolve-Path skydive/windows/target/debug/qwen-skydive-preview.exe).Path
npm run dev --workspaces=false
```

Choose a source in the Windows picker and open the local preview. **Ink** draws a synthetic arrow, label, box, and variable-width stroke on the current window. **Sample** uses the picker item to read one local frame after hiding the preview windows and displays only its dimensions. The Windows preview indicates that no screen is shared, because the selected capture item's name and size cannot establish its monitor identity.

For **Live via room** on Windows x64, use the room enrollment settings when starting debug Desktop. Confirm the window or approved display composite, gateway, SFU and model in the native dialog. The room Worker must decode the first screen frame before the bar shows sharing. [Device publisher setup and room fixture](../skydive-service/README.md#run-the-desktop-device-publisher)

For service-backed microphone uplink on either platform, enable `SKYDIVE_ALLOW_MICROPHONE=1` on both the gateway and worker and set `QWEN_DESKTOP_SKYDIVE_REALTIME_VOICE=1` before launching Desktop. Grant system microphone access, then opt in for the current room. Press **Mic** after the worker confirms the audio path is ready. Test **Mic Off**, **Pause Live** and **Stop Live** using a synthetic task and check the OS recording indicator. [Room microphone acceptance](../../docs/design/skydive/skydive-interaction-rfc.md#35-server-microphone-uplink-development-verification)

For service-backed playback, enable `SKYDIVE_ALLOW_PLAYBACK=1` on the gateway and worker and set `QWEN_DESKTOP_SKYDIVE_REALTIME_PLAYBACK=1` before launching Desktop. On the sharing confirmation, opt in to playback for this session. **Mute voice** or **Cancel response** closes local playback for the lease. Use a new consented session to play again. [Room playback acceptance](../../docs/design/skydive/skydive-interaction-rfc.md#36-play-model-voice-through-a-server-room)

On macOS, set `QWEN_SKYDIVE_WEBRTC_ARCHIVE` to the pinned archive and run `skydive/macos/build-preview.sh --test-room-speaker` from this directory. The test briefly plays a low-amplitude synthetic tone through the default output. It verifies rendering, playback completion and local stop without a model key.

**H.264 test** samples that same picker item for up to four seconds. Its software encoder clamps the output to 960×540 at up to 10 fps. The preview hides its windows, retains the Windows capture indicator, and displays encoded dimensions, frames, and size when the test ends. All samples remain in memory. The Windows Media Foundation runtime and a synchronous H.264 encoder are required. For a keyless native codec check, use PowerShell in this directory after building the preview.

```powershell
(Start-Process .\skydive\windows\target\debug\qwen-skydive-preview.exe -ArgumentList '--test-h264' -Wait -PassThru).ExitCode
```

Exit code `0` confirms eight encoded synthetic frames and an H.264 IDR. [Windows capture and encoding RFC](../../docs/design/skydive/skydive-interaction-rfc.md#11-local-continuous-capture-and-h264-acceptance-on-windows)

Click **Screens** to inspect up to four displays. Confirm each display in the native prompts. The display under the pointer at activation becomes the main tile. The bar and Ink are hidden during capture. Once the approved displays provide matching frames, capture closes and the picture opens locally. Close it to return to the bar. [Windows multi-display preview](../../docs/design/skydive/skydive-interaction-rfc.md#16-local-multi-display-preview-on-windows)

Set `$env:QWEN_DESKTOP_SKYDIVE_PICTURE = '1'` before launching the debug Desktop with the bundled runtime. Configure the same picture model as for macOS. Click **Picture** and confirm the window, review the picture, enter a question, and confirm the displayed model endpoint. Skydive opens a local answer window for text results and applies Ink after checking a fresh picture of the same window when **Allow desktop annotations** was selected. Run `node packages/desktop/skydive/macos/test-picture-worker.mjs --rust` from the repository root after building the CLI bundle to exercise the Rust planner with a local mock and no API key. Add `--answer` to exercise a text reply, or omit `--rust` to run the same fixture against the Swift planner. [Windows picture annotations](../../docs/design/skydive/skydive-interaction-rfc.md#17-windows-picture-models-and-desktop-ink)

The Windows preview stores picture questions locally using the system SQLite and current-user DPAPI. Reopening **Picture** in the same workspace restores the latest question for editing and fresh approval. **Forget picture tasks** clears that workspace's history after confirmation. Run the native SQLite, DPAPI, and file lease tests from this directory on Windows. [Windows local task history](../../docs/design/skydive/skydive-interaction-rfc.md#18-local-picture-task-history-and-retry-on-windows)

```powershell
cargo test --locked --manifest-path skydive/windows/Cargo.toml task_
cargo test --locked --manifest-path skydive/windows/Cargo.toml picture_review_initializes_capture_affinity -- --ignored
```

Choose **Inspect controls** in the Windows picture review to outline visible controls of the confirmed snapshot locally. Keep the target stable until the picture comparison completes. [Windows UIA inspection](../../docs/design/skydive/skydive-interaction-rfc.md#19-local-control-inspection-on-windows)

Set `$env:QWEN_DESKTOP_SKYDIVE_REALTIME = '1'` before launching the debug Desktop with the bundled runtime to show **Live**. Choose a window or display in the Windows picker and review its full-video scope and the exact Qwen-Omni endpoint. **Stop Live** ends sharing. The default is video only. The keyless codec-to-RTP check uses only synthetic frames on Windows. [Windows Live interaction RFC](../../docs/design/skydive/skydive-interaction-rfc.md#20-single-source-live-webrtc-development-on-windows)

```powershell
(Start-Process .\skydive\windows\target\debug\qwen-skydive-preview.exe -ArgumentList '--test-live' -Wait -PassThru).ExitCode
```

To test microphone uplink, also set `$env:QWEN_DESKTOP_SKYDIVE_REALTIME_VOICE = '1'` before launching Desktop. In setup, select **Check Microphone**. Start sharing, then select **Mic on** after the first video frame has been sent. Check the system microphone indicator and the provider's text response. The synthetic voice loopback requires no credentials or microphone. [Windows microphone RFC](../../docs/design/skydive/skydive-interaction-rfc.md#21-live-microphone-uplink-on-windows)

```powershell
(Start-Process .\skydive\windows\target\debug\qwen-skydive-preview.exe -ArgumentList '--test-voice' -Wait -PassThru).ExitCode
```

Set `$env:QWEN_DESKTOP_SKYDIVE_REALTIME_PLAYBACK = '1'` alongside the realtime flag to show the independent Windows playback prompt after confirming the model destination. Select **Yes** to enable playback on the default communications output. **Mute voice** and **Cancel response** stop local playback for the connection. Run `qwen-skydive-preview.exe --test-live-playback` for the local protocol fixture and `qwen-skydive-preview.exe --test-wasapi` for the silent WASAPI write and reset check on a Windows device. [Windows model voice playback](../../docs/design/skydive/skydive-interaction-rfc.md#30-play-realtime-model-voice-on-windows)

Set `$env:QWEN_DESKTOP_SKYDIVE_REALTIME_DISPLAYS = '1'` with the realtime flag before launching Desktop. Choose **Live screens**, approve each test display and then the complete list and model endpoint. Keep the pointer on an approved display. To switch the main tile, move to another approved display and wait for a new frame from every source. **Stop Live** ends the session. Check the Windows capture indicators and verify the decoded layout with test content. The keyless synthetic switch test uses Media Foundation and a WebRTC loopback. [Windows realtime multi-display RFC](../../docs/design/skydive/skydive-interaction-rfc.md#22-realtime-full-display-and-multi-display-development-on-windows)

```powershell
(Start-Process .\skydive\windows\target\debug\qwen-skydive-preview.exe -ArgumentList '--test-live-displays' -Wait -PassThru).ExitCode
```

### Live Ink suggestions

Set `QWEN_DESKTOP_SKYDIVE_REALTIME_INK=1` along with the realtime flag before launching the macOS or Windows development build. The Live consent describes the optional proposal tool. When a matching completed proposal arrives, **Review Ink** opens a blank local canvas with the suggested arrow, text, and an unverified observation notice. For provider testing with a spoken request, enable the realtime voice flag and turn on the microphone in the session. To request a window-bound annotation, stop Live and confirm a picture separately. Qwen-Omni WebRTC tool negotiation and voice-triggered proposals require a real provider test. [Live Ink suggestion RFC](../../docs/design/skydive/skydive-interaction-rfc.md#23-live-ink-suggestions-on-macos-and-windows)

For keyless testing, run the macOS `build-preview.sh --test-live` with the verified framework archive, or run `qwen-skydive-preview.exe --test-live-ink` on Windows. Both use synthetic frames and a local model-event fixture.

For the line-based preview on either platform, also set `QWEN_DESKTOP_SKYDIVE_REALTIME_INK_LINES=1`. Start Live and open **Review Ink** when the first drawing arrives. The canvas updates as model deltas arrive and clears on cancellation or scope loss. This option selects text-only drawing commands for the session. A server-backed room also requires `SKYDIVE_ALLOW_LINE_INK=1` on both the gateway and worker and explicit user consent for the lease. Provider configuration and event matching need real endpoint acceptance. [Room configuration](../skydive-service/README.md#enable-room-line-ink-preview) · [Streaming actions RFC](../../docs/design/skydive/skydive-streaming-actions-rfc.md)

Set `QWEN_DESKTOP_SKYDIVE_REALTIME_INK_FEEDBACK=1` alongside the Ink flag to enable the receipt experiment. The preview returns a fixed receipt for a staged suggestion and requests one text follow-up after an exact echo on the selected reliable, ordered DataChannel. Check the actual provider's echo and VAD behavior with test content before relying on follow-up. [Live Ink feedback RFC](../../docs/design/skydive/skydive-interaction-rfc.md#24-live-ink-preview-receipt-and-follow-up)

### Pause and resume Live

Select **Pause Live** after video sharing starts. The source stops sharing and the floating bar stays visible. After cleanup, select **Resume Live** and confirm the current capture scope and model endpoint. The new session starts with its microphone off. For desktop acceptance, verify the OS capture and microphone indicators turn off on pause and stay off when you dismiss the resume confirmation. [Pause and resume RFC](../../docs/design/skydive/skydive-interaction-rfc.md#25-manual-pause-and-fresh-consent)

When the model identifies one active reply, **Cancel response** mutes the microphone and discards that reply locally before requesting cancellation. The native preview keeps video running if it confirms a cancellation terminal for that reply. Use the macOS `--test-live` or Windows `qwen-skydive-preview.exe --test-live-cancel` for the keyless protocol check. Real endpoint timing and terminal events require provider acceptance. [Response cancellation RFC](../../docs/design/skydive/skydive-interaction-rfc.md#28-cancel-the-current-live-response)

To position an open floating bar from the keyboard, focus **Open Skydive** and press **Down** or **Shift+F10**. Use **Tab** and **Enter** to choose an anchor. Closing the picker returns focus to the launcher. [Keyboard position picker](../../docs/design/skydive/skydive-interaction-rfc.md#38-choose-the-floating-bar-position-with-a-keyboard)

### Skydive development hotkeys

Set `QWEN_DESKTOP_SKYDIVE_HOTKEYS=1` along with the platform's preview path when starting Desktop. The separate native helper uses **Ctrl+Alt+Shift+F9** to reveal Desktop and focus **Open Skydive**, and **Ctrl+Alt+Shift+F10** to stop the current preview. Use Option for Alt on macOS. The user still opens Skydive and confirms sharing through the existing controls. Unavailable shortcut registrations are reported in the development log.

Run `node skydive/test-hotkeys.mjs <helper-path>` for registration, conflict, and pipe shutdown checks. The macOS helper is under `Skydive.app/Contents/Helpers/SkydiveHotkeys`. On Windows, Cargo builds `qwen-skydive-hotkeys.exe` beside the preview executable. [Hotkey interaction RFC](../../docs/design/skydive/skydive-interaction-rfc.md#12-development-hotkeys-on-macos-and-windows)

### Skydive native WebRTC development on macOS

Download the `LiveKitWebRTC.xcframework.zip` asset for the pinned `150.7871.10` release. Set `QWEN_SKYDIVE_WEBRTC_ARCHIVE` to its absolute path when running `skydive/macos/build-preview.sh`. The build verifies the published checksum and signs the macOS framework in the preview app. Run `skydive/macos/build-preview.sh --test-live` with the same environment to test two native peers. The test checks that sending waits for confirmation and verifies the decoded synthetic H.264 canvas pixels. It uses no screen or microphone permissions. [LiveKit WebRTC release](https://github.com/livekit/webrtc-xcframework/releases/tag/150.7871.10)

Use the resulting app in the debug Desktop and set `QWEN_DESKTOP_SKYDIVE_REALTIME=1`. Configure `qwen3.8-omni-flash-realtime` as a user-level `openai` model with `realtimeOnly: true`, the workspace HTTPS API Host as its `baseUrl`, and an `envKey` resolved through the Qwen home `.env`. The base URL is the workspace host without a route. Start **Live** and confirm the approved window and destination. The preview defaults to video only and displays incoming text if the provider emits it. For native voice testing, also set `QWEN_DESKTOP_SKYDIVE_REALTIME_VOICE=1`. Allow system microphone access before starting **Live** and press **Mic** after the session starts. Check the system recording indicator and the remote audio path when you toggle **Mic**, click **Stop live**, or revoke permission. [Bailian WebRTC access](https://help.aliyun.com/zh/model-studio/omni-realtime-webrtc-access)

Set `QWEN_DESKTOP_SKYDIVE_REALTIME_PLAYBACK=1` with the realtime flag to offer **Play model voice on this Mac** during Live confirmation. Select it for each new connection. Add the microphone flag and explicitly turn on **Mic** to test a spoken prompt. **Mute voice** or **Cancel response** disables model audio for the connection. Completed text or the model's audio transcript can still appear in the bar. Use `build-preview.sh --test-live` with the verified archive for the synthetic audio check. [Voice playback RFC](../../docs/design/skydive/skydive-interaction-rfc.md#29-play-realtime-model-voice-on-macos)

For full-display transport acceptance, first verify local capture and overlay exclusion using **Inspect screens** with test content. Launch the debug build with `QWEN_DESKTOP_SKYDIVE_REALTIME_DISPLAYS=1` along with the realtime flag. Choose **Full screens** in the native **Live** confirmation, verify the listed screens and destination, then confirm. The main tile follows the pointer across approved displays without renegotiation. An unapproved display, a layout change to the physical displays, or revoked consent stops the session. The keyless tests separate the local VideoToolbox H.264 round trip (`--test`) from the optional native WebRTC loopback (`--test-live`). [Realtime multi-display RFC](../../docs/design/skydive/skydive-interaction-rfc.md#10-realtime-full-display-and-multi-display-development-on-macos)

With both Live and Picture configured, select **Type…** on the Live bar to pause sharing and ask about a still picture of the attached window. The preview waits for capture and task cleanup and checks that the same window is still valid before opening Picture. Review the picture and approve **Send picture** separately. Canceling leaves Live paused. [Picture questions without a microphone](../../docs/design/skydive/skydive-interaction-rfc.md#26-picture-questions-without-a-microphone)

### Skydive model protocol probe

Run `node packages/desktop/skydive/probe/test-browser-loopback.mjs` from the repository root with Chrome installed for a keyless test. The probe and a simulated answerer use real WebRTC peers. The test checks that a mismatched session confirmation sends no media, then verifies H.264 decode after a matching confirmation with inactive audio.

The standalone probe exercises the model connection with a synthetic numbered card. It can send microphone audio only when selected on the probe page. It requires a Bailian workspace API Host and a key in the local server environment.

```sh
SKYDIVE_API_HOST=your-workspace.cn-beijing.maas.aliyuncs.com node skydive/probe/server.mjs
```

Set `DASHSCOPE_API_KEY` in the invoking shell and replace the example API Host with the host shown for your workspace. Open the loopback URL printed by the probe, select the media you want to test, and connect. With microphone input selected, ask the model to read the test card, then change the card during a response. Stop between modes to test each negotiation independently. This probe reports observed event order and outgoing video RTP. Model frame consumption and desktop actions require their own evidence. [Bailian WebRTC access](https://help.aliyun.com/zh/model-studio/omni-realtime-webrtc-access)

To test function calling, select **Probe one simulated Ink call**, then ask the model to point at the six-digit test number. Once matching function arguments and a successful final response arrive, the client returns one simulated tool result and requests one continuation. This checks events without rendering or operating the desktop. [Bailian client events](https://help.aliyun.com/zh/model-studio/client-events)

To check streamed text, enable **Probe line commands** with **Receive audio** and **Probe one simulated Ink call** unchecked. Enable microphone input for a spoken test. After the synthetic video track starts, say “Read the six-digit number from the card and return one LABEL at 1000 1000.” Change the card and repeat. The log timestamps the card change, a complete LF-terminated LABEL from text deltas, and terminal confirmation. It compares the result against the current and previous cards. This mode sends no tool results and captures no desktop content. The browser loopback verifies the event trace with synthetic model events.

To sample video consumption during a response, also enable **Change card after response header**. Ask the model to output the protocol header, then read the visible number and write the LABEL. A separately delivered header switches the synthetic card automatically. The probe reports a recognized new card only after a matching successful terminal. A previous card or a response that delivers the header and LABEL together leaves mid-response consumption unproven. The browser loopback decodes the changed card from H.264 pixels before replying. The measured delay is from the local card switch to LABEL arrival.

On macOS, `skydive/macos/build-preview.sh --test-live-capture "/absolute/path/Skydive Capture Test.app"` prepares or reuses a signed fixture. With existing screen-recording permission for that fixture, it checks a process-owned target window and its overlay against decoded local pixels. Exit 77 requests no permission and indicates the capture prerequisite is unavailable. A build at a retained path can be authorized and rerun with the same signature.

## Package Desktop with Skydive

Build the local acceptance package from `packages/desktop` after `npm ci --workspaces=false`.

- On macOS 14.2 or later, set `QWEN_SKYDIVE_WEBRTC_ARCHIVE` to the absolute path of the pinned LiveKit WebRTC archive and run `npm run build:skydive --workspaces=false`. The result is an `.app` with the bundled Swift preview, signed framework and hotkey helper.
- On Windows x64 with the Rust MSVC toolchain, Visual Studio C++ build tools and CMake for bundled Opus, run the same npm command. The result is an NSIS installer with the native preview and hotkey executables.

Find the result under `src-tauri/target/<target>/release/bundle/`. The local package is named **Qwen Code Desktop Skydive** and uses a separate application identifier. Its updater is disabled. Its output is intended for testing before release signing and notarization. Start the acceptance app and click **Open Skydive** in the composer. It finds its bundled helpers and runtime. Live and Picture still require a compatible model route in Qwen Code settings and separate native consent. When trying the UI before a model is configured, use **Local preview**.

The acceptance package includes the device publisher and the target LiveKit RTC Node binding under `runtime/skydive-room`. With the four [device enrollment variables](../skydive-service/README.md#run-the-desktop-device-publisher) set in the Desktop process environment, **Open Skydive** also offers **Live via room**. The installed app selects the bundled publisher, and the native dialog confirms the gateway, LiveKit origin, model destination and capture scope before starting it. The deployed room worker resolves the model credentials.

With a direct Live model configured, choose **Live Ink preview** from the installed app to test the line protocol. After native sharing confirmation and the model's configuration acknowledgement, open **Review Ink** on the floating bar. This mode uses text output and a separate drawing canvas. Microphone input has its own consent. Choose **Live** for the normal session with optional voice playback. [Live Ink interaction RFC](../../docs/design/skydive/skydive-interaction-rfc.md#23-live-ink-suggestions-on-macos-and-windows)

On Windows, install the acceptance package, then run the smoke check against the installed executable. Replace the path with your install location.

```powershell
node scripts/smoke-packaged.js 'C:\path\to\qwen-code-desktop.exe' com.alibaba.qwen-code.skydive.acceptance --installed
```

This checks the two helpers beside the executable and requires the installed preview's synthetic Media Foundation, WebRTC and Ink loopback to report completion. It then starts Desktop with its installed runtime and checks that Web Shell loads and the unauthenticated API is denied. The loopback requires no model, screen capture or microphone. Exercise the Windows source picker, microphone permission and room consent separately.

## Debugging

### Runtime log

The daemon log is written to `~/Library/Logs/com.alibaba.qwen-code/desktop-runtime.log` on macOS. Tail it to see `qwen serve` output:

```bash
tail -f ~/Library/Logs/com.alibaba.qwen-code/desktop-runtime.log
```

The desktop state (saved workspace, window position, zoom factor) is stored in `~/Library/Application Support/com.alibaba.qwen-code/desktop-state.json`.

### WebView DevTools

Open the Web Shell's DevTools from the running window with `Cmd+Option+I` (macOS) or `Ctrl+Shift+I` (Windows/Linux). This lets you inspect network requests, console output, and the React component tree.

### Environment variables

| Variable                       | Purpose                                                             |
| ------------------------------ | ------------------------------------------------------------------- |
| `QWEN_DESKTOP_WORKSPACE`       | Override the initial workspace path                                 |
| `QWEN_DEFAULT_WORKSPACE_DIR`   | Relocate the first-launch default workspace directory               |
| `QWEN_DESKTOP_DISABLE_UPDATES` | Set to `1` to disable the startup update check and prompt           |
| `QWEN_DESKTOP_SKIP_BUILD`      | Set to `1` to skip the CLI/Web Shell rebuild during `build:runtime` |
| `QWEN_CODE_ROOT`               | Point to a local qwen-code checkout for the runtime bundle          |

### Rust tests

```bash
cargo test --manifest-path src-tauri/Cargo.toml
```

## Releases

The `Desktop Release` workflow builds signed updater artifacts when `dry_run` is disabled. Published releases require the Tauri updater private key. macOS releases also require Apple signing and notarization credentials.

### Test signing without publishing

In [Desktop Release](https://github.com/QwenLM/qwen-code/actions/workflows/desktop-release.yml), choose **Run workflow** on `main` in the official repository. Set `qwen_code_ref=main` to build the commit captured at dispatch (`github.sha`). Choose a separate prerelease version for each run.

| Input             | Example            |
| ----------------- | ------------------ |
| `version`         | `0.29.10-verify.1` |
| `qwen_code_ref`   | `main`             |
| `verify_only`     | `true`             |
| `dry_run`         | `false`            |
| `draft`           | `true`             |
| `prerelease`      | `true`             |
| `clobber`         | `false`            |
| `electron_bridge` | `false`            |

This mode uses real signing credentials and Apple notarization. Configure both `TAURI_SIGNING_RPM_KEY` and `TAURI_SIGNING_RPM_KEY_PASSPHRASE` in `production-release` first. Verification fails if either is missing. Windows still warns when no signing certificate is configured.

Check the run for valid Tauri updater signatures on each build runner, successful RPM signature checks and installations in clean Fedora and CentOS Stream containers, and a complete manifest covering all nine updater targets. Only empty filename placeholders and SHA-256 digests of verified signatures are retained for one day. The resulting manifest checks the layout and cannot install an update.

Verification runs in its own queue. It uploads no installers, creates no GitHub release or tag, and leaves npm, OSS and the stable update feed untouched. This does not test live uploads or OSS delivery. A normal `dry_run` skips signing. A draft dispatched with `dry_run=false` and without `verify_only` shares the publish queue with clobber and release runs and still uploads installers to GitHub Releases and Actions, so `draft=true` alone is not confidential.

### Verify an RPM

Download the RPM and [RPM-GPG-KEY-Qwen-Code](./RPM-GPG-KEY-Qwen-Code). Check the full fingerprint against the project fingerprint below before importing the key. The separate `.rpm.sig` file is used by the in-app updater.

```console
gpg --show-keys --fingerprint RPM-GPG-KEY-Qwen-Code
E6FF A067 9085 33EC B9D7  6294 2CB6 A929 E393 444D
```

```bash
sudo rpmkeys --import RPM-GPG-KEY-Qwen-Code
rpmkeys --define '_pkgverify_level all' --checksig --verbose ./Qwen-Code-Desktop-*.rpm
```

Look for an **OK** signature from this key. A successful digest check alone does not verify the publisher. Older, unsigned packages cannot be verified with this key.

### Electron bridge

The first stable Tauri release may set `electron_bridge=true` to publish the macOS ZIPs and DMGs, Windows NSIS installer, x64 Linux AppImage, and their Electron `0.0.5` manifests. Leave the input disabled for later releases; the fixed `desktop-latest` release retains the bridge assets while `desktop-latest.json` advances independently.

### Linux AppImage dependencies

The AppImage bundles WebKitGTK and its application libraries, but it deliberately relies on the host for the baseline libraries in the [AppImage excludelist](https://github.com/AppImageCommunity/pkg2appimage/blob/master/excludelist): glibc and the C++ runtime, the OpenGL/DRM drivers, X11/xcb, fontconfig/freetype/harfbuzz, zlib, and their low-level dependencies. Bundling those copies breaks against the host's graphics drivers or ABI. Install the distribution packages for the GTK/WebKit stack when using the AppImage.

The release smoke test extracts the AppImage, reads every ELF file's `DT_NEEDED` entries, and fails on any dependency that is neither inside the image nor on that host baseline list. It also fails when the image carries its own copy of a host baseline library: the bundle directory leads `LD_LIBRARY_PATH`, so a stale copy shadows the host's newer one — an old `libwayland-client.so.0` lacks `wl_fixes_interface`, which breaks loading the host's `libEGL_mesa.so.0` on Fedora 43+ and leaves only a gray window. `libwayland-cursor.so.0`, `libwayland-egl.so.1`, and `libwayland-server.so.0` are also satisfied by the host even though upstream does not exclude them; they are version-locked to the host's client, and GTK and WebKitGTK find them there. A newly missing application library or a newly bundled host library therefore blocks publication instead of surfacing as a runtime failure.

The Linux AppImage release jobs use `scripts/run-appimage-build.sh` to give Tauri a pinned linuxdeploy with Wayland exclusions while it creates the installer. To build locally from `packages/desktop`, run `bash scripts/run-appimage-build.sh npm run tauri -- build --bundles appimage`.

The macOS workflow accepts either the Tauri-era `APPLE_*` certificate and notarization secrets or the existing `MAC_CSC_*` and `APPLE_NOTARY_*` secrets. `TAURI_SIGNING_PRIVATE_KEY` must match the public key in `src-tauri/tauri.conf.json`.
