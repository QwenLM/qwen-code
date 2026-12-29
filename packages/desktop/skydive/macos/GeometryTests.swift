import AppKit
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import Metal

@main
enum GeometryTests {
    static func main() async {
        await LiveFrameSource.verifySourceRevocation()
        testLineInk()
        do {
            _ = try CaptureUnavailable.display(1, in: [])
            preconditionFailure("An omitted display must stop capture")
        } catch CaptureUnavailable.approvedDisplay {
        } catch {
            preconditionFailure("An omitted display must report its own capture failure")
        }
        precondition(DockPosition(controlCommand: "dock-left") == .left)
        precondition(DockPosition(controlCommand: "dock-center") == .center)
        precondition(DockPosition(controlCommand: "dock-right") == .right)
        for command in ["show", "dock-right extra", "dock-ce", "dock-Right", "dock-left\nshow"] {
            precondition(DockPosition(controlCommand: command) == nil)
        }
        let panel = CGSize(width: 400, height: 74)
        let work = CGRect(x: -1200, y: 22, width: 1200, height: 760)
        let window = CGRect(x: -1100, y: 80, width: 900, height: 500)
        let above = PanelPlacement(workArea: work, window: window, panel: panel)
        precondition(above.y == 588 && above.left == -1092 && above.right == -608)
        precondition(above.nearest(-1091, preserving: .center) == .left)
        precondition(above.nearest(-858, preserving: .right) == .center)
        precondition(above.nearest(-609, preserving: .left) == .right)
        var drag = HorizontalDrag(pointerX: -850, origin: CGPoint(x: -850, y: 588), placement: above)
        precondition(drag.preview(at: 300) == CGPoint(x: -608, y: 588))
        precondition(drag.preview(at: -1500) == CGPoint(x: -1092, y: 588))
        precondition(!drag.lostRelease(buttonDown: false, at: 1.0))
        precondition(!drag.lostRelease(buttonDown: true, at: 1.1))
        precondition(!drag.lostRelease(buttonDown: false, at: 1.2))
        precondition(drag.lostRelease(buttonDown: false, at: 1.36))
        precondition(drag.origin == CGPoint(x: -850, y: 588))
        let narrow = CGRect(x: -100, y: 400, width: 80, height: 380)
        let inside = PanelPlacement(workArea: work, window: narrow, panel: panel)
        precondition(inside.left == work.minX + 8 && inside.y == 698)
        let fallback = PanelPlacement(workArea: work, window: nil, panel: panel)
        precondition(fallback.y == work.maxY - panel.height - 8)

        let first = TargetIdentity(display: 1, window: 8, pid: 42)
        let second = TargetIdentity(display: 2, window: 9, pid: 43)
        var tracker = TargetStability()
        precondition(tracker.accept(first, at: 0, canMove: true))
        precondition(!tracker.accept(second, at: 1, canMove: true))
        precondition(tracker.accept(first, at: 1.1, canMove: true))
        precondition(!tracker.accept(second, at: 1.20, canMove: true))
        precondition(!tracker.accept(second, at: 1.5, canMove: false))
        precondition(tracker.current == first)
        precondition(tracker.accept(second, at: 1.6, canMove: true))
        precondition(!tracker.accept(first, at: 2, canMove: true))
        precondition(!tracker.accept(nil, at: 2.05, canMove: false))
        precondition(!tracker.accept(first, at: 4, canMove: true))
        precondition(tracker.current == second)
        precondition(tracker.accept(first, at: 4.16, canMove: true))

        let point = CGPoint(x: 0.25, y: 0.4)
        let processStarted = Date(timeIntervalSince1970: 1)
        let ink = InkAnnotation(window: 1, pid: 2, processStartedAt: processStarted,
                                start: point, end: .zero, text: "Test")!
        precondition(ink.point(point, in: CGRect(x: -60, y: 20, width: 80, height: 100))
            == CGPoint(x: -40, y: 60))
        precondition(ink.isOwned(by: processStarted) && !ink.isOwned(by: nil))
        precondition(!ink.isOwned(by: processStarted.addingTimeInterval(1)))
        precondition(InkAnnotation(window: 1, pid: 2, processStartedAt: processStarted,
                                   start: CGPoint(x: CGFloat.nan, y: 0), end: .zero, text: "Test") == nil)
        precondition(InkAnnotation(window: 1, pid: 2, processStartedAt: processStarted,
                                   start: point, end: .zero, text: String(repeating: "a", count: 257)) == nil)

        let display = CGRect(x: -1200, y: 100, width: 1200, height: 800)
        let workArea = CGRect(x: -1200, y: 125, width: 1200, height: 750)
        let splitWindow = CGRect(x: -380, y: 140, width: 700, height: 400)
        let picture = PictureGeometry(display: display, workArea: workArea, window: splitWindow)!
        precondition(picture.sourceRect == CGRect(x: 828, y: 368, width: 364, height: 384))
        let mapped = picture.windowPoint(CGPoint(x: 0.5, y: 0.25), width: 546, height: 576)!
        precondition(abs(mapped.x - (190.0 + 1.0 / 3) / 700) < 0.000_001)
        precondition(abs(mapped.y - (296.0 - 1.0 / 3) / 400) < 0.000_001)
        precondition(picture.windowPoint(.zero, width: 546, height: 576) != nil)
        precondition(picture.windowPoint(CGPoint(x: 1, y: 0), width: 546, height: 576) == nil)
        precondition(picture.windowPoint(CGPoint(x: CGFloat.nan, y: 0), width: 546, height: 576) == nil)
        precondition(picture.windowPoint(CGPoint(x: 0.5, y: 0.5), width: 0, height: 576) == nil)
        precondition(PictureGeometry(display: display, workArea: workArea, window: CGRect(x: 100, y: 100, width: 500, height: 200)) == nil)
        if #available(macOS 14.2, *) { verifyPictureConfiguration() }
        verifyLiveWindowTranslation(display: display, workArea: workArea, clipped: picture)
        verifyLiveWindowCrop(picture)
        verifyWindowControls()
        verifyLiveReadiness()
        verifyLiveInk()
        verifyInkFeedback()
        verifyDisplayCanvas()
        verifyInk()
        try! verifyCaptureReadback()
        print("Skydive geometry, picture and AX mapping, Ink, live readiness, and live suggestions passed.")
    }

    private static func verifyLiveWindowTranslation(display: CGRect, workArea: CGRect, clipped: PictureGeometry) {
        let window = CGRect(x: -800, y: 200, width: 320, height: 240)
        let original = PictureGeometry(display: display, workArea: workArea, window: window)!
        let moved = PictureGeometry(display: display, workArea: workArea, window: window.offsetBy(dx: 31, dy: 27))!
        precondition(moved.isTranslation(of: original))
        precondition(moved.sourceRect != original.sourceRect)
        let resized = PictureGeometry(display: display, workArea: workArea, window: window.insetBy(dx: 5, dy: 0))!
        precondition(!resized.isTranslation(of: original))
        let otherDisplay = PictureGeometry(display: display.offsetBy(dx: -1200, dy: 0),
                                          workArea: workArea.offsetBy(dx: -1200, dy: 0),
                                          window: window.offsetBy(dx: -1200, dy: 0))!
        precondition(!otherDisplay.isTranslation(of: original))
        let tangential = PictureGeometry(display: display, workArea: workArea,
                                        window: clipped.window.offsetBy(dx: 0, dy: 20))!
        precondition(tangential.isTranslation(of: clipped))
        let widened = PictureGeometry(display: display, workArea: workArea,
                                     window: clipped.window.offsetBy(dx: -20, dy: 0))!
        precondition(!widened.isTranslation(of: clipped))
    }

    @available(macOS 14.2, *)
    private static func verifyPictureConfiguration() {
        let display = CGRect(x: -5120, y: 200, width: 5120, height: 1440)
        let window = CGRect(x: -480, y: 500, width: 320, height: 220)
        let target = PictureGeometry(display: display, workArea: display, window: window)!
        let expected = CGRect(x: 4648, y: 928, width: 304, height: 204)
        let unscaled = PictureCapture.configuration(geometry: target, pixelScale: 1)!
        let retina = PictureCapture.configuration(geometry: target, pixelScale: 2)!
        precondition(unscaled.sourceRect == expected && retina.sourceRect == expected)
        precondition((unscaled.width, unscaled.height) == (304, 204))
        precondition((retina.width, retina.height) == (608, 408))
        precondition(retina.destinationRect == .zero && !retina.preservesAspectRatio)
        precondition(!retina.includeChildWindows && !retina.showsCursor && !retina.capturesAudio)

        let fractionalWindow = CGRect(x: -480.25, y: 500.375, width: 321.5, height: 220.5)
        let fractional = PictureGeometry(display: display, workArea: display, window: fractionalWindow)!
        let fractionalCrop = PictureCapture.configuration(geometry: fractional, pixelScale: 1.5)!
        precondition(fractionalCrop.sourceRect == CGRect(x: 4647.75, y: 927.125, width: 305.5, height: 204.5))
        precondition((fractionalCrop.width, fractionalCrop.height) == (458, 306))

        let wide = PictureGeometry(display: display, workArea: display, window: display)!
        let capped = PictureCapture.configuration(geometry: wide, pixelScale: 2)!
        precondition(capped.width == 1920 && capped.height > 0 && capped.height < 1920)
        let scaleCapped = PictureCapture.configuration(geometry: target, pixelScale: 3)!
        precondition((scaleCapped.width, scaleCapped.height) == (retina.width, retina.height))
        for invalid in [CGFloat.zero, .nan, .infinity, -1] {
            precondition(PictureCapture.configuration(geometry: target, pixelScale: invalid) == nil)
        }
        print("Picture uses the approved crop at 304×204 (1×) or 608×408 (2×) on a 5120-point display.")
    }

    private static func verifyCaptureReadback() throws {
        func pixels(padding: UInt8, marked: Bool) -> CVPixelBuffer {
            let width = 96, height = 64
            let attributes = [kCVPixelBufferBytesPerRowAlignmentKey: 256] as CFDictionary
            var result: CVPixelBuffer?
            precondition(CVPixelBufferCreate(nil, width, height, LiveWindowCrop.pixelFormat, attributes, &result)
                         == kCVReturnSuccess)
            let image = result!
            precondition(CVPixelBufferLockBaseAddress(image, []) == kCVReturnSuccess)
            defer { CVPixelBufferUnlockBaseAddress(image, []) }
            for plane in 0...1 {
                let base = CVPixelBufferGetBaseAddressOfPlane(image, plane)!
                let stride = CVPixelBufferGetBytesPerRowOfPlane(image, plane)
                let rows = CVPixelBufferGetHeightOfPlane(image, plane)
                precondition(stride > width)
                for y in 0..<rows {
                    let row = base.advanced(by: y * stride)
                    memset(row, Int32(padding), stride)
                    memset(row, plane == 0 ? 170 : 128, width)
                    let markRows = plane == 0 ? 12..<32 : 6..<16
                    if marked, markRows.contains(y) {
                        memset(row.advanced(by: 16), plane == 0 ? 52 : 96, 32)
                    }
                }
            }
            return image
        }

        let clean = pixels(padding: 0, marked: false)
        let same = pixels(padding: 255, marked: false)
        let marked = pixels(padding: 0, marked: true)
        let baseline = try CaptureRaster(clean)
        let markRegion = CGRect(x: 0.15, y: 0.16, width: 0.4, height: 0.36)
        let clearRegion = CGRect(x: 0.60, y: 0.16, width: 0.2, height: 0.36)
        let sameChanges = try baseline.changedBytes(from: CaptureRaster(same), tolerance: 0)
        let rawMark = try CaptureRaster(marked)
        let rawChanges = try baseline.changedBytes(from: rawMark, tolerance: 8)
        let visibleChanges = try baseline.changedBytes(from: rawMark, tolerance: 8, in: markRegion)
        let unrelatedChanges = try baseline.changedBytes(from: rawMark, tolerance: 8, in: clearRegion)
        precondition(sameChanges == 0 && rawChanges == 960 && visibleChanges == 640 && unrelatedChanges == 0)
        let baselineDecoded = try CaptureRaster(CanvasCodecCheck.roundTrip(clean))
        let sameDecoded = try baselineDecoded.changedBytes(from: CaptureRaster(CanvasCodecCheck.roundTrip(same)), tolerance: 4)
        let markedDecoded = try baselineDecoded.changedBytes(from: CaptureRaster(CanvasCodecCheck.roundTrip(marked)),
                                                             tolerance: 8, in: markRegion)
        precondition(sameDecoded == 0 && markedDecoded >= 256)
        print("Capture readback ignored row padding and detected a synthetic mark before and after H.264.")
    }

    private static func verifyLiveWindowCrop(_ picture: PictureGeometry) {
        let crop = LiveWindowCrop(geometry: picture, maximumHeight: 1600)!
        precondition(crop.sourceRect == CGRect(x: 828, y: 368, width: 364, height: 384))
        precondition(crop.width == 728 && crop.height == 768)
        let bounded = LiveWindowCrop(geometry: picture, maximumHeight: 361)!
        precondition(bounded.width == 342 && bounded.height == 360)
        precondition(LiveWindowCrop(geometry: picture, maximumHeight: 1) == nil)
        func buffer(_ format: OSType, height: Int) -> CVPixelBuffer {
            var pixels: CVPixelBuffer?
            precondition(CVPixelBufferCreate(kCFAllocatorDefault, crop.width, height, format, nil, &pixels)
                         == kCVReturnSuccess)
            return pixels!
        }
        precondition(crop.accepts(buffer(LiveWindowCrop.pixelFormat, height: crop.height)))
        precondition(!crop.accepts(buffer(LiveWindowCrop.pixelFormat, height: crop.height - 2)))
        precondition(!crop.accepts(buffer(kCVPixelFormatType_32BGRA, height: crop.height)))

        let drawing = InkDrawing(
            arrow: .init(start: CGPoint(x: 0.25, y: 0.25), end: CGPoint(x: 0.75, y: 0.25)),
            label: .init(at: CGPoint(x: 1, y: 1), text: "Export"),
            box: CGRect(x: 0.25, y: 0.25, width: 0.5, height: 0.5),
            stroke: [.init(at: CGPoint(x: 0.5, y: 0.25), pressure: 0.6, time: 0)]
        )
        let projected = crop.project(drawing, in: picture.window)!
        precondition(projected.arrow == .init(start: CGPoint(x: -281, y: 436), end: CGPoint(x: -99, y: 436)))
        precondition(projected.label == .init(at: CGPoint(x: -8, y: 148), text: "Export"))
        precondition(projected.box == CGRect(x: -281, y: 244, width: 182, height: 192))
        precondition(projected.stroke == [.init(at: CGPoint(x: -190, y: 436), pressure: 0.6, time: 0)])
        let moved = picture.window.offsetBy(dx: 250, dy: 70)
        precondition(crop.project(drawing, in: moved)?.points == projected.points.map {
            CGPoint(x: $0.x + 250, y: $0.y + 70)
        })
        precondition(crop.project(drawing, in: moved.insetBy(dx: 1, dy: 0)) == nil)
        precondition(crop.project(InkDrawing(label: .init(at: CGPoint(x: 1.1, y: 0), text: "Export")),
                                  in: moved) == nil)
    }

    private static func testLineInk() {
        func delta(_ id: String, _ text: String, eventID: String = "e1",
                   item: String = "item") -> [String: Any] {
            ["type": "response.text.delta", "response_id": id, "item_id": item, "event_id": eventID,
             "output_index": 0, "content_index": 0, "delta": text]
        }
        func start(_ id: String = "r1") -> LiveLineInk {
            var state = LiveLineInk()
            state.setAvailable(true)
            precondition(state.receive(["type": "response.created", "response": ["id": id]], now: 0) == .clear)
            return state
        }
        var state = start()
        precondition(state.receive(delta("r1", "skydive-lines/"), now: 1) == nil)
        let next = delta("r1", "1\nLABEL 1000 2000 \"保存按钮\"\nPEN s1\nPOINT s1 2000 3000 400 0\n", eventID: "e2")
        guard case .snapshot(let first) = state.receive(next, now: 2)
        else { preconditionFailure("Valid fragments did not produce a preview") }
        precondition(first.drawing.label?.text == "保存按钮" && first.drawing.stroke?.count == 1 && !first.completed)
        precondition(state.receive(next, now: 2) == nil)
        precondition(state.receive(delta("r1", "POINT s1 3000 3500 400 16\n", eventID: "e2"), now: 3) == .clear)

        for invalid in ["TYPE e12 \"text\"\n", "POINT p 10 20 400 3\n", "BOX 100 100 99 101\n",
                        "LABEL 10 10 \"a\\nTYPE e1\"\n", "ARROW 0 1 10001 1\n", String(repeating: "X", count: 513)] {
            var attempt = start()
            precondition(attempt.receive(delta("r1", "skydive-lines/1\n" + invalid), now: 1) == .clear)
        }
        var stale = start()
        precondition(stale.receive(delta("r1", "skydive-lines/1\n"), now: 15) == .clear)
        var ended = start()
        _ = ended.receive(delta("r1", "skydive-lines/1\nPEN s1\nPOINT s1 100 100 500 0\n"), now: 1)
        precondition(ended.receive(["type": "response.done", "response": ["id": "r1", "status": "cancelled"]], now: 2) == .clear)
        var conflicted = start()
        _ = conflicted.receive(delta("r1", "skydive-lines/1\n"), now: 1)
        precondition(conflicted.receive(delta("r1", "BOX 0 0 10 10\n", eventID: "e2", item: "another"), now: 2) == .clear)
        var beforeMedia = LiveLineInk()
        let created = ["type": "response.created", "response": ["id": "r1"]] as [String: Any]
        precondition(beforeMedia.receive(created, now: 0) == nil)
        beforeMedia.setAvailable(true)
        precondition(beforeMedia.receive(created, now: 1) == .clear)
        precondition(beforeMedia.receive(delta("r1", "skydive-lines/1\nBOX 0 0 10 10\n"), now: 1) == nil)
    }

    private static func verifyLiveInk() {
        let raw = #"{"from":[0.25,0.75],"to":[0.5,0.25],"label":"Export"}"#
        let valid = LiveInkSuggestion(arguments: raw)!
        let points = valid.draw(in: CGRect(x: 10, y: 20, width: 80, height: 200))
        precondition(points.from == CGPoint(x: 30, y: 70) && points.to == CGPoint(x: 50, y: 170))
        for invalid in [
            #"{"from":[0,0],"to":[0.5,0.5],"label":"a","label":"b"}"#,
            #"{"from":[0,0],"to":[0.5,0.5],"label":"a","frameId":"f1"}"#,
            #"{"from":[false,0],"to":[0.5,0.5],"label":"a"}"#,
            #"{"from":[0,0],"to":[1,0.5],"label":"a"}"#,
            #"{"from":[0,0],"to":[0,0],"label":"a"}"#,
            #"{"from":[0,0],"to":[0.5,0.5],"label":"\u202e"}"#,
        ] {
            precondition(LiveInkSuggestion(arguments: invalid) == nil)
        }
        precondition(LiveInkSuggestion(arguments: raw.replacingOccurrences(of: "Export", with: #"A \"label\": B"#)) != nil)
        precondition(LiveInkSuggestion.matchesTools([LiveInkSuggestion.tool]))
        precondition(!LiveInkSuggestion.matchesTools([LiveInkSuggestion.tool, LiveInkSuggestion.tool]))
        precondition(!LiveInkSuggestion.matchesTools(nil))

        func created(_ id: String) -> [String: Any] {
            ["type": "response.created", "response": ["id": id]]
        }
        func arguments(_ id: String, index: Any = 0) -> [String: Any] {
            ["type": "response.function_call_arguments.done", "response_id": id, "output_index": index,
             "item_id": "item_1", "call_id": "call_1", "name": "propose_action", "arguments": raw]
        }
        func terminal(_ id: String, status: String = "completed", callId: String = "call_1") -> [String: Any] {
            ["type": "response.done", "response": [
                "id": id, "status": status, "output": [
                    ["type": "function_call", "status": "completed", "id": "item_1", "call_id": callId,
                     "name": "propose_action", "arguments": raw],
                ],
            ]]
        }
        var tracker = LiveInkTracker()
        precondition(tracker.receive(created("before"), now: 0) == .clear)
        tracker.setAvailable(true)
        precondition(tracker.receive(created("before"), now: 1) == nil)
        precondition(tracker.receive(arguments("before"), now: 1) == nil)
        precondition(tracker.receive(terminal("before"), now: 1) == nil)
        precondition(tracker.receive(created("valid"), now: 2) == .clear)
        precondition(tracker.receive(arguments("valid"), now: 2) == nil)
        precondition(tracker.receive(terminal("valid"), now: 2) == .preview(valid, callId: "call_1"))
        precondition(tracker.receive(terminal("valid"), now: 2) == nil)

        for (id, end, time, index) in [
            ("cancel", terminal("cancel", status: "cancelled"), 3.0, 0),
            ("stale", terminal("stale"), 19.0, 0),
            ("wrong_call", terminal("wrong_call", callId: "other"), 3.0, 0),
            ("wrong_index", terminal("wrong_index"), 3.0, 1),
        ] {
            precondition(tracker.receive(created(id), now: 3) == .clear)
            precondition(tracker.receive(arguments(id, index: index), now: 3) == nil)
            precondition(tracker.receive(end, now: time) == nil)
        }
        precondition(tracker.receive(created("switch"), now: 20) == .clear)
        precondition(tracker.receive(arguments("switch"), now: 20) == nil)
        tracker.setAvailable(false)
        tracker.setAvailable(true)
        precondition(tracker.receive(terminal("switch"), now: 20) == nil)
        precondition(tracker.receive(created("speech"), now: 21) == .clear)
        precondition(tracker.receive(arguments("speech"), now: 21) == nil)
        precondition(tracker.receive(["type": "input_audio_buffer.speech_started"], now: 21) == .clear)
        precondition(tracker.receive(terminal("speech"), now: 21) == nil)
    }

    private static func verifyInkFeedback() {
        func echo(_ receipt: [String: Any], call: String) -> [String: Any] {
            let item = receipt["item"] as! [String: Any]
            return ["type": "conversation.item.created", "item": [
                "id": item["id"]!, "type": "function_call_output", "call_id": call,
            ]]
        }
        var state = LiveInkFeedback()
        state.stage(callId: "one", now: 0)
        let receipt = state.next(now: 0)!
        precondition(receipt["type"] as? String == "conversation.item.create")
        precondition(state.next(now: 1) == nil)
        let ack = echo(receipt, call: "one")
        precondition(!state.receive(ack, now: 1))
        precondition(state.next(now: 1)?["type"] as? String == "response.create")
        precondition(!state.receive(ack, now: 1))
        precondition(state.next(now: 1) == nil)
        precondition(!state.receive(["type": "response.created", "response": ["id": "later"]], now: 2))
        precondition(state.receive(["type": "response.done", "response": [
            "id": "later", "status": "completed", "output": [["type": "message"]],
        ]], now: 2))
        state.stage(callId: "one", now: 2)
        precondition(state.next(now: 2) == nil)
        state.stage(callId: "two", now: 2)
        precondition(state.next(now: 2)?["type"] as? String == "conversation.item.create")

        var speaking = LiveInkFeedback()
        _ = speaking.receive(["type": "input_audio_buffer.speech_started"], now: 0)
        speaking.stage(callId: "while_speaking", now: 0)
        precondition(speaking.next(now: 0) == nil)
        _ = speaking.receive(["type": "input_audio_buffer.speech_stopped"], now: 1)
        speaking.stage(callId: "after_speaking", now: 1)
        precondition(speaking.next(now: 1)?["type"] as? String == "conversation.item.create")

        for caseName in ["incorrect", "conflicting", "expired", "speech", "newResponse", "afterWrite"] {
            var candidate = LiveInkFeedback()
            candidate.stage(callId: "x", now: 0)
            let sent = candidate.next(now: 0)!
            let matching = echo(sent, call: "x")
            switch caseName {
            case "incorrect":
                precondition(!candidate.receive(echo(sent, call: "wrong"), now: 1))
                _ = candidate.receive(matching, now: 1)
            case "conflicting":
                _ = candidate.receive(matching, now: 1)
                precondition(!candidate.receive(echo(sent, call: "wrong"), now: 1))
            case "expired":
                _ = candidate.receive(matching, now: 3)
            case "speech":
                _ = candidate.receive(matching, now: 2)
                _ = candidate.receive(["type": "input_audio_buffer.speech_started"], now: 2)
            case "newResponse":
                _ = candidate.receive(matching, now: 2)
                _ = candidate.receive(["type": "response.created", "response": ["id": "other"]], now: 2)
            default:
                _ = candidate.receive(matching, now: 2)
                precondition(candidate.next(now: 2)?["type"] as? String == "response.create")
                _ = candidate.receive(echo(sent, call: "wrong"), now: 2)
                precondition(candidate.stopped)
            }
            precondition(candidate.next(now: 4) == nil)
        }
    }

    private static func verifyWindowControls() {
        let display = CGRect(x: -1200, y: 100, width: 1200, height: 800)
        let window = CGRect(x: -408, y: 140, width: 400, height: 400)
        let target = PictureGeometry(display: display, workArea: display, window: window)!
        let region = target.sourceRect.offsetBy(dx: -1200, dy: -300)
        precondition(region == CGRect(x: -400, y: 68, width: 384, height: 384))
        let image = CGRect(x: 0, y: 0, width: 288, height: 288)
        let control = CGRect(x: -336, y: 100, width: 64, height: 32)
        precondition(WindowControls.imageRect(control, region: region, image: image)
            == CGRect(x: 48, y: 240, width: 48, height: 24))
        precondition(WindowControls.imageRect(control.offsetBy(dx: -65, dy: 0), region: region, image: image) == nil)
        precondition(WindowControls.approximatelyEqual(control, control.offsetBy(dx: 0.5, dy: -1)))
        precondition(!WindowControls.approximatelyEqual(control, control.offsetBy(dx: 0, dy: 2)))

        var allowed = true
        let scope = WindowControls.ReadScope(deadline: .infinity) { allowed }
        precondition(scope.request { 42 } == 42)
        let late = scope.request {
            allowed = false
            return 42
        }
        precondition(late == nil)
        allowed = true
        precondition(scope.request { preconditionFailure("Revoked AX request reached the provider") } as Int? == nil)
    }

    @MainActor
    private static func verifyInk() {
        let started = Date(timeIntervalSince1970: 1)
        let box = CGRect(x: 0.1, y: 0.6, width: 0.4, height: 0.25)
        let stroke = [
            InkDrawing.StrokePoint(at: CGPoint(x: 0.40, y: 0.25), pressure: 0, time: 0),
            InkDrawing.StrokePoint(at: CGPoint(x: 0.59, y: 0.25), pressure: 0, time: 40),
            InkDrawing.StrokePoint(at: CGPoint(x: 0.74, y: 0.25), pressure: 1, time: 80),
            InkDrawing.StrokePoint(at: CGPoint(x: 0.91, y: 0.25), pressure: 1, time: 120),
        ]
        let drawing = InkDrawing(box: box, stroke: stroke)
        func annotation(_ id: UInt32, _ drawing: InkDrawing = drawing) -> InkAnnotation? {
            InkAnnotation(anchor: InkAnchor(window: id, pid: 36, processStartedAt: started), drawing: drawing)
        }
        let marker = annotation(1)!
        let moved = CGRect(x: -720, y: 120, width: 256, height: 128)
        let mapped = drawing.mapped { marker.point($0, in: moved) }
        precondition(mapped.box?.minX == moved.minX + box.minX * moved.width)
        precondition(mapped.stroke?.map(\.pressure) == [0, 0, 1, 1])
        precondition(mapped.stroke?.map(\.time) == [0, 40, 80, 120])
        precondition(annotation(1, InkDrawing(stroke: [stroke[2], stroke[1]])) == nil)
        precondition(annotation(1, InkDrawing(stroke: [stroke[0], stroke[0]])) == nil)
        precondition(annotation(1, InkDrawing(box: .zero)) == nil)
        precondition(annotation(1, InkDrawing(label: .init(at: .zero, text: "👩‍💻"))) != nil)

        var document = InkDocument()
        for index in 1...32 { precondition(document.commit(annotation(UInt32(index))!, on: .canvas)) }
        precondition(!document.commit(annotation(33)!, on: .canvas))
        precondition(document.commit(marker, on: .canvas))
        precondition(document.commit(marker, on: .overlay))
        precondition(document.entries.count == 33)
        document.remove(.canvas(marker.anchor))
        precondition(document.commit(annotation(33)!, on: .canvas))
        document.clear()
        precondition(document.entries.isEmpty)

        guard let device = MTLCreateSystemDefaultDevice(), let renderer = InkMetalRenderer(device: device) else {
            print("Ink geometry and CanvasWindow limit passed. Metal device unavailable.")
            return
        }
        _ = NSApplication.shared
        let inkPanel = InkPanel(renderer: renderer)
        let narrow = CGRect(x: -184, y: 40, width: 100, height: 112)
        let anchor = CGPoint(x: narrow.maxX - 8, y: narrow.minY + 8)
        let short = inkPanel.layoutLabel(.init(at: anchor, text: "Save"), inside: narrow)
        let caption = "Select the destination folder before exporting the document to the selected location."
        let wrapped = inkPanel.layoutLabel(.init(at: anchor, text: caption), inside: narrow)
        precondition(short.height > 0 && wrapped.height > short.height && wrapped.height <= 3 * short.height + 1)
        precondition(narrow.insetBy(dx: 8, dy: 8).contains(wrapped))
        let movedLabel = InkDrawing.Label(at: CGPoint(x: anchor.x + 400, y: anchor.y + 24), text: caption)
        let movedFrame = inkPanel.layoutLabel(movedLabel, inside: narrow.offsetBy(dx: 400, dy: 24))
        precondition(movedFrame == wrapped.offsetBy(dx: 400, dy: 24))
        let protectedBar = CGRect(x: wrapped.minX, y: wrapped.minY, width: 16, height: 20)
        precondition(!protectedBar.contains(anchor))
        let captionDrawing = InkDrawing(label: .init(at: anchor, text: caption))
        guard !inkPanel.prepare(inside: narrow, drawing: captionDrawing, avoiding: protectedBar) else {
            FileHandle.standardError.write(Data("The laid-out label overlaps the floating bar.\n".utf8))
            exit(1)
        }
        precondition(inkPanel.prepare(inside: narrow, drawing: captionDrawing, avoiding: nil))
        precondition(!inkPanel.prepare(inside: narrow, drawing: captionDrawing, avoiding: protectedBar),
                     "Cached drawing must recheck the current bar frame")
        precondition(inkPanel.prepare(inside: narrow, drawing: captionDrawing, avoiding: protectedBar.offsetBy(dx: 800, dy: 0)))
        let size = CGSize(width: 256, height: 128)
        let local = drawing.mapped { CGPoint(x: $0.x * size.width, y: $0.y * size.height) }
        let desc = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .bgra8Unorm, width: Int(size.width),
                                                            height: Int(size.height), mipmapped: false)
        desc.usage = .renderTarget
        desc.storageMode = device.hasUnifiedMemory ? .shared : .managed
        let texture = device.makeTexture(descriptor: desc)!
        let pass = MTLRenderPassDescriptor()
        pass.colorAttachments[0].texture = texture
        pass.colorAttachments[0].loadAction = .clear
        pass.colorAttachments[0].storeAction = .store
        pass.colorAttachments[0].clearColor = MTLClearColorMake(0, 0, 0, 0)
        func render(_ drawing: InkDrawing) {
            let command = renderer.queue.makeCommandBuffer()!
            renderer.encode(InkMesh.vertices(for: drawing), size: size, command: command, pass: pass)
            if !device.hasUnifiedMemory {
                let blit = command.makeBlitCommandEncoder()!
                blit.synchronize(resource: texture)
                blit.endEncoding()
            }
            command.commit()
            command.waitUntilCompleted()
            precondition(command.status == .completed)
        }
        func opaque(_ x: Int, _ y: Int) -> Bool {
            var bytes = [UInt8](repeating: 0, count: 4)
            texture.getBytes(&bytes, bytesPerRow: 4,
                             from: MTLRegionMake2D(x, texture.height - y - 1, 1, 1), mipmapLevel: 0)
            return bytes[3] > 200
        }
        render(local)
        precondition(opaque(60, 76) && !opaque(60, 100))
        precondition(opaque(130, 31) || opaque(130, 32))
        precondition(!opaque(130, 34) && opaque(210, 34))

        let window = CGRect(origin: .zero, size: size)
        let display = CGRect(x: 0, y: 0, width: 128, height: 128)
        let geometry = PictureGeometry(display: display, workArea: display, window: window)!
        let crop = LiveWindowCrop(geometry: geometry, maximumHeight: 1600)!
        let arrow = InkDrawing(arrow: .init(start: CGPoint(x: 0.25, y: 0.25), end: CGPoint(x: 0.75, y: 0.25)))
        render(crop.project(arrow, in: window)!)
        precondition(opaque(60, 92) && !opaque(60, 36) && !opaque(140, 96))
        print("Metal box and pressure stroke, cropped Live Ink pixels, and CanvasWindow limit passed.")
    }

    @MainActor
    private static func verifyDisplayCanvas() {
        let main = DisplayCanvas.Display(id: 1, frame: CGRect(x: -1600, y: 40, width: 1600, height: 900),
                                         scale: 2, rotation: 0)
        let portrait = DisplayCanvas.Display(id: 2, frame: CGRect(x: 0, y: -700, width: 500, height: 1400),
                                             scale: 1, rotation: 90)
        let below = DisplayCanvas.Display(id: 3, frame: CGRect(x: -1000, y: -800, width: 800, height: 800),
                                          scale: 1, rotation: 0)
        let canvas = DisplayCanvas(displays: [below, portrait, main], primary: 1)!
        precondition(canvas.tiles.map(\.display.id) == [1, 2, 3])
        precondition(DisplayCanvas(displays: [main, main], primary: 1) == nil)
        precondition(DisplayCanvas(displays: [main], primary: 2) == nil)
        let focusTile = canvas.tiles[0].pixels
        let mapped = canvas.desktopPoint(at: CGPoint(x: focusTile.minX, y: focusTile.minY))!
        precondition(main.frame.contains(mapped) && mapped.x < -1599 && mapped.y > 939)
        precondition(canvas.display(at: .zero) == nil && canvas.desktopPoint(at: .zero) == nil)
        let thumbnail = canvas.tiles[1].pixels
        let center = CGPoint(x: thumbnail.midX, y: thumbnail.midY)
        precondition(canvas.display(at: center) == 2 && canvas.desktopPoint(at: center) == nil)
        let swapped = DisplayCanvas(displays: [main, portrait, below], primary: 2)!
        precondition(swapped != canvas && swapped.tiles[0].display == portrait)

        let pixels = canvas.tiles.enumerated().map { index, tile in
            solidTile(canvas.captureSize(for: tile.display), channel: index)
        }
        let buffers = Dictionary(uniqueKeysWithValues: zip(canvas.tiles.map(\.display.id), pixels))
        DisplayCapture(canvas: canvas, continuous: true).verifyPublicationProgress(buffers, switchingTo: swapped)
        var set = DisplayFrameSet(canvas: canvas)
        func time(_ ms: Int64) -> CMTime { CMTime(value: ms, timescale: 1_000) }
        set.record(display: 1, at: time(1_000), pixels: pixels[0], unchanged: false)
        set.record(display: 2, at: time(800), pixels: pixels[1], unchanged: false)
        set.record(display: 99, at: time(1_005), pixels: pixels[2], unchanged: false)
        precondition(set.aligned(at: time(1_040)) == nil)
        set.record(display: 3, at: time(1_020), pixels: pixels[0], unchanged: false)
        precondition(set.aligned(at: time(1_040)) == nil)
        set.record(display: 3, at: time(1_025), pixels: pixels[2], unchanged: false)
        precondition(set.aligned(at: time(1_040)) == nil)
        set.record(display: 2, at: time(1_030), pixels: nil, unchanged: true)
        let sample = set.aligned(at: time(1_040))!
        precondition(set.hasAllDisplays)
        precondition(sample.skew == time(25) && sample.frames[1].capturedAt == time(800))
        precondition(sample.frames[1].confirmedAt == time(1_030))
        precondition(set.aligned(at: time(1_501)) == nil)
        set.invalidate(display: 2, at: time(1_050))
        precondition(!set.hasAllDisplays)
        set.record(display: 2, at: time(1_045), pixels: pixels[1], unchanged: false)
        precondition(set.aligned(at: time(1_060)) == nil)
        set.record(display: 2, at: time(1_055), pixels: nil, unchanged: true)
        precondition(set.aligned(at: time(1_060)) == nil)
        set.record(display: 2, at: time(1_090), pixels: pixels[1], unchanged: false)
        for id: UInt32 in [1, 2, 3] { set.record(display: id, at: time(1_500), pixels: nil, unchanged: true) }
        precondition(set.aligned(at: time(1_501)) == nil)
        precondition(set.aligned(at: time(1_501), forVideo: true)?.frames[0].capturedAt == time(1_000))
        let wrongScope = DisplayCanvas(displays: [main, portrait], primary: 2)!
        var cursor = LiveDisplayCursor()
        precondition(cursor.admits(1, shared: canvas, current: canvas))
        precondition(cursor.admits(2, shared: canvas, current: swapped))
        precondition(!cursor.admits(nil, shared: canvas, current: canvas))
        precondition(!cursor.admits(4, shared: canvas, current: nil))
        precondition(!cursor.admits(4, shared: canvas, current: wrongScope))
        precondition(!cursor.leftSharedDisplays)
        precondition(!cursor.admits(4, shared: canvas, current: canvas))
        precondition(cursor.leftSharedDisplays)
        func retiredCanvas() -> DisplayCanvas? { preconditionFailure("Retired scope was rechecked") }
        precondition(!cursor.admits(1, shared: canvas, current: retiredCanvas()))
        var nextCursor = LiveDisplayCursor()
        precondition(nextCursor.admits(1, shared: canvas, current: canvas))
        precondition(!set.changeLayout(wrongScope, at: time(1_503)))
        precondition(set.generation == 0)
        precondition(set.changeLayout(swapped, at: time(1_503)))
        precondition(set.generation == 1)
        precondition(set.aligned(at: time(1_506), forVideo: true) == nil)
        set.record(display: 2, at: time(1_505), pixels: nil, unchanged: true)
        set.record(display: 1, at: time(1_502), pixels: nil, unchanged: true)
        set.record(display: 3, at: time(1_510), pixels: nil, unchanged: true)
        precondition(set.aligned(at: time(1_511), forVideo: true) == nil)
        set.record(display: 1, at: time(1_514), pixels: pixels[0], unchanged: false)
        let refocused = set.aligned(at: time(1_520), forVideo: true)!
        precondition(set.canvas.primary == 2 && refocused.skew == time(9))
        precondition(refocused.frames.map(\.capturedAt) == [time(1_090), time(1_514), time(1_025)])

        guard let renderer = DisplayCanvasRenderer() else {
            print("Display canvas geometry and timing passed. Metal device unavailable.")
            return
        }
        let composed = renderer.render(canvas, frames: sample.frames)!.pixels
        precondition(renderer.image(composed)?.width == Int(canvas.size.width))
        verifyTileColors(composed, canvas: canvas, channels: [0, 1, 2], tolerance: 10)
        let next = renderer.render(swapped, frames: refocused.frames)!.pixels
        verifyTileColors(next, canvas: swapped, channels: [1, 0, 2], tolerance: 10)
        let decoded = CanvasCodecCheck.roundTrip(next)
        verifyTileColors(decoded, canvas: swapped, channels: [1, 0, 2], tolerance: 60)
        print("Display canvas geometry, frame alignment, Metal tile colors, and decoded layout passed.")
    }

    private static func verifyTileColors(_ pixels: CVPixelBuffer, canvas: DisplayCanvas, channels: [Int], tolerance: UInt8) {
        CVPixelBufferLockBaseAddress(pixels, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pixels, .readOnly) }
        let base = CVPixelBufferGetBaseAddress(pixels)!.assumingMemoryBound(to: UInt8.self)
        let stride = CVPixelBufferGetBytesPerRow(pixels)
        for (channel, tile) in zip(channels, canvas.tiles) {
            let index = Int(tile.pixels.midY) * stride + Int(tile.pixels.midX) * 4
            for component in 0..<3 {
                precondition(component == channel ? base[index + component] > 255 - tolerance : base[index + component] < tolerance)
            }
        }
    }

    private static func solidTile(_ size: CGSize, channel: Int) -> CVPixelBuffer {
        var buffer: CVPixelBuffer?
        precondition(CVPixelBufferCreate(kCFAllocatorDefault, Int(size.width), Int(size.height),
                                         kCVPixelFormatType_32BGRA, nil, &buffer) == kCVReturnSuccess)
        let pixels = buffer!
        CVPixelBufferLockBaseAddress(pixels, [])
        defer { CVPixelBufferUnlockBaseAddress(pixels, []) }
        let base = CVPixelBufferGetBaseAddress(pixels)!.assumingMemoryBound(to: UInt8.self)
        let stride = CVPixelBufferGetBytesPerRow(pixels)
        for y in 0..<Int(size.height) {
            for x in 0..<Int(size.width) {
                let index = y * stride + x * 4
                for component in 0..<3 { base[index + component] = component == channel ? 255 : 0 }
                base[index + 3] = 255
            }
        }
        return pixels
    }

    private static func verifyLiveReadiness() {
        var frame = CaptureAdmission.pending
        precondition(frame != .allowed)
        precondition(!frame.admits(capturedAt: 42, now: 42))
        frame = .closed
        frame.allow()
        precondition(frame == .closed)
        precondition(!frame.admits(capturedAt: 42, now: 42))
        frame = .pending
        frame.allow()
        precondition(frame == .allowed)
        precondition(frame.admits(capturedAt: 42, now: 500_000_042))
        precondition(!frame.admits(capturedAt: 42, now: 500_000_043))
        precondition(!frame.admits(capturedAt: 42, now: 41))
        precondition(!frame.admits(capturedAt: 0, now: 1))

        var readiness = LiveReadiness()
        precondition(readiness.created("s1", channel: 3) == nil)
        precondition(readiness.opened(4) == nil)
        precondition(readiness.confirmed("s1", channel: 3, modalities: ["text"], turnDetection: "server_vad", policyMatches: true) == nil)
        precondition(readiness.connect() == nil)
        precondition(readiness.opened(3) == .configure(channel: 3))
        precondition(readiness.opened(3) == nil)
        precondition(readiness.confirmed("s1", channel: 4, modalities: ["text"], turnDetection: "server_vad", policyMatches: true) == nil)
        precondition(!readiness.mediaAllowed)
        precondition(readiness.confirmed("s1", channel: 3, modalities: ["text"], turnDetection: "server_vad", policyMatches: true) == .attach)
        precondition(readiness.acceptsData(channel: 3) && !readiness.acceptsData(channel: 4))
        precondition(readiness.closed(4) == nil)
        precondition(readiness.confirmed("s1", channel: 3, modalities: ["text"], turnDetection: "server_vad", policyMatches: true) == nil)
        var changedPolicy = readiness
        precondition(changedPolicy.confirmed("s1", channel: 3, modalities: ["text"], turnDetection: "server_vad", policyMatches: false) == .stop)
        precondition(!changedPolicy.acceptsData(channel: 3))
        precondition(readiness.closed(3) == .stop && !readiness.mediaAllowed)
        precondition(readiness.connect() == nil && readiness.created("s2", channel: 4) == nil)

        var mismatch = LiveReadiness()
        precondition(mismatch.connect() == nil)
        precondition(mismatch.opened(3) == nil)
        precondition(mismatch.created("s1", channel: 3) == .configure(channel: 3))
        precondition(mismatch.confirmed("s2", channel: 3, modalities: ["text"], turnDetection: "server_vad", policyMatches: true) == .stop)
        precondition(!mismatch.mediaAllowed)

        var untrusted = LiveReadiness()
        precondition(untrusted.connect() == nil)
        precondition(untrusted.opened(1) == nil)
        precondition(untrusted.created("s1", channel: 1) == .configure(channel: 1))
        precondition(untrusted.confirmed("s1", channel: 1, modalities: ["text"], turnDetection: "server_vad", policyMatches: false) == .stop)
        precondition(!untrusted.mediaAllowed)
    }
}
