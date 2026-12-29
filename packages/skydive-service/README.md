# Skydive server room preview

This standalone Node.js package runs a session gateway and a room worker against self-hosted LiveKit. With a configured model destination, the worker opens a second peer through a supervised Python transport process. The macOS and Windows x64 desktop development previews can use the device publisher in this package.

## Run the services

Use Node.js 22 or later and run from this directory.

```sh
npm ci --workspaces=false
npm run build --workspaces=false
```

Use a dedicated LiveKit deployment with `room.auto_create: false` and one gateway instance. The gateway creates one room at a time and deletes it when sharing stops, the lease expires, or the worker heartbeat is lost. On startup it reclaims old rooms with its Skydive name prefix and ownership marker. Bind the loopback gateway to a TLS reverse proxy in a remote deployment. Non-loopback LiveKit URLs use `wss:`, and non-loopback worker-to-gateway URLs use `https:`.

| Process | Environment variables                                                                                                                                                              |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gateway | `SKYDIVE_LIVEKIT_URL`, `SKYDIVE_LIVEKIT_API_KEY`, `SKYDIVE_LIVEKIT_API_SECRET`, `SKYDIVE_DEVICE_TOKEN`, `SKYDIVE_WORKER_TOKEN`, optional `SKYDIVE_GATEWAY_PORT` (defaults to 8799) |
| Worker  | `SKYDIVE_LIVEKIT_URL`, `SKYDIVE_GATEWAY_URL`, `SKYDIVE_WORKER_TOKEN`                                                                                                               |

Use separate random values for device and worker tokens. Provision the device token only to the enrolled device. Both processes use the same registered LiveKit URL. Start `npm run gateway --workspaces=false` and `npm run worker --workspaces=false` with separate service identities and environment settings. Supply the LiveKit API secret exclusively to the gateway. Apply process memory limits and restart supervision to the Worker.

The device authenticates with its bearer token, creates a lease with `POST /v1/leases`, and joins the returned room with publication disabled. The worker claims its own ticket. The device calls the worker's `skydive.p3.ready` room RPC with a fresh 32-character lowercase hexadecimal challenge. After checking the echo, the device starts publication with `POST /v1/leases/{id}/start/{challenge}`. The grant permits the screen track. While sharing, the device renews with `POST /v1/leases/{id}/renew` before the 30-second lease expires and ends sharing with `DELETE /v1/leases/{id}`. Use a new lease after disconnect.

## Verify with synthetic media

With a disposable LiveKit deployment configured with `room.auto_create: false`, provide its test URL, API key and secret in `SKYDIVE_TEST_LIVEKIT_URL`, `SKYDIVE_TEST_LIVEKIT_API_KEY` and `SKYDIVE_TEST_LIVEKIT_API_SECRET`, then run `npm test --workspaces=false`. The fixture runs the gateway and worker components with two separate Room connections. It checks standby grants, H.264 decoding, camera rejection, room deletion, old ticket rejection, standby expiry and worker heartbeat loss during active device renewals. The fixture uses no desktop capture, microphone, or provider endpoint.

## Enable the independent Bailian connection

Set `SKYDIVE_MODEL_API_HOST` to the same enrolled workspace origin in both services, for example `https://your-workspace.cn-beijing.maas.aliyuncs.com`. Provision `SKYDIVE_MODEL_API_KEY` only in the room worker. Set `SKYDIVE_MODEL_PYTHON` to the absolute path of a Python 3.12+ interpreter in a virtual environment where the model dependencies are installed:

```sh
python3 -m venv .venv
.venv/bin/python -m pip install --only-binary=:all: -r model/requirements.txt
```

The gateway returns the exact `modelDestination` in both tickets. The device sends that destination as `X-Skydive-Model-Destination` when starting the authorization. After a valid LiveKit frame, the worker alone exchanges SDP with that host. The private child uses H.264 packetization mode 1 at up to 720p and eight frames per second. The default audio section is inactive. The room receives text previews and a first-hop observation receipt. The model's observation-to-action path remains gated.

Add `SKYDIVE_TEST_MODEL_PYTHON` to the test environment to participate in loopback model tests. With the LiveKit test environment as well, both peers are established and the mock model must decode two distinct H.264 patterns. Keep the mock bound to loopback. Real endpoint support and round triggers require separate acceptance.

## Verify the optional microphone transport

Set `SKYDIVE_ALLOW_MICROPHONE=1` in both server processes. A room still requires the device's `X-Skydive-Microphone: 1` on the authorized start request. The publisher uses `SKYDIVE_DEVICE_MICROPHONE=1` only when its trusted parent approves voice for this lease. A synthetic publisher can exercise this path without capture permissions or a live model key. Desktop room mode uses video and text when the user declines microphone access.

The same 17-byte private header carries microphone requests. Set dimensions to zero and the generation field to a positive recording epoch. Format `0x21` starts a new track and `0x22` revokes it, both with a zero timestamp and no body. Format `0x23` carries a positive monotonic timestamp and exactly 1,920 bytes of 48 kHz mono signed 16-bit little-endian PCM. Wait for `microphoneReady` before Start and `microphoneActive` for the current epoch before PCM. Use the normal `consumed` response to serialize writes. Start each new microphone with a higher epoch and wait for the publisher's `microphoneStopped` before reopening. The worker only forwards the actively authorized SID, and audio remains transient in memory.

The publisher emits `responseTarget` with the eligible response ID or null. To cancel, stop the microphone first if active and wait for its stop acknowledgement. Format `0x31` uses the width field for the response ID byte length, a zero height and timestamp, and a generation of 1. Its body is the response ID. The `consumed` event acknowledges the pipe message. Wait for `responseCancelled` with the same ID to verify the model terminal event. [Room cancellation behavior](../../docs/design/skydive/skydive-interaction-rfc.md#28-cancel-the-current-live-response)

## Enable model voice playback

Set `SKYDIVE_ALLOW_PLAYBACK=1` on both servers alongside the enrolled model. After the user grants playback for the lease, the trusted native parent sets `SKYDIVE_DEVICE_PLAYBACK=1` and the publisher requests `X-Skydive-Playback: 1`. The worker only publishes the Opus return track after the model agrees to audio output and the room worker has matched the first video observation. The enrolled device verifies and subscribes to that single worker track.

After `playbackReady`, the publisher emits sequenced `playback` packets with a `sentAt` Unix timestamp in milliseconds and 1,920 bytes of 48 kHz mono signed 16-bit little-endian PCM encoded as Base64. The native parent drops expired packets and can mute with format `0x32`, zero dimensions, generation 1 and zero timestamp. Mute, response cancellation and room shutdown revoke playback for the lease. The device emits `playbackEnded` when it retires the subscription. [Room playback behavior](../../docs/design/skydive/skydive-interaction-rfc.md#36-play-model-voice-through-a-server-room)

### Verify installed macOS room audio with synthetic media

Set the LiveKit test variables and `SKYDIVE_TEST_MODEL_PYTHON` as above. Use a loopback LiveKit instance and a [macOS acceptance package](../desktop/README.md#package-desktop-with-skydive) from the same checkout. From the repository root, build the service and run these commands in Bash or Zsh.

```sh
skydive_app='/absolute/path/Qwen Code Desktop Skydive.app'
skydive_runtime="$skydive_app/Contents/Resources/runtime"
skydive_frameworks="$skydive_app/Contents/Helpers/Skydive.app/Contents/Frameworks"
skydive_smoke=$(mktemp -d)
xcrun swiftc -D SKYDIVE_TEST -target "$(uname -m)-apple-macosx14.0" -F "$skydive_frameworks" \
  -framework LiveKitWebRTC -Xlinker -rpath -Xlinker "$skydive_frameworks" \
  -o "$skydive_smoke/room-smoke" \
  packages/desktop/skydive/macos/{RoomPeerSmoke,RoomSpeaker,RoomLivePeer,RoomMicrophone,LiveLineInk,LiveFrameSource,LiveReadiness,PictureGeometry,PictureCapture,PicturePlanner,WorkerPipe,InkGeometry,Geometry,DisplayCapture,DisplayCanvas,DisplayFrameSet}.swift
SKYDIVE_TEST_NATIVE_ROOM_PLAYBACK_CLIENT="$skydive_smoke/room-smoke" \
  SKYDIVE_TEST_ROOM_PUBLISHER="$skydive_runtime/skydive-room/dist/device-main.js" \
  "$skydive_runtime/qwen-code/node/bin/node" --test packages/skydive-service/dist/second-hop-playback.test.js
SKYDIVE_TEST_NATIVE_ROOM_MICROPHONE_CLIENT="$skydive_smoke/room-smoke" \
  SKYDIVE_TEST_NATIVE_ROOM_DUPLEX_CLIENT="$skydive_smoke/room-smoke" \
  SKYDIVE_TEST_ROOM_PUBLISHER="$skydive_runtime/skydive-room/dist/device-main.js" \
  "$skydive_runtime/qwen-code/node/bin/node" --test packages/skydive-service/dist/second-hop-voice.test.js
```

The playback fixture uses the same bundled publisher for both leases and plays a short, low-amplitude test signal on the existing macOS output. It verifies native rendering and revocation on mute or cancel while video continues. The microphone fixture submits synthetic PCM through the Swift writer to verify audio delivery in two epochs, a new track after Mic Off, rejection of a stale tone, and continuing video after microphone revocation. The duplex fixture checks that Mic Off preserves playback and that muting playback preserves microphone audio on the same model connection. The fixtures keep the worker's model SDP request on loopback and run with synthetic input.

## Enable room line Ink preview

Set `SKYDIVE_ALLOW_LINE_INK=1` in both the gateway and worker alongside the enrolled model configuration. Desktop requests this mode when both `QWEN_DESKTOP_SKYDIVE_REALTIME_INK=1` and `QWEN_DESKTOP_SKYDIVE_REALTIME_INK_LINES=1` are enabled and the user confirms sharing. The trusted native parent sets `SKYDIVE_DEVICE_LINE_INK=1` for this publisher, which sends `X-Skydive-Line-Ink: 1` when starting the lease.

The worker sends permitted model text events on `skydive.p3.model-line` after the model echoes the line-mode configuration. Each preview envelope is capped at 10 KiB including event metadata and JSON escaping for the 8 KiB command budget. Layout acknowledgements and preview events use one directed reliable queue. The publisher emits `lineInk` with the current layout and event only after a matching frame receipt. The native review canvas accepts arrows, boxes, labels and pressure points. The layout receipt establishes first-hop correlation. Model frame consumption, desktop input and window-bound drawing have separate acceptance gates. [Streaming actions RFC](../../docs/design/skydive/skydive-streaming-actions-rfc.md)

## Run the desktop device publisher

Provide the following enrollment settings in the Desktop process environment. The [Skydive acceptance package](../desktop/README.md#package-desktop-with-skydive) uses its bundled Node runtime and device publisher. For a debug Desktop, build the publisher with the commands in [Run the services](#run-the-services) with optional dependencies enabled. Then launch the debug app with the native development preview, `QWEN_DESKTOP_SKYDIVE_REALTIME=1`, and `QWEN_DESKTOP_SKYDIVE_ROOM_ENTRY` set to the absolute path of `dist/device-main.js`.

| Variable                 | Value                                                 |
| ------------------------ | ----------------------------------------------------- |
| `SKYDIVE_GATEWAY_URL`    | Enrolled gateway origin                               |
| `SKYDIVE_LIVEKIT_URL`    | Enrolled LiveKit origin used by the gateway           |
| `SKYDIVE_MODEL_API_HOST` | Enrolled Bailian workspace HTTPS origin               |
| `SKYDIVE_DEVICE_TOKEN`   | Device enrollment credential provisioned by the admin |

From **Open Skydive**, choose **Live via room**, then confirm the source plus the gateway, SFU, and model destinations in the native app. The private publisher starts after approval and uses the device's LiveKit RTC Node binding. Use the preview, publisher and worker built from the same checkout so their observation protocol matches. The worker acknowledges a frame after checking its marker against the room metadata. It removes the marker before forwarding video to the model. Revoke the deployed device token if the device is unenrolled. Keep the model API key and LiveKit API secret with their respective server processes. [macOS preview](../desktop/README.md#skydive-development-preview-on-macos) · [Windows preview](../desktop/README.md#skydive-development-preview-on-windows) · [Observation protocol](../../docs/design/skydive/skydive-interaction-rfc.md#34-per-frame-acknowledgement-in-a-server-room)

The publisher emits `observed` with the frame dimensions and layout generation after validating the worker's first receipt for each layout. The native bar uses the current layout receipt to complete a room display switch. To run the synthetic device-pipe test against an installed build, use the installed Node executable to run `node --test dist/device.test.js` from this directory and set `SKYDIVE_TEST_ROOM_PUBLISHER` to the installed `runtime/skydive-room/dist/device-main.js` absolute path. Set the test LiveKit variables above.

The test verifies exit status separately from lease revocation. The publisher exits zero on a requested stop or EOF at a complete message boundary. An abnormal disconnect or a truncated message exits nonzero. Both paths request lease revocation and close the local connection.

On Windows x64, test the packaged native pipe with local LiveKit and synthetic pixels. Set the same three `SKYDIVE_TEST_LIVEKIT_*` values used by the service tests. From this directory, point the fixture to the Windows preview built from your checkout:

```powershell
$env:SKYDIVE_TEST_NATIVE_ROOM_CLIENT = (Resolve-Path ../desktop/skydive/windows/target/debug/qwen-skydive-preview.exe).Path
npm test --workspaces=false
```

This launches the preview's `--test-room-client` mode against loopback only. The test checks a pixel pattern decoded by the worker, two observed layouts and room revocation after the preview exits.
