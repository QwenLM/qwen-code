"""Loopback-only mock provider for the second-hop integration test."""

import asyncio
import json
from math import cos, pi, sin
import re
import struct
import sys

from aiortc import RTCBundlePolicy, RTCConfiguration, RTCPeerConnection, RTCSessionDescription
from aiortc.mediastreams import AudioStreamTrack
from av import AudioResampler

MODE = sys.argv[1]
peers = set()
halt = asyncio.Event()


class ToneTrack(AudioStreamTrack):
    frequency = 600

    async def recv(self):
        frame = await super().recv()
        samples = [int(10_000 * sin(2 * pi * self.frequency * (frame.pts + i) / frame.sample_rate))
                   for i in range(frame.samples)]
        frame.planes[0].update(struct.pack(f"<{len(samples)}h", *samples))
        return frame


def report(kind, **fields):
    print(json.dumps({"kind": kind, **fields}), flush=True)


def fixture_frame_marker(frame, luminance, stride):
    if frame.width != 192 or frame.height != 80:
        raise ValueError("unexpected action carrier dimensions")
    marker = bytearray(12)
    for bit in range(len(marker) * 8):
        x = (bit % 24) * 8 + 2
        y = 48 + (bit // 24) * 8 + 2
        total = sum(sum(luminance[row * stride + x:row * stride + x + 4]) for row in range(y, y + 4))
        if 80 * 16 < total < 175 * 16:
            return None
        if total >= 175 * 16:
            marker[bit // 8] |= 128 >> (bit % 8)
    return marker.hex()


async def answer(offer):
    assert offer.startswith("v=0")
    assert "m=audio " in offer and "m=application " in offer
    assert "H264/90000" in offer and "VP8/90000" not in offer
    audio = offer.split("m=audio ", 1)[1].split("m=", 1)[0]
    duplex = MODE == "duplex"
    voice = duplex or MODE in {"voice", "voice-refused", "voice-cancel"}
    cancel_mode = MODE in {"voice-cancel", "playback-cancel"} or MODE.startswith("cancel-")
    line_mode = MODE == "line-ink"
    action_mode = MODE == "action-feedback"
    text_layout_mode = MODE in {"ok", "voice"}
    playback = duplex or MODE in {"playback", "playback-cancel", "playback-refused"}
    direction = "sendrecv" if duplex else "recvonly" if playback else "sendonly" if voice else "inactive"
    assert f"a={direction}" in audio
    if voice or playback:
        assert "opus/48000/2" in audio
    report("offer")

    peer = RTCPeerConnection(RTCConfiguration(iceServers=[], bundlePolicy=RTCBundlePolicy.MAX_BUNDLE))
    peers.add(peer)
    configured = False
    selected = None
    samples = set()
    readers = []
    cancelled = False
    post_cancel_video = False
    outbound_tone = ToneTrack() if playback and MODE != "playback-refused" else None
    duplex_layout = 0
    line_phase = 0
    action_picture = 0
    action_nack = None
    action_receipt = None
    decoded_action_frames = {}
    withheld_action_frame = False
    first_lines = "skydive-lines/1\nPEN s1\nPOINT s1 1000 1000 500 0\nPOINT s1 2000 2000 500 16\n"
    stroke = "s" * 32
    item_id = "i" * 128
    points = [f"POINT {stroke} {i*100:021d} {i*90:021d} {500:021d} {i*16:020d}\n" for i in range(64)]
    line_parts = ["skydive-lines/1\nPEN " + stroke + "\n" + "".join(points[:16]),
                  "".join(points[16:32]), "".join(points[32:48]), "".join(points[48:]) + "END " + stroke + "\n"]

    def send_response(identifier, status, text=None):
        response = {"id": identifier, "status": status, "output": []}
        if text:
            response["output"] = [{"type": "message", "content": [{"type": "text", "text": text}]}]
        selected.send(json.dumps({"type": "response.done", "response": response}))

    def line_text(kind, identifier, text, event_id):
        key = "delta" if kind == "response.text.delta" else "text"
        selected.send(json.dumps({"type": kind, "response_id": identifier, "item_id": item_id,
                                  "event_id": event_id, "output_index": 0, "content_index": 0, key: text}))

    def send_created(identifier):
        selected.send(json.dumps({"type": "response.created", "response": {"id": identifier}}))

    async def consume_audio(track):
        convert = AudioResampler(format="s16", layout="mono", rate=48_000)
        reported = set()
        tones = [("low", 400), ("high", 1000), ("muted", 2200)]
        if duplex:
            tones.append(("after-mute", 1500))
        try:
            while True:
                frame = await track.recv()
                if not configured:
                    report("early-audio")
                    return
                for block in convert.resample(frame):
                    size = block.samples
                    samples = struct.unpack_from(f"<{size}h", bytes(block.planes[0]))
                    if max(map(abs, samples)) < 2000:
                        continue
                    energy = sum(sample * sample for sample in samples)
                    for name, frequency in tones:
                        if name in reported:
                            continue
                        step = 2 * pi * frequency / 48_000
                        real = sum(sample * cos(index * step) for index, sample in enumerate(samples))
                        imaginary = sum(sample * sin(index * step) for index, sample in enumerate(samples))
                        if 2 * (real * real + imaginary * imaginary) >= 0.6 * size * energy:
                            reported.add(name)
                            report("audio-tone", tone=name)
        except Exception:
            pass

    async def consume(track):
        nonlocal post_cancel_video, line_phase, action_picture, withheld_action_frame, duplex_layout
        reported = False
        try:
            while True:
                frame = await track.recv()
                if not configured:
                    report("early")
                    return
                plane = frame.planes[0]
                y = bytes(plane)
                line = plane.line_size * (frame.height // 2)
                left = y[line + frame.width // 4]
                right = y[line + frame.width * 3 // 4]
                if duplex:
                    if duplex_layout == 0 and right > left + 80:
                        duplex_layout = 1
                    elif duplex_layout == 1 and left > right + 80:
                        duplex_layout = 2
                        outbound_tone.frequency = 900
                        report("duplex-picture-after-mic-off")
                    elif duplex_layout == 2 and left > 220 and right > 220:
                        duplex_layout = 3
                        report("duplex-decoded-after-mute")
                        send_created("fixture_duplex_final")
                        send_response("fixture_duplex_final", "completed", "Fixture decoded after both audio controls.")
                    continue
                if action_mode:
                    marker = fixture_frame_marker(frame, y, plane.line_size)
                    if not marker:
                        continue
                    line = plane.line_size * 24
                    left, right = y[line + 16], y[line + 48]
                    if action_picture == 0 and right > left + 80:
                        action_picture = 1
                        report("action-first-picture")
                        selected.send(json.dumps({"type": "fixture.action.ready", "version": 2}))
                    if action_picture == 0:
                        continue
                    if left > right + 80 and right < 48:
                        if not withheld_action_frame:
                            report("action-withheld-frame")
                            withheld_action_frame = True
                        continue
                    corrected = left > right + 80
                    if action_picture == 1 and corrected:
                        action_picture = 2
                        report("action-next-picture")
                    if marker not in decoded_action_frames:
                        decoded_action_frames[marker] = corrected
                        if len(decoded_action_frames) > 12:
                            decoded_action_frames.pop(next(iter(decoded_action_frames)))
                        selected.send(json.dumps({"type": "fixture.frame.decoded", "marker": marker}))
                    continue
                if line_mode:
                    if line_phase == 0 and right > left + 80:
                        line_phase = 1
                        send_created("ink_old")
                        line_text("response.text.delta", "ink_old", first_lines, "old_delta")
                    elif line_phase == 1 and left > right + 80:
                        line_phase = 2
                        line_text("response.text.delta", "ink_old", "END s1\n", "late_old_delta")
                        send_response("ink_old", "cancelled")
                        report("late-line")
                        send_created("ink_new")
                        for part, delta in enumerate(line_parts):
                            line_text("response.text.delta", "ink_new", delta, f"new_delta_{part}")
                    elif line_phase == 2 and right > left + 80:
                        line_phase = 3
                        text = "".join(line_parts)
                        line_text("response.text.done", "ink_new", text, "text_done")
                        selected.send(json.dumps({"type": "response.done", "response": {
                            "id": "ink_new", "status": "completed", "output": [{
                                "id": item_id, "type": "message", "role": "assistant",
                                "content": [{"type": "text", "text": text}],
                            }],
                        }}))
                    elif line_phase == 3 and left > right + 80:
                        line_phase = 4
                        send_created("ink_cancel")
                        line_text("response.text.delta", "ink_cancel", first_lines, "cancel_first")
                    continue
                if cancel_mode:
                    if not reported:
                        selected.send(json.dumps({"type": "response.created", "response": {"id": "resp_first"}}))
                        reported = True
                    if cancelled and not post_cancel_video and left > right + 80:
                        post_cancel_video = True
                        report("post-cancel-video")
                        selected.send(json.dumps({"type": "response.created", "response": {"id": "resp_next"}}))
                        send_response("resp_next", "completed", "Next response after cancellation.")
                    continue
                if abs(left - right) > 80:
                    if text_layout_mode and not samples:
                        send_created("fixture_prior_layout")
                    samples.add(left < right)
                    if len(samples) == 2 and not reported:
                        report("decoded", width=frame.width, height=frame.height)
                        if text_layout_mode:
                            send_response("fixture_prior_layout", "completed", "Stale layout text.")
                            send_response("no_start", "completed", "Unpaired layout text.")
                        send_created("fixture_current_layout")
                        send_response("fixture_current_layout", "completed", "Fixture decoded both patterns.")
                        reported = True
                elif left > 220 and right > 220:
                    report("tail-marker")
        except Exception:
            pass

    @peer.on("track")
    def track(track):
        if track.kind == "video":
            readers.append(asyncio.create_task(consume(track)))
        elif voice and track.kind == "audio":
            readers.append(asyncio.create_task(consume_audio(track)))

    @peer.on("datachannel")
    def handle_channel(channel):
        nonlocal selected
        report("channel")
        selected = channel
        channel.send(json.dumps({"type": "session.created", "session": {"id": "fixture"}}))

        @channel.on("message")
        async def message(text):
            nonlocal configured, cancelled, action_nack, action_receipt
            event = json.loads(text)
            if action_mode and event["type"] in {"input.nack", "action.receipts", "input.resume"}:
                assert configured and action_picture
                scope_keys = ("sessionEpoch", "taskRevision", "batchId")
                key = {key: event[key] for key in scope_keys}
                if event["type"] == "input.nack":
                    assert action_nack is None and event["cutoffSeq"] == 2
                    assert event["newControlEpoch"] == event["oldControlEpoch"] + 1
                    action_nack = event
                    report("action-nack")
                elif event["type"] == "action.receipts":
                    report("action-receipt-arrival")
                    assert action_nack and event["controlEpoch"] == action_nack["oldControlEpoch"]
                    assert all(value == action_nack[field] for field, value in key.items())
                    assert action_receipt is None or event == action_receipt
                    assert [item["disposition"] for item in event["receipts"]] == ["observed", "skipped"]
                    if action_receipt is None:
                        action_receipt = event
                        report("action-receipts")
                    channel.send(json.dumps({
                        **key, "type": "action.receipts.ack",
                        "controlEpoch": event["controlEpoch"], "receiptVersion": event["receiptVersion"],
                    }))
                else:
                    assert action_picture == 2 and action_receipt and action_nack
                    assert decoded_action_frames.get(event["marker"]) is True
                    assert event["controlEpoch"] == action_nack["newControlEpoch"]
                    assert event["receiptVersion"] == action_receipt["receiptVersion"]
                    assert all(value == action_receipt[field] for field, value in key.items())
                    channel.send(json.dumps({
                        **key, "type": "action.resume.ack", "controlEpoch": event["controlEpoch"],
                        "receiptVersion": event["receiptVersion"], "frameId": event["frameId"], "marker": event["marker"],
                        "remaining": [item["commandId"] for item in action_receipt["receipts"]
                                      if item["disposition"] == "skipped"],
                    }))
                    report("action-corrected")
                return
            if event["type"] == "response.cancel" and (cancel_mode or line_mode):
                assert set(event) == {"type", "event_id"} and event["event_id"].startswith("event_")
                report("cancel")
                if line_mode:
                    line_text("response.text.delta", "ink_cancel", "END s1\n", "late_cancel_delta")
                    send_response("ink_cancel", "cancelled")
                elif MODE == "cancel-completed":
                    send_response("resp_first", "completed", "Never display this.")
                elif MODE == "cancel-overlap":
                    channel.send(json.dumps({"type": "response.created", "response": {"id": "resp_replacement"}}))
                elif MODE == "cancel-wrong-id":
                    send_response("resp_replacement", "cancelled")
                elif MODE in {"voice-cancel", "playback-cancel"}:
                    send_response("resp_first", "cancelled")
                    cancelled = True
                    send_response("resp_first", "completed", "Never display this.")
                return
            assert event["type"] == "session.update" and event["session"]["modalities"] == (
                ["text", "audio"] if playback else ["text"])
            if line_mode:
                assert event["session"]["instructions"].startswith("Preview Ink only.")
                assert "tools" not in event["session"]
            if action_mode:
                assert event["session"]["instructions"] == "qwen-skydive-action-fixture/2"
            report("configured")
            await asyncio.sleep(0.45)
            if MODE == "hold":
                return
            configured = MODE in {"ok", "voice", "playback", "duplex"} or cancel_mode or line_mode or action_mode
            channel.send(json.dumps({
                "type": "session.updated",
                "session": {"id": "fixture" if configured else "wrong", **event["session"]},
            }))

    @peer.on("connectionstatechange")
    async def closed():
        report("connection", state=peer.connectionState)
        if peer.connectionState in {"closed", "failed"}:
            for reader in readers:
                reader.cancel()
            peers.discard(peer)

    await peer.setRemoteDescription(RTCSessionDescription(sdp=offer, type="offer"))
    if outbound_tone:
        peer.addTrack(outbound_tone)
    if MODE in {"voice-refused", "playback-refused"}:
        next(transceiver for transceiver in peer.getTransceivers() if transceiver.kind == "audio").direction = "inactive"
    await peer.setLocalDescription(await peer.createAnswer())
    sdp = peer.localDescription.sdp
    if MODE == "low-level":
        sdp = re.sub(r"(profile-level-id=[0-9a-f]{4})[0-9a-f]{2}", r"\g<1>1e", sdp)
    return sdp


async def request(reader, writer):
    try:
        header = await reader.readuntil(b"\r\n\r\n")
        lines = header.decode().split("\r\n")
        assert lines[0] == "POST /api/v1/webrtc/realtime?model=qwen3.8-omni-flash-realtime HTTP/1.1"
        headers = dict(line.split(": ", 1) for line in lines[1:] if ": " in line)
        headers = {name.lower(): value for name, value in headers.items()}
        assert headers["authorization"] == "Bearer synthetic-key"
        assert headers["content-type"] == "application/sdp"
        size = int(headers["content-length"])
        assert 0 < size <= 128 * 1024
        payload = (await answer((await reader.readexactly(size)).decode())).encode()
        writer.write(
            b"HTTP/1.1 200 OK\r\nContent-Type: application/sdp\r\nConnection: close\r\n"
            + f"Content-Length: {len(payload)}\r\n\r\n".encode() + payload
        )
        await writer.drain()
    except Exception:
        report("failed")
    finally:
        writer.close()
        await writer.wait_closed()


async def main():
    server = await asyncio.start_server(request, "127.0.0.1", 0)
    report("listen", port=server.sockets[0].getsockname()[1])
    async with server:
        await halt.wait()


if __name__ == "__main__":
    asyncio.run(main())
