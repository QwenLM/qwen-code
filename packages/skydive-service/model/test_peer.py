import asyncio
import struct
import unittest
from unittest.mock import Mock, call, patch

from aiortc import RTCPeerConnection
from aiortc.codecs.h264 import H264PayloadDescriptor
from aiortc.rtcrtpparameters import RTCRtpCodecParameters
from av import CodecContext, Packet

from peer import LineEvents, ResponseEvents, ScreenTrack


def canvas(shade):
    return struct.pack("!HH", 2, 2) + bytes([shade] * 4 + [128, 128])


def created(identifier):
    return {"type": "response.created", "response": {"id": identifier}}


def delta(identifier):
    return {
        "type": "response.text.delta",
        "response_id": identifier,
        "item_id": "text",
        "output_index": 0,
        "content_index": 0,
        "event_id": f"delta_{identifier}",
        "delta": 'skydive-lines/1\nLABEL 1000 1000 "card"\n',
    }


def completed(identifier, text):
    return {"type": "response.done", "response": {
        "id": identifier,
        "status": "completed",
        "output": [{"type": "message", "content": [{"type": "text", "text": text}]}],
    }}


class TextPreviewTests(unittest.TestCase):
    def test_only_a_matched_response_in_the_current_layout_can_show_text(self):
        responses = ResponseEvents()
        with patch("peer.emit") as emit:
            responses.receive(created("previous"), 1)
            responses.receive(completed("previous", "Stale"), 2)
            responses.receive(created("pending"), 0)
            responses.receive(completed("pending", "Unadmitted"), 2)
            responses.receive(completed("unknown", "Unpaired"), 2)
            responses.receive(created("current"), 2)
            responses.receive(completed("current", "Current"), 2)
            responses.receive(completed("current", "Replay"), 2)
            self.assertEqual([entry for entry in emit.call_args_list if entry.args[0] == "text"], [
                call("text", text="Current", layout=2),
            ])


class ScreenTrackInkTests(unittest.IsolatedAsyncioTestCase):
    async def test_only_a_layout_taken_by_the_sender_can_accept_new_ink(self):
        lines = LineEvents()
        track = ScreenTrack(Mock(), lines)
        with patch("peer.emit") as emit:
            track.accept(canvas(30), 1)
            lines.receive(created("early"))
            self.assertEqual(bytes((await track.recv()).planes[0])[0], 30)
            lines.receive(created("early"))
            lines.receive(delta("early"))
            emit.assert_not_called()

            lines.receive(created("original"))
            track.accept(canvas(60), 2)
            lines.receive(delta("original"))
            lines.receive(created("replaced_layout"))
            track.accept(canvas(90), 3)
            lines.receive(created("pending_layout"))
            self.assertEqual(bytes((await track.recv()).planes[0])[0], 90)
            lines.receive(delta("replaced_layout"))
            lines.receive(delta("pending_layout"))
            lines.receive(created("current"))
            lines.receive(delta("current"))
            self.assertEqual(emit.call_args_list, [
                call("lineInk", layout=1, event=created("original")),
                call("lineInk", layout=3, event=created("current")),
                call("lineInk", layout=3, event=delta("current")),
            ])

    async def test_expired_frame_does_not_open_a_layout(self):
        lines = LineEvents()
        with patch("peer.monotonic", return_value=1) as clock, patch("peer.emit") as emit:
            request_keyframe = Mock()
            track = ScreenTrack(request_keyframe, lines)
            track.accept(canvas(30), 1)
            clock.return_value = 2
            take = asyncio.create_task(track.recv())
            try:
                await asyncio.sleep(0)
                self.assertFalse(take.done())
                request_keyframe.assert_not_called()
                lines.receive(created("expired"))
                track.accept(canvas(60), 1)
                self.assertEqual(bytes((await asyncio.wait_for(take, 1)).planes[0])[0], 60)
                lines.receive(delta("expired"))
                lines.receive(created("fresh"))
                emit.assert_called_once_with("lineInk", layout=1, event=created("fresh"))
                request_keyframe.assert_called_once_with()
            finally:
                take.cancel()
                await asyncio.gather(take, return_exceptions=True)

    async def test_layout_changes_make_independently_decodable_idrs(self):
        peer = RTCPeerConnection()
        sender = peer.addTransceiver("video", direction="sendonly").sender
        request_keyframe = Mock(wraps=sender._send_keyframe)
        track = ScreenTrack(request_keyframe)
        codec = RTCRtpCodecParameters(mimeType="video/H264", clockRate=90000)
        picture = struct.pack("!HH", 320, 180) + bytes([128]) * (320 * 180 * 3 // 2)
        timestamps = []
        try:
            for layout, keyframe in ((1, True), (1, False), (3, True), (3, False)):
                with self.subTest(layout=layout, keyframe=keyframe):
                    if layout == 3 and keyframe:
                        track.accept(picture, 2)
                    track.accept(picture, layout)
                    encoded = await asyncio.wait_for(sender._next_encoded_frame(codec, track), 2)
                    timestamps.append(encoded.timestamp)
                    annex_b = b"".join(H264PayloadDescriptor.parse(p)[1] for p in encoded.payloads)
                    nal_types = {unit[0] & 31 for unit in annex_b.split(b"\x00\x00\x00\x01") if unit}
                    if keyframe:
                        self.assertLessEqual({5, 7, 8}, nal_types)
                        decoder = CodecContext.create("h264", "r")
                        decoded = decoder.decode(Packet(annex_b))
                        self.assertEqual([(f.width, f.height, f.key_frame) for f in decoded], [(320, 180, True)])
                    else:
                        self.assertEqual(nal_types, {1})
            self.assertEqual(timestamps, sorted(set(timestamps)))
            self.assertEqual(request_keyframe.call_count, 2)
            with self.assertRaisesRegex(ValueError, "invalid screen layout"):
                track.accept(picture, 2)
        finally:
            track.stop()
            await peer.close()
