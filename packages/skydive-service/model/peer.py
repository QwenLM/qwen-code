"""Model media peer. The parent exchanges SDP and holds the credential."""

import asyncio
from base64 import b64encode
from fractions import Fraction
import json
import re
import signal
import struct
import sys
from time import monotonic
from uuid import uuid4

from aiortc import MediaStreamTrack, RTCBundlePolicy, RTCConfiguration, RTCPeerConnection, RTCRtpSender, RTCSessionDescription
from aiortc.mediastreams import MediaStreamError
from aiortc.sdp import SessionDescription
from av import AudioFifo, AudioFrame, AudioResampler, Codec, VideoFrame

SDP_LIMIT = 128 * 1024
EVENT_LIMIT = 64 * 1024
FRAME_LIMIT = 1920 * 1080 * 3 // 2 + 8
ACTION_FIXTURE_INSTRUCTIONS = "qwen-skydive-action-fixture/2"
MODEL = "qwen3.8-omni-flash-realtime"
RESPONSE_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
LINE_INSTRUCTIONS = (
    'Preview Ink only. Output skydive-lines/1 followed by LF on the first line. '
    'Every later line must end in LF. Use only LABEL x y "text", ARROW x y x y, '
    'BOX x y x y, PEN id, POINT id x y pressure time, and END id. '
    'Coordinates are integers from 0 to 10000 from the upper left. Pressure is 0 to 1000; '
    'time is elapsed milliseconds starting at 0. Use at most one of each primitive. '
    'Use a valid JSON string for the label. No code fences, other text, or input commands.'
)


def emit(kind, **fields):
    print(json.dumps({"kind": kind, **fields}), flush=True)


class ResponseEvents:
    def __init__(self):
        self.seen = set()
        self.retired = set()
        self.current = None
        self.current_layout = 0
        self.target = None
        self.pending = None
        self.cancel_by = 0
        self.blocked = False
        self.overlapped = False

    def begin(self, identifier):
        if self.pending or identifier != self.target:
            raise ValueError("stale cancellation target")
        self.pending = identifier
        self.cancel_by = monotonic() + 2
        self.target = self.current = None
        self.current_layout = 0

    def receive(self, event, layout=0):
        kind = event["type"]
        response = event.get("response", {})
        identifier = response.get("id")
        event_response = event.get("response_id")
        status = response.get("status")
        item = event.get("item", {})
        user_input = kind in {"input_audio_buffer.speech_started", "input_audio_buffer.committed"} or (
            kind == "conversation.item.created" and item.get("type") == "message" and item.get("role") == "user"
        )
        if event_response in self.retired or identifier in self.retired:
            if kind == "response.created" and identifier in self.retired:
                if self.pending:
                    raise ValueError("retired response id reused")
                self.blocked = True
                if self.target:
                    self.target = None
                    emit("responseTarget", responseId=None)
            return False
        if self.pending:
            if (monotonic() >= self.cancel_by or user_input
                    or (event_response is not None and event_response != self.pending)):
                raise ValueError("cancellation overlap")
            if kind == "response.created" and identifier != self.pending:
                raise ValueError("replacement response during cancellation")
            if kind == "response.done":
                if identifier != self.pending or status not in {"cancelled", "canceled"}:
                    raise ValueError("missing matching cancellation terminal")
                self.retired.add(self.pending)
                emit("responseCancelled", responseId=self.pending)
                self.pending = None
            return False

        if user_input and self.current:
            self.overlapped = True
        preview = False
        if kind == "response.created":
            if (not isinstance(identifier, str) or not RESPONSE_ID.fullmatch(identifier)
                    or status not in {None, "in_progress"} or len(self.seen) >= 512):
                self.blocked = True
            elif identifier not in self.seen:
                self.seen.add(identifier)
                self.blocked |= self.current is not None
                self.current = identifier
                self.current_layout = layout
                self.overlapped = False
            elif self.current != identifier:
                self.blocked = True
        if kind == "response.done":
            if self.current and (
                    identifier != self.current
                    or status not in {"completed", "failed", "incomplete", "cancelled", "canceled"}):
                self.blocked = True
            if self.current and identifier == self.current:
                preview = (layout > 0 and self.current_layout == layout and status == "completed"
                           and not self.overlapped)
                self.current = None
                self.current_layout = 0
        target = None if self.blocked or self.overlapped else self.current
        if target != self.target:
            self.target = target
            emit("responseTarget", responseId=target)
        if preview:
            output = response.get("output", [])
            if all(item.get("type") == "message" for item in output):
                parts = [value for item in output for part in item.get("content", [])
                         if isinstance(value := part.get("text" if part.get("type") == "text"
                                                          else "transcript" if part.get("type") == "audio"
                                                          else ""), str)]
                text = " ".join(parts).strip()[:500]
                if text:
                    emit("text", text=text, layout=layout)
        return not (kind == "response.done" and identifier is None and self.retired)


class LineEvents:
    def __init__(self):
        self.layout = 0
        self.active = None
        self.seen = set()

    def invalidate_layout(self):
        self.layout = 0
        self.active = None

    def admit_layout(self, layout):
        self.layout = layout

    def receive(self, event):
        kind = event["type"]
        response = event.get("response", {})
        item = event.get("item", {})
        if kind in {"input_audio_buffer.speech_started", "input_audio_buffer.speech_stopped",
                    "input_audio_buffer.committed"} or (kind == "conversation.item.created"
                        and item.get("type") == "message" and item.get("role") == "user"):
            self.active = None
            if self.layout:
                emit("lineInk", layout=self.layout, event={"type": "input_audio_buffer.speech_started"})
            return
        if kind == "response.created":
            identifier = response.get("id")
            if not isinstance(identifier, str) or not RESPONSE_ID.fullmatch(identifier) or len(self.seen) >= 512:
                raise ValueError("invalid line preview response")
            if identifier in self.seen:
                return
            self.seen.add(identifier)
            previous, self.active = self.active, None
            if not self.layout:
                return
            if previous:
                emit("lineInk", layout=self.layout, event={"type": "input_audio_buffer.speech_started"})
                return
            self.active = identifier
            payload = {"type": kind, "response": {"id": identifier}}
        elif kind in {"response.text.delta", "response.text.done"} and self.active == event.get("response_id"):
            if not self.active:
                return
            payload = {key: event[key] for key in ("type", "response_id", "item_id", "output_index", "content_index",
                       "text" if kind == "response.text.done" else "delta")}
            if kind == "response.text.delta":
                payload["event_id"] = event["event_id"]
        elif kind == "response.done" and self.active and response.get("id") == self.active:
            self.active = None
            output = response.get("output", [])
            projected = [
                {"id": part.get("id"), "type": part.get("type"), "role": part.get("role"),
                 "content": [{"type": content.get("type"), "text": content.get("text")}
                             for content in part.get("content", [])]}
                for part in output
            ]
            payload = {"type": kind, "response": {"id": response["id"], "status": response.get("status"),
                                                  "output": projected}}
        else:
            return
        emit("lineInk", layout=self.layout, event=payload)


class ScreenTrack(MediaStreamTrack):
    kind = "video"

    def __init__(self, request_keyframe, lines=None):
        super().__init__()
        self.request_keyframe = request_keyframe
        self.lines = lines
        self.queued_layout = 0
        self.admitted_layout = 0
        self.latest = asyncio.Queue(maxsize=1)
        self.origin = monotonic()
        self.last_pts = -1

    def accept(self, data, layout):
        width, height = struct.unpack_from("!HH", data)
        if (
            width < 2 or height < 2 or width > 1920 or height > 1080
            or width % 2 or height % 2 or len(data) != 4 + width * height * 3 // 2
        ):
            raise ValueError("invalid canvas")
        if not layout or layout < self.queued_layout:
            raise ValueError("invalid screen layout")
        if layout != self.queued_layout:
            self.queued_layout = layout
            if self.lines is not None:
                self.lines.invalidate_layout()
        if not self.latest.empty():
            self.latest.get_nowait()
        self.latest.put_nowait((monotonic(), width, height, data, layout))

    async def recv(self):
        while self.readyState == "live":
            captured, width, height, data, layout = await self.latest.get()
            if self.readyState == "live" and monotonic() - captured <= 0.35:
                break
        else:
            raise MediaStreamError
        image = VideoFrame(width, height, "yuv420p")
        offset = 4
        for plane in image.planes:
            rows, stride, size = plane.height, plane.line_size, plane.width
            length = rows * size
            pixels = memoryview(data)[offset:offset + length]
            if stride == size:
                plane.update(pixels)
            else:
                padded = bytearray(plane.buffer_size)
                for row in range(rows):
                    padded[row * stride:row * stride + size] = pixels[row * size:(row + 1) * size]
                plane.update(padded)
            offset += length
        pts = max(self.last_pts + 1, int((captured - self.origin) * 90_000))
        self.last_pts = pts
        scale = min(1, 1280 / width, 720 / height)
        if scale < 1:
            image = image.reformat(
                width=max(2, int(width * scale) & ~1),
                height=max(2, int(height * scale) & ~1),
            )
        image.pts, image.time_base = pts, Fraction(1, 90_000)
        if layout != self.admitted_layout:
            self.request_keyframe()
            self.admitted_layout = layout
            if self.lines is not None:
                self.lines.admit_layout(layout)
        return image


class MicrophoneTrack(MediaStreamTrack):
    kind = "audio"

    def __init__(self):
        super().__init__()
        self.latest = asyncio.Queue(maxsize=1)
        self.origin = monotonic()
        self.last_pts = -960
        self.generation = 0
        self.enabled = False

    def configure(self, data):
        if len(data) != 5:
            raise ValueError("invalid audio gate")
        generation, enabled = struct.unpack("!IB", data)
        if generation <= self.generation or enabled not in {0, 1}:
            raise ValueError("unexpected audio gate generation")
        self.generation, self.enabled = generation, bool(enabled)
        if not self.latest.empty():
            self.latest.get_nowait()

    def accept(self, data):
        if len(data) != 4 + 960 * 2:
            raise ValueError("invalid audio frame")
        generation, = struct.unpack_from("!I", data)
        if not self.enabled or generation != self.generation:
            return
        if not self.latest.empty():
            self.latest.get_nowait()
        self.latest.put_nowait((monotonic(), generation, data[4:]))

    async def recv(self):
        while self.readyState == "live":
            captured, generation, data = await self.latest.get()
            if (self.readyState == "live" and self.enabled and generation == self.generation
                    and monotonic() - captured <= 0.08):
                break
        else:
            raise MediaStreamError
        audio = AudioFrame(format="s16", layout="mono", samples=960)
        plane = audio.planes[0]
        plane.update(data.ljust(plane.buffer_size, b"\0"))
        pts = max(self.last_pts + 960, int((captured - self.origin) * 48_000))
        self.last_pts = pts
        audio.sample_rate, audio.pts, audio.time_base = 48_000, pts, Fraction(1, 48_000)
        return audio


def matches(session, playback):
    return (
        isinstance(session, dict)
        and isinstance(session.get("modalities"), list)
        and sorted(session["modalities"]) == (["audio", "text"] if playback else ["text"])
        and isinstance(session.get("turn_detection"), dict)
        and session["turn_detection"].get("type") == "server_vad"
        and session.get("model", MODEL) == MODEL
        and session.get("enable_search", False) is False
        and session.get("tools", []) == []
    )


def verified_answer(value, microphone, playback):
    description = SessionDescription.parse(value)
    streams = [media for media in description.media if media.kind == "video"]
    if len(streams) != 1 or not streams[0].port or streams[0].direction != "recvonly":
        raise ValueError("unexpected video direction")
    codecs = streams[0].rtp.codecs
    if not codecs:
        raise ValueError("missing video codec")
    for codec in codecs:
        profile = str(codec.parameters.get("profile-level-id", "")).lower()
        if (codec.mimeType.lower() != "video/h264" or codec.clockRate != 90_000
                or str(codec.parameters.get("packetization-mode")) != "1"
                or len(profile) != 6 or profile[:4] not in {"4200", "42e0"}
                or int(profile[4:], 16) < 31):
            raise ValueError("incompatible H.264 Answer")
    audio = [media for media in description.media if media.kind == "audio"]
    direction = "sendrecv" if microphone and playback else "recvonly" if microphone else "sendonly" if playback else "inactive"
    if len(audio) != 1 or audio[0].direction != direction:
        raise ValueError("unexpected audio direction")
    if (microphone or playback) and (not audio[0].port or not audio[0].rtp.codecs or any(
            codec.mimeType.lower() != "audio/opus" or codec.clockRate != 48_000 or codec.channels != 2
            for codec in audio[0].rtp.codecs)):
        raise ValueError("incompatible Opus Answer")
    return RTCSessionDescription(sdp=value, type="answer")


async def run(reader, microphone, line_ink, playback, action_fixture):
    Codec("libx264", "w")
    peer = RTCPeerConnection(RTCConfiguration(iceServers=[], bundlePolicy=RTCBundlePolicy.MAX_BUNDLE))
    done = asyncio.Event()
    ready = asyncio.Event()
    lines = LineEvents() if line_ink else None
    mic = MicrophoneTrack() if microphone else None
    video = peer.addTransceiver("video", direction="sendonly")
    # The pinned sender consumes the same keyframe request used for RTCP feedback after recv().
    screen = ScreenTrack(video.sender._send_keyframe, lines)
    audio_direction = "sendrecv" if microphone and playback else "sendonly" if microphone else "recvonly" if playback else "inactive"
    audio = peer.addTransceiver("audio", direction=audio_direction)
    if microphone or playback:
        opus = [codec for codec in RTCRtpSender.getCapabilities("audio").codecs
                if codec.mimeType.lower() == "audio/opus"]
        if not opus:
            raise ValueError("no Opus codec")
        audio.setCodecPreferences(opus)
    h264 = [codec for codec in RTCRtpSender.getCapabilities("video").codecs
            if codec.mimeType.lower() == "video/h264" and codec.parameters.get("packetization-mode") == "1"]
    if not h264:
        raise ValueError("no H.264 codecs")
    video.setCodecPreferences(h264)

    def stop():
        done.set()
        video.sender.replaceTrack(None)
        screen.stop()
        if mic:
            audio.sender.replaceTrack(None)
            mic.stop()

    asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, stop)

    channel = None
    session_id = None
    configured = False
    responses = ResponseEvents()
    cancel_timer = None
    playback_task = None
    playback_enabled = playback
    video_accepted = False
    fixture_negotiated = False

    async def consume_output(track):
        convert = AudioResampler(format="s16", layout="mono", rate=48_000)
        fifo = AudioFifo()
        try:
            while not done.is_set():
                frame = await track.recv()
                if done.is_set():
                    break
                if not playback_enabled or not ready.is_set() or not video_accepted:
                    continue
                for block in convert.resample(frame):
                    block.pts = None
                    fifo.write(block)
                while fifo.samples >= 960:
                    packet = bytes(fifo.read(960).planes[0])[:1920]
                    emit("playback", pcm=b64encode(packet).decode("ascii"))
        except MediaStreamError:
            if playback_enabled and not done.is_set():
                stop()

    @peer.on("track")
    def receive_track(track):
        nonlocal playback_task
        if not playback or track.kind != "audio" or playback_task is not None:
            stop()
            return
        playback_task = asyncio.create_task(consume_output(track))
        playback_task.add_done_callback(lambda task: stop() if not task.cancelled() and task.exception() else None)

    def configure():
        nonlocal configured
        if (configured or done.is_set() or not session_id or channel.readyState != "open"
                or peer.connectionState != "connected"):
            return
        configured = True
        channel.send(json.dumps({
            "type": "session.update",
            "session": {
                "modalities": ["text", "audio"] if playback else ["text"],
                "turn_detection": {"type": "server_vad"},
                "enable_search": False,
                **({"instructions": LINE_INSTRUCTIONS} if line_ink else {}),
                **({"instructions": ACTION_FIXTURE_INSTRUCTIONS} if action_fixture else {}),
            },
        }))

    @peer.on("connectionstatechange")
    def handle_connection():
        if peer.connectionState in {"failed", "closed", "disconnected"}:
            done.set()
        else:
            configure()

    def receive(source, text):
        nonlocal session_id, channel, cancel_timer, fixture_negotiated
        if done.is_set() or (channel is not None and channel is not source):
            return
        try:
            if not isinstance(text, str) or len(text.encode()) > EVENT_LIMIT:
                raise ValueError("invalid event")
            event = json.loads(text)
            kind = event["type"]
            if kind == "session.created":
                identifier = event["session"]["id"]
                if not isinstance(identifier, str) or not 1 <= len(identifier.encode()) <= 128:
                    raise ValueError("invalid session id")
                if session_id and identifier != session_id:
                    raise ValueError("session changed")
                if not source.ordered or source.maxPacketLifeTime is not None or source.maxRetransmits is not None:
                    raise ValueError("unexpected channel reliability")
                channel, session_id = source, identifier
                configure()
            elif kind == "error":
                done.set()
            elif source is channel and kind == "session.updated":
                confirmed = event["session"]
                if (not configured or not matches(confirmed, playback) or confirmed.get("id") != session_id
                        or (line_ink and confirmed.get("instructions") != LINE_INSTRUCTIONS)
                        or (action_fixture and confirmed.get("instructions") != ACTION_FIXTURE_INSTRUCTIONS)
                        or audio.currentDirection != audio_direction or video.currentDirection != "sendonly"):
                    raise ValueError("incorrect session settings")
                if not ready.is_set():
                    video.sender.replaceTrack(screen)
                    if mic:
                        audio.sender.replaceTrack(mic)
                    ready.set()
                    emit("ready")
            elif source is channel and ready.is_set() and action_fixture and kind == "fixture.action.ready":
                if event != {"type": "fixture.action.ready", "version": 2} or fixture_negotiated or not video_accepted:
                    raise ValueError("invalid fixture action handshake")
                fixture_negotiated = True
                emit("actionReady")
            elif source is channel and ready.is_set() and fixture_negotiated and kind in {
                    "action.receipts.ack", "action.resume.ack"}:
                if kind == "action.resume.ack":
                    marker = event.pop("marker")
                    emit("actionAck", event=event, marker=marker)
                else:
                    emit("actionAck", event=event)
            elif source is channel and ready.is_set() and fixture_negotiated and kind == "fixture.frame.decoded":
                if set(event) != {"type", "marker"} or not re.fullmatch(r"[a-f0-9]{24}", event["marker"]):
                    raise ValueError("invalid decoded frame marker")
                emit("actionFrame", marker=event["marker"])
            elif source is channel and ready.is_set():
                layout = screen.admitted_layout if not lines and screen.admitted_layout == screen.queued_layout else 0
                if responses.receive(event, layout) and lines:
                    lines.receive(event)
            if cancel_timer and not responses.pending:
                cancel_timer.cancel()
                cancel_timer = None
        except (AttributeError, KeyError, TypeError, ValueError):
            done.set()

    @peer.on("datachannel")
    def watch(source):
        if source.label not in {"oai-events", "txt"}:
            source.close()
            return

        @source.on("message")
        def handle_message(text):
            receive(source, text)

        @source.on("open")
        def handle_open():
            configure()

        @source.on("close")
        def handle_close():
            if source is channel:
                done.set()

    watch(peer.createDataChannel("oai-events"))

    async def read_packet(limit):
        kind, length = struct.unpack("!BI", await reader.readexactly(5))
        if not 0 < length <= limit:
            raise ValueError("invalid packet size")
        return kind, await reader.readexactly(length)

    async def pump():
        nonlocal cancel_timer, playback_enabled, video_accepted
        kind, packet = await read_packet(SDP_LIMIT)
        if kind != 0:
            raise ValueError("missing SDP")
        await peer.setRemoteDescription(verified_answer(packet.decode(), microphone, playback))
        while not done.is_set():
            kind, data = await read_packet(FRAME_LIMIT)
            if not ready.is_set() or done.is_set():
                raise ValueError("media before ready")
            if kind == 5 and len(data) >= 8:
                layout, = struct.unpack_from("!I", data)
                screen.accept(data[4:], layout)
                video_accepted = True
            elif kind == 2 and mic:
                mic.accept(data)
            elif kind == 3 and mic:
                mic.configure(data)
            elif kind == 6 and playback and data == b"\x00":
                playback_enabled = False
            elif kind == 7 and action_fixture and fixture_negotiated and video_accepted and len(data) <= 12 * 1024:
                text = data.decode("utf-8")
                if json.loads(text)["type"] not in {"input.nack", "action.receipts", "input.resume"}:
                    raise ValueError("invalid fixture action event")
                channel.send(text)
            elif kind == 4 and len(data) <= 128:
                identifier = data.decode("ascii")
                if (not RESPONSE_ID.fullmatch(identifier) or channel.readyState != "open"
                        or (mic and mic.enabled)):
                    raise ValueError("invalid response cancellation")
                responses.begin(identifier)
                if lines:
                    lines.active = None
                cancel_timer = asyncio.get_running_loop().call_later(2, stop)
                channel.send(json.dumps({"type": "response.cancel", "event_id": f"event_{uuid4().hex}"}))
            else:
                raise ValueError("invalid media packet")

    tasks = []
    try:
        await asyncio.wait_for(peer.setLocalDescription(await peer.createOffer()), timeout=5)
        emit("offer", sdp=peer.localDescription.sdp)
        tasks = [asyncio.create_task(pump()), asyncio.create_task(done.wait())]
        completed, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in completed:
            task.result()
    finally:
        if cancel_timer:
            cancel_timer.cancel()
        stop()
        if playback_task:
            tasks.append(playback_task)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        screen.stop()
        await peer.close()


async def main():
    args = sys.argv[1:]
    if (len(args) != len(set(args)) or set(args) - {"--microphone", "--line-ink", "--playback", "--action-fixture"}
            or "--action-fixture" in args and len(args) != 1
            or "--line-ink" in args and "--playback" in args):
        raise ValueError("invalid media arguments")
    reader = asyncio.StreamReader(limit=64 * 1024)
    await asyncio.get_running_loop().connect_read_pipe(
        lambda: asyncio.StreamReaderProtocol(reader), sys.stdin.buffer
    )
    await run(reader, "--microphone" in args, "--line-ink" in args, "--playback" in args, "--action-fixture" in args)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except (asyncio.IncompleteReadError, BrokenPipeError):
        pass
    except Exception:
        sys.exit(1)
