import AppKit
import AudioToolbox
import CoreAudio
import CoreMedia
import CoreVideo
import CryptoKit
import Foundation
import LiveKitWebRTC
import Metal

private struct NotReady: LocalizedError {
    let errorDescription: String?
    init(_ description: String) { errorDescription = description }
}

private final class ReceivedCanvas: NSObject, LKRTCVideoRenderer {
    struct DraftFrame {
        let id: Int
        let ordinal: Int
    }

    private let centers: [CGPoint]
    private let lock = NSLock()
    private var luma: [Int]?
    private var decodedSize: CGSize?
    private var ordinal = 0
    private var decodedGray = false

    init(canvas: DisplayCanvas) {
        centers = canvas.tiles.map { tile in
            CGPoint(x: tile.pixels.midX / canvas.size.width, y: tile.pixels.midY / canvas.size.height)
        }
    }

    var lastContrast: Int? { lock.withLock { luma.map { $0[0] - $0[1] } } }
    var lastSize: CGSize? { lock.withLock { decodedSize } }
    var sawGrayFrame: Bool { lock.withLock { decodedGray } }

    var draftFrame: DraftFrame? {
        lock.withLock {
            guard let luma else { return nil }
            switch (luma[0], luma[1]) {
            case (0...80, 175...255): return DraftFrame(id: 1, ordinal: ordinal)
            case (108...154, 64...108): return DraftFrame(id: 2, ordinal: ordinal)
            default: return nil
            }
        }
    }

    func setSize(_ size: CGSize) {}

    func renderFrame(_ frame: LKRTCVideoFrame?) {
        guard let frame, frame.width > 0, frame.height > 0, frame.rotation.rawValue == 0,
              centers.count == 2 else { return }
        let buffer = frame.buffer.toI420()
        let width = Int(buffer.width)
        let height = Int(buffer.height)
        let stride = Int(buffer.strideY)
        let expectedHeight = Double(width) * 9 / 16
        guard width > 0, height > 0, stride >= width,
              abs(Double(height) - expectedHeight) <= expectedHeight * 0.01 else { return }
        let luma = centers.map { center in
            let x = Int(center.x * CGFloat(width))
            let y = Int(center.y * CGFloat(height))
            return Int(buffer.dataY[y * stride + x])
        }
        lock.withLock {
            self.luma = luma
            decodedSize = CGSize(width: width, height: height)
            ordinal += 1
            if luma.allSatisfy({ (110...150).contains($0) }) { decodedGray = true }
        }
    }
}

private final class MockModelChannel: NSObject, LKRTCDataChannelDelegate {
    private let expectsInk: Bool
    private let expectsPlayback: Bool
    private let expectsLineInk: Bool
    private(set) var updates = 0
    private(set) var configurationMatches = false
    private(set) var clientEvents: [[String: Any]] = []

    init(expectsInk: Bool, expectsPlayback: Bool, expectsLineInk: Bool) {
        self.expectsInk = expectsInk
        self.expectsPlayback = expectsPlayback
        self.expectsLineInk = expectsLineInk
    }

    func dataChannelDidChangeState(_ channel: LKRTCDataChannel) {}

    func dataChannel(_ channel: LKRTCDataChannel, didReceiveMessageWith buffer: LKRTCDataBuffer) {
        guard let message = try? JSONSerialization.jsonObject(with: buffer.data) as? [String: Any] else { return }
        guard message["type"] as? String == "session.update" else {
            DispatchQueue.main.async { self.clientEvents.append(message) }
            return
        }
        let session = message["session"] as? [String: Any]
        let turn = session?["turn_detection"] as? [String: Any]
        let tools = session?["tools"]
        let toolMatches = expectsInk ? LiveInkSuggestion.matchesTools(tools) : tools == nil
        let matches = session?["modalities"] as? [String] == (expectsPlayback ? ["text", "audio"] : ["text"])
            && session?["enable_search"] as? Bool == false
            && toolMatches
            && (!expectsLineInk || session?["instructions"] as? String == LiveLineInk.instructions)
            && turn?["type"] as? String == "server_vad"
        DispatchQueue.main.async {
            self.updates += 1
            self.configurationMatches = matches
        }
    }
}

private final class SilentModelAudio: NSObject, LKRTCAudioDevice {
    let deviceInputSampleRate: Double = 48_000
    let deviceOutputSampleRate: Double = 48_000
    let inputIOBufferDuration: TimeInterval = 0.01
    let outputIOBufferDuration: TimeInterval = 0.01
    let inputNumberOfChannels = 1
    let outputNumberOfChannels = 1
    let inputLatency: TimeInterval = 0
    let outputLatency: TimeInterval = 0
    let isPlayoutInitialized = true
    let isPlaying = false
    let isRecordingInitialized = true
    private var delegate: LKRTCAudioDeviceDelegate?
    private let lock = NSLock()
    private var generation: UUID?

    var isInitialized: Bool { delegate != nil }
    var isRecording: Bool { lock.withLock { generation != nil } }
    func initialize(with delegate: LKRTCAudioDeviceDelegate) -> Bool { self.delegate = delegate; return true }
    func terminateDevice() -> Bool { _ = stopRecording(); delegate = nil; return true }
    func initializePlayout() -> Bool { true }
    func startPlayout() -> Bool { true }
    func stopPlayout() -> Bool { true }
    func initializeRecording() -> Bool { true }

    func startRecording() -> Bool {
        guard let deliver = delegate?.deliverRecordedData else { return false }
        let run = UUID()
        lock.withLock { generation = run }
        Thread.detachNewThread { [self] in
            var pcm = [Int16](repeating: 0, count: 480)
            while lock.withLock({
                guard generation == run else { return false }
                pcm.withUnsafeMutableBytes { samples in
                    var flags: AudioUnitRenderActionFlags = []
                    var time = AudioTimeStamp()
                    var audio = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(
                        mNumberChannels: 1, mDataByteSize: UInt32(samples.count), mData: samples.baseAddress))
                    _ = deliver(&flags, &time, 0, 480, &audio, nil, nil)
                }
                return true
            }) {
                Thread.sleep(forTimeInterval: inputIOBufferDuration)
            }
        }
        return true
    }

    func stopRecording() -> Bool { lock.withLock { generation = nil }; return true }
}

@main enum LivePeerSmoke {
    @MainActor
    static func main() async {
        do {
            if CommandLine.arguments.last == "--test-room-speaker" {
                try await RoomSpeaker.verifyOutput()
                print("Native room speaker rendered the tone, completed playback and refused PCM after stopping.")
                return
            }
            if CommandLine.arguments.last == "--test-live-window" {
                try await run(reserveMicrophone: false, reserveLineInk: true, nativeLineInk: true)
                return
            }
            if CommandLine.arguments.last == "--test-window-rebind" {
                try await run(reserveMicrophone: false, reserveLineInk: true, windowRebind: true)
                return
            }
            if CommandLine.arguments.last == "--test-live-input" {
                guard CGPreflightListenEventAccess(), CGPreflightPostEventAccess() else {
                    FileHandle.standardError.write(Data("The native draft smoke requires existing listen and post permissions.\n".utf8))
                    exit(77)
                }
                _ = NSApplication.shared.setActivationPolicy(.prohibited)
                let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
                try await run(reserveMicrophone: false, draftRoot: root, nativeInput: true)
                return
            }
            let old = ["type": "response.created", "response": ["id": "old"]] as [String: Any]
            var cancellation = LiveResponseCancel()
            _ = cancellation.receive(old, now: 0)
            precondition(cancellation.begin("old", now: 0))
            precondition(cancellation.receive(
                ["type": "response.done", "response": ["id": "old", "status": "cancelled"]],
                now: 1
            ) == .cancelled)
            _ = cancellation.receive(["type": "response.created", "response": ["id": "next"]], now: 1)
            var pending = cancellation
            precondition(pending.begin("next", now: 1))
            precondition(pending.receive(old, now: 1) == .close)
            precondition(cancellation.receive(old, now: 1) == .discard && cancellation.target == nil)
            try await run(reserveMicrophone: false)
            try await run(reserveMicrophone: true)
            try await run(reserveMicrophone: false, reserveInk: true)
            try await run(reserveMicrophone: false, reserveLineInk: true)
            let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
            try await run(reserveMicrophone: false, draftRoot: root)
            try await run(reserveMicrophone: false, reservePlayback: true)
            try await run(reserveMicrophone: true, reservePlayback: true)
            try await run(reserveMicrophone: false, reservePlayback: true, answerAudio: false)
            try await run(reserveMicrophone: false, reservePlayback: true, confirmAudio: false)
        } catch {
            FileHandle.standardError.write(Data("Native Skydive test failed: \(error.localizedDescription)\n".utf8))
            exit(1)
        }
    }

    @MainActor
    private static func run(reserveMicrophone: Bool, reserveInk: Bool = false, reservePlayback: Bool = false,
                            answerAudio: Bool = true, confirmAudio: Bool = true, reserveLineInk: Bool = false,
                            nativeLineInk: Bool = false, windowRebind: Bool = false,
                            draftRoot: URL? = nil, nativeInput: Bool = false) async throws {
        let skydive = LivePeer()
        defer { skydive.close() }
        var ready = false
        var failed = false
        var suggestions: [LiveInkSuggestion] = []
        var cleared = 0
        var followUp: String?
        let lineInk = LiveInkPresentation()
        var linePreview: LiveLineInk.Snapshot? {
            lineInk.reviewSnapshot(at: ProcessInfo.processInfo.systemUptime)
        }
        skydive.ready = { ready = true }
        skydive.failed = { failed = true }
        skydive.text = { followUp = $0 }
        skydive.lineInkUpdated = { lineInk.receiveForReview($0) }
        skydive.ink = { update in
            switch update {
            case .preview(let suggestion, _): suggestions.append(suggestion)
            case .clear: cleared += 1
            }
        }

        let offer = try await skydive.offer(model: "qwen3.8-omni-flash-realtime",
                                            reserveMicrophone: reserveMicrophone, reservePlayback: reservePlayback,
                                            reserveInk: reserveInk,
                                            reserveInkFeedback: reserveInk, reserveLineInk: reserveLineInk)
        let audio = offer.split(whereSeparator: \.isNewline).drop(while: { !$0.hasPrefix("m=audio ") })
        let direction = reservePlayback ? (reserveMicrophone ? "a=sendrecv" : "a=recvonly")
            : (reserveMicrophone ? "a=sendonly" : "a=inactive")
        guard !audio.isEmpty, audio.dropFirst().prefix(while: { !$0.hasPrefix("m=") }).contains(Substring(direction)),
              !skydive.microphoneRunning, !skydive.setMicrophone(true), !skydive.startVoice()
        else { throw NotReady("Local offer audio direction or pre-confirmation microphone state") }
        let syntheticAudio = SilentModelAudio()
        let factory: LKRTCPeerConnectionFactory
        if reservePlayback {
            factory = LKRTCPeerConnectionFactory(encoderFactory: LKRTCDefaultVideoEncoderFactory(),
                                                  decoderFactory: LKRTCDefaultVideoDecoderFactory(), audioDevice: syntheticAudio)
        } else {
            factory = LKRTCPeerConnectionFactory(audioDeviceModuleType: .audioEngine,
                                                  bypassVoiceProcessing: false,
                                                  encoderFactory: LKRTCDefaultVideoEncoderFactory(),
                                                  decoderFactory: LKRTCDefaultVideoDecoderFactory(),
                                                  audioProcessingModule: nil)
            let devicesOff = LKRTCAudioEngineAvailability(isInputAvailable: false, isOutputAvailable: false)
            guard factory.audioDeviceModule.setEngineAvailability(devicesOff) == 0
            else { throw NotReady("Could not disable audio devices on the loopback answerer") }
        }
        let config = LKRTCConfiguration()
        config.sdpSemantics = .unifiedPlan
        let constraints = LKRTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        guard let model = factory.peerConnection(with: config, constraints: constraints, delegate: nil)
        else { throw NotReady("Could not create the loopback answerer") }
        defer { model.close() }

        try await model.setRemoteDescription(LKRTCSessionDescription(type: .offer, sdp: offer))
        if reservePlayback {
            guard let sound = model.transceivers.first(where: { $0.mediaType == .audio })
            else { throw NotReady("Offer did not expose an audio transceiver") }
            var directionError: NSError?
            if answerAudio {
                sound.sender.track = factory.audioTrack(withTrackId: "synthetic-model-audio")
                sound.setDirection(reserveMicrophone ? .sendRecv : .sendOnly, error: &directionError)
            } else {
                sound.setDirection(.inactive, error: &directionError)
            }
            if let directionError { throw directionError }
        }
        let h264 = factory.rtpReceiverCapabilities(forKind: kLKRTCMediaStreamTrackKindVideo).codecs.filter {
            $0.name.caseInsensitiveCompare("H264") == .orderedSame
        }
        guard !h264.isEmpty, let video = model.transceivers.first(where: { $0.mediaType == .video }),
              let events = model.dataChannel(forLabel: "txt", configuration: LKRTCDataChannelConfiguration()),
              let alternate = model.dataChannel(forLabel: "oai-events", configuration: LKRTCDataChannelConfiguration()),
              let track = video.receiver.track as? LKRTCVideoTrack
        else { throw NotReady("Answerer did not expose H.264, the remote video track, and the txt channel") }
        let canvas = try displayCanvas()
        let received = ReceivedCanvas(canvas: canvas)
        track.add(received)
        defer { track.remove(received) }
        try video.setCodecPreferences(h264, error: ())
        let observer = MockModelChannel(expectsInk: reserveInk, expectsPlayback: reservePlayback,
                                        expectsLineInk: reserveLineInk)
        events.delegate = observer
        let answer = try await model.answer(for: constraints)
        try await model.setLocalDescription(answer)
        try await waitUntil("Answerer ICE gathering") { model.iceGatheringState == .complete }
        guard let sdp = model.localDescription?.sdp else { throw NotReady("Answerer returned no local SDP") }
        try await skydive.accept(sdp)
        try await waitUntil("Answerer DataChannels open") { events.readyState == .open && alternate.readyState == .open }
        guard skydive.microphoneNegotiated == reserveMicrophone,
              skydive.playbackNegotiated == (reservePlayback && answerAudio), !skydive.microphoneRunning
        else { throw NotReady("Negotiated audio after SDP (\(direction)): mic=\(skydive.microphoneNegotiated) voice=\(skydive.playbackNegotiated) \(skydive.audioStateSummary)") }

        func send(_ event: [String: Any]) throws {
            let data = try JSONSerialization.data(withJSONObject: event)
            guard events.sendData(LKRTCDataBuffer(data: data, isBinary: false))
            else { throw NotReady("Could not send a loopback model event") }
        }
        let arguments = #"{"from":[0.2,0.5],"to":[0.3,0.7],"label":"Synthetic card"}"#
        func suggest(response: String) throws {
            try send(["type": "response.created", "response": ["id": response]])
            try send([
                "type": "response.function_call_arguments.done", "response_id": response, "item_id": "item_1",
                "call_id": "call_1", "name": "propose_action", "output_index": 0, "arguments": arguments,
            ])
            try send(["type": "response.done", "response": [
                "id": response, "status": "completed", "output": [
                    ["type": "function_call", "status": "completed", "id": "item_1", "call_id": "call_1",
                     "name": "propose_action", "arguments": arguments],
                ],
            ]])
        }
        let sessionID = "skydive-test-session"
        try send(["type": "session.created", "session": ["id": sessionID]])
        try await waitUntil("Exactly one session.update on the txt channel") { observer.updates == 1 }
        guard observer.configurationMatches else { throw NotReady("Unexpected session.update settings") }
        let initial = try composedImage(canvas, shades: [220, 54])
        let changed = try composedImage(canvas, shades: [45, 215])
        for _ in 0..<6 {
            guard !submit(changed, to: skydive) else { throw NotReady("Unconfirmed frame counted as a submission") }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        let beforeConfirmation = await statistics(from: model)
        guard !ready, received.lastContrast == nil,
              !hasMediaPackets(beforeConfirmation, kind: "video")
        else { throw NotReady("Video arrived before matching session.updated") }
        var confirmation: [String: Any] = [
            "id": sessionID, "modalities": reservePlayback && confirmAudio ? ["audio", "text"] : ["text"],
            "turn_detection": ["type": "server_vad"],
        ]
        if reserveInk { confirmation["tools"] = [LiveInkSuggestion.tool] }
        if reserveLineInk { confirmation["instructions"] = LiveLineInk.instructions }
        try send(["type": "session.updated", "session": confirmation])
        if !answerAudio || !confirmAudio {
            try await waitUntil("Refused audio direction or configuration stops the peer") { failed }
            guard !ready, !skydive.startVoice(), !skydive.microphoneRunning, !skydive.playingVoice
            else { throw NotReady("Invalid voice negotiation admitted playback") }
            print("Native playback stayed disabled when audio negotiation was refused.")
            return
        }
        try await waitUntil("Publisher ready after matching session.updated") { ready }
        guard observer.updates == 1, !skydive.microphoneRunning, !skydive.startVoice(), !skydive.audioOutputAvailable
        else { throw NotReady("Unexpected session reconfiguration or microphone start") }

        if windowRebind {
            try await verifyWindowRebind(peer: skydive, receiver: model, received: received, send: send)
            guard observer.updates == 1 else { throw NotReady("Window replacement renegotiated the model session") }
            print("Native Live drained the old crop, decoded the latest replacement on the same H.264 connection, and fenced old Ink.")
            return
        }

        if reserveInk {
            try suggest(response: "early")
            try send(["type": "input_audio_buffer.speech_started"])
            try await waitUntil("Early suggestion processed without being rendered") { cleared == 1 }
            guard suggestions.isEmpty else { throw NotReady("An early proposal bypassed media admission") }
            try send(["type": "input_audio_buffer.speech_stopped"])
        }

        try await sendUntilDecoded(initial, to: skydive, check: { (received.lastContrast ?? 0) > 90 })
        try await sendUntilDecoded(changed, to: skydive, check: { (received.lastContrast ?? 0) < -90 })
        let stats = await statistics(from: model)
        let decodedH264 = stats.values.contains {
            guard $0.type == "inbound-rtp", let count = $0.values["framesDecoded"] as? NSNumber,
                  count.intValue > 0, let codec = $0.values["codecId"] as? String
            else { return false }
            return (stats[codec]?.values["mimeType"] as? String)?.lowercased() == "video/h264"
        }
        guard decodedH264, !skydive.microphoneRunning, reservePlayback || !factory.audioDeviceModule.isEngineRunning,
              !hasMediaPackets(stats, kind: "audio")
        else { throw NotReady("Expected H.264 inbound RTP with both audio engines off and no audio RTP") }
        if let draftRoot {
            let resumePixels = try composedImage(canvas, shades: [140, 90])
            try await verifyDraftActions(in: draftRoot, peer: skydive, observer: observer,
                                         received: received, retiredPixels: changed, resumePixels: resumePixels,
                                         nativeInput: nativeInput, send: send)
            return
        }
        if reservePlayback {
            guard skydive.startVoice(), skydive.playingVoice, !skydive.microphoneRunning
            else { throw NotReady("Approved voice output did not start independently") }
            try await waitUntil("Synthetic model audio reached the native decoder") { await skydive.decodedVoice() }
            guard skydive.audioOutputAvailable, skydive.audioEngineRunning
            else { throw NotReady("Native audio engine did not start output: \(skydive.audioStateSummary)") }
            if #available(macOS 14.2, *) {
                let hardware = try hardwareAudioState()
                guard hardware.output, !hardware.input else { throw NotReady("CoreAudio did not report output-only device I/O") }
            }
            guard !hasMediaPackets(await statistics(from: model), kind: "audio"), !skydive.microphoneRunning
            else { throw NotReady("Output activation started input or sent audio RTP") }
            if !reserveMicrophone {
                guard skydive.muteVoice(), !skydive.playingVoice, !skydive.startVoice(),
                      !skydive.audioOutputAvailable, !skydive.audioEngineRunning
                else { throw NotReady("Mute did not revoke playback for the connection") }
            }
            print("Native voice decoded synthetic audio with inactive capture (\(direction)).")
        }
        if reserveMicrophone {
            let wasPlaying = skydive.playingVoice
            skydive.revokeMicrophone()
            guard !failed, !skydive.microphoneRunning, !skydive.setMicrophone(true),
                  skydive.playingVoice == wasPlaying, skydive.audioOutputAvailable == wasPlaying
            else { throw NotReady("Microphone revocation changed the authorized output or allowed input") }
            try await sendUntilDecoded(initial, to: skydive, check: { (received.lastContrast ?? 0) > 90 })
            try await sendUntilDecoded(changed, to: skydive, check: { (received.lastContrast ?? 0) < -90 })
            print("Native microphone revocation blocked capture and kept authorized video and output.")
        }
        if reserveLineInk {
            skydive.allowInk(true)
            if nativeLineInk {
                try await verifyNativeWindowInk(peer: skydive, received: received,
                                                nextFrame: initial, send: send)
                return
            }
            _ = NSApplication.shared
            let target = CGRect(x: -1648, y: 40, width: 1680, height: 932)
            let display = CGRect(x: -1616, y: 56, width: 1616, height: 916)
            guard let geometry = PictureGeometry(display: display, workArea: display, window: target),
                  let crop = LiveWindowCrop(geometry: geometry, maximumHeight: 1600),
                  received.lastSize == CGSize(width: crop.width, height: crop.height),
                  let device = MTLCreateSystemDefaultDevice(), let renderer = InkMetalRenderer(device: device)
            else { throw NotReady("Could not prepare the mock window crop and Metal overlay") }
            let overlay = InkPanel(renderer: renderer)
            let protected = CGRect(x: -1292, y: 690, width: 8, height: 8)
            func begin(_ id: String) throws {
                try send(["type": "response.created", "response": ["id": id]])
            }
            func lineEvent(_ kind: String, _ response: String, _ field: String, _ text: String) throws {
                try send(["type": kind, "response_id": response, "item_id": "ink-item",
                          "event_id": UUID().uuidString, "output_index": 0, "content_index": 0, field: text])
            }
            let first = "skydive-lines/1\nPEN s1\nPOINT s1 1000 2000 420 0\n"
            let tail = "POINT s1 2000 3000 600 16\nEND s1\n"
            var previewedPending = false
            skydive.lineInkUpdated = { update in
                if case .snapshot(let snapshot) = update, snapshot.response == "pending-ink" {
                    previewedPending = true
                }
                lineInk.receiveForReview(update)
            }
            skydive.invalidateDisplayLayout()
            try begin("pending-ink")
            try await waitUntil("Transition Ink response has started") { skydive.interruptibleResponse == "pending-ink" }
            try await sendUntilDecoded(initial, to: skydive, check: { (received.lastContrast ?? 0) > 90 })
            skydive.allowInk(true)
            try begin("pending-ink")
            try lineEvent("response.text.delta", "pending-ink", "delta", first)
            try send(["type": "response.done", "response": ["id": "pending-ink", "status": "cancelled"]])
            try await waitUntil("Transition Ink terminal has arrived") { skydive.interruptibleResponse == nil }
            guard !previewedPending, linePreview == nil else { throw NotReady("Transition Ink reached the review canvas") }
            try begin("ink-1")
            try lineEvent("response.text.delta", "ink-1", "delta", first)
            try await waitUntil("Stroke updates before response completion") {
                linePreview?.drawing.stroke?.count == 1 && linePreview?.completed == false
            }
            guard let firstPoint = linePreview.flatMap({ crop.project($0.drawing, in: target) }),
                  overlay.prepare(inside: geometry.region, drawing: firstPoint, avoiding: protected)
            else { throw NotReady("First streamed point should fit beside the protected rect") }
            try lineEvent("response.text.delta", "ink-1", "delta", tail)
            try await waitUntil("Whole provisional stroke is available before either terminal") {
                linePreview?.drawing.stroke?.count == 2 && linePreview?.completed == false
            }
            guard let fullStroke = linePreview.flatMap({ crop.project($0.drawing, in: target) }),
                  !overlay.prepare(inside: geometry.region, drawing: fullStroke, avoiding: protected),
                  overlay.prepare(inside: geometry.region, drawing: fullStroke, avoiding: nil)
            else { throw NotReady("Second streamed point must extend the same overlay's footprint") }
            try lineEvent("response.text.done", "ink-1", "text", first + tail)
            try send(["type": "response.done", "response": ["id": "ink-1", "status": "completed", "output": [
                ["id": "ink-item", "type": "message", "role": "assistant",
                 "content": [["type": "text", "text": first + tail]]],
            ]]])
            try await waitUntil("Matching terminal keeps the completed preview") {
                linePreview?.drawing.stroke?.count == 2 && linePreview?.completed == true
            }
            try begin("ink-2")
            try lineEvent("response.text.delta", "ink-2", "delta", first)
            try await waitUntil("Next response opens a new provisional stroke") { linePreview?.response == "ink-2" }
            guard skydive.cancelResponse("ink-2", authorized: { true }), linePreview == nil
            else { throw NotReady("Cancel did not clear provisional Ink") }
            overlay.hide()
            try lineEvent("response.text.delta", "ink-2", "delta", tail)
            try send(["type": "response.done", "response": ["id": "ink-2", "status": "cancelled"]])
            try await waitUntil("Line mode awaited a matching cancel") { !skydive.cancellingResponse }
            guard linePreview == nil, followUp == nil, !failed
            else { throw NotReady("Cancelled stroke or protocol text became visible") }
            let invalid = LKRTCDataBuffer(data: Data([1]), isBinary: true)
            guard events.sendData(invalid) else { throw NotReady("Could not send malformed provider event") }
            try await waitUntil("Malformed selected-channel event stops line mode") { failed }
            print("Native line Ink delivered provisional drawings before the terminal event and cleared on cancellation.")
            return
        } else if !reserveInk {
            func done(_ id: String, status: String = "completed", text: String) throws {
                let content = reservePlayback ? ["type": "audio", "transcript": text] : ["type": "text", "text": text]
                try send(["type": "response.done", "response": [
                    "id": id, "status": status, "output": [
                        ["type": "message", "content": [content]],
                    ],
                ]])
            }
            try send(["type": "response.created", "response": ["id": "old"]])
            try await waitUntil("An active response can be canceled") { skydive.interruptibleResponse == "old" }
            guard !skydive.cancelResponse("stale", authorized: { true }),
                  skydive.cancelResponse("old", authorized: { true }),
                  !skydive.cancelResponse("old", authorized: { true })
            else { throw NotReady("Cancellation target or duplicate was not gated") }
            try await waitUntil("Exactly one cancellation reached the provider") { observer.clientEvents.count == 1 }
            guard observer.clientEvents[0]["type"] as? String == "response.cancel",
                  observer.clientEvents[0]["response_id"] == nil,
                  skydive.cancellingResponse, !skydive.playingVoice, !skydive.startVoice(),
                  !skydive.audioOutputAvailable, !skydive.audioEngineRunning, !skydive.setMicrophone(true)
            else { throw NotReady("Unexpected cancellation payload or state") }
            if reservePlayback, #available(macOS 14.2, *) {
                try await waitUntil("CoreAudio input and output shut down") {
                    guard let hardware = try? hardwareAudioState() else { return false }
                    return !hardware.output && !hardware.input
                }
            }
            let foreignError = Data(#"{"type":"error","error":{"code":"fixture_non_selected"}}"#.utf8)
            guard alternate.sendData(LKRTCDataBuffer(data: foreignError, isBinary: false))
            else { throw NotReady("Could not send on alternate channel") }
            try done("old", status: "cancelled", text: "Must not display")
            try await waitUntil("Matching terminal settled cancellation") { !skydive.cancellingResponse }
            try done("old", text: "Late canceled response")
            try send(["type": "response.created", "response": ["id": "new"]])
            try await waitUntil("Another response is separately observed") { skydive.interruptibleResponse == "new" }
            guard followUp == nil, !failed, !skydive.startVoice()
            else { throw NotReady("Canceled content or the alternate channel affected the preview") }
            guard !skydive.cancelResponse("old", authorized: { true })
            else { throw NotReady("A stale target canceled another response") }
            try done("new", text: "Current response")
            try await waitUntil("Current response was displayed") { followUp == "Current response" }
            print("Native response cancellation accepted one request, discarded late text, and kept the connection for the next response.")
            if !reserveMicrophone && !reservePlayback {
                var previews: [String] = []
                skydive.text = { previews.append($0) }
                try send(["type": "response.created", "response": ["id": "old-layout"]])
                try await waitUntil("Old-layout response is active") { skydive.interruptibleResponse == "old-layout" }
                skydive.invalidateDisplayLayout()
                try await sendUntilDecoded(initial, to: skydive, check: { (received.lastContrast ?? 0) > 90 })
                try done("old-layout", text: "Stale layout")
                try await waitUntil("Old-layout terminal was processed") { skydive.interruptibleResponse == nil }
                skydive.invalidateDisplayLayout()
                try send(["type": "response.created", "response": ["id": "pending-layout"]])
                try await waitUntil("Transition response is active") { skydive.interruptibleResponse == "pending-layout" }
                try await sendUntilDecoded(changed, to: skydive, check: { (received.lastContrast ?? 0) < -90 })
                try done("pending-layout", text: "Transitional layout")
                try done("unknown-layout", text: "Unpaired terminal")
                try send(["type": "response.created", "response": ["id": "current-layout"]])
                try done("current-layout", text: "Current layout")
                try await waitUntil("Current layout text arrived") { previews.last == "Current layout" }
                guard previews == ["Current layout"] else { throw NotReady("Old or unpaired preview crossed the layout switch") }
                print("Native direct text preview rejected prior, transitional and unpaired responses across layout changes.")
            }
            if !reserveMicrophone {
                try send(["type": "response.created", "response": ["id": "unconfirmed"]])
                try await waitUntil("Active response for the timeout test") { skydive.interruptibleResponse == "unconfirmed" }
                guard skydive.cancelResponse("unconfirmed", authorized: { true })
                else { throw NotReady("Could not start timeout test") }
                try await waitUntil("Unconfirmed cancellation closed the peer") { failed }
            }
        }
        if reserveInk {
            skydive.invalidateDisplayLayout()
            try send(["type": "response.created", "response": ["id": "pending-tool"]])
            try await waitUntil("Transition function response has started") { skydive.interruptibleResponse == "pending-tool" }
            try await sendUntilDecoded(initial, to: skydive, check: { (received.lastContrast ?? 0) > 90 })
            skydive.allowInk(true)
            try suggest(response: "pending-tool")
            try await waitUntil("Transition function terminal has arrived") { skydive.interruptibleResponse == nil }
            guard suggestions.isEmpty, observer.clientEvents.isEmpty
            else { throw NotReady("Transition function proposal reached Ink feedback") }
            try await sendUntilDecoded(changed, to: skydive, check: { (received.lastContrast ?? 0) < -90 })
            skydive.allowInk(true)
            try suggest(response: "valid")
            try await waitUntil("Received one matching synthetic suggestion") { suggestions.count == 1 }
            guard suggestions[0] == LiveInkSuggestion(arguments: arguments)
            else { throw NotReady("The decoded advisory coordinates did not match") }
            skydive.stageInkFeedback(callId: "call_1")
            try await waitUntil("The native client sends one preview-only result") {
                skydive.pollInkFeedback { true }
                return observer.clientEvents.count == 1
            }
            let receipt = observer.clientEvents[0]
            guard receipt["type"] as? String == "conversation.item.create",
                  let item = receipt["item"] as? [String: Any],
                  let itemId = item["id"] as? String, item["call_id"] as? String == "call_1",
                  item["output"] as? String == #"{"status":"preview_only","desktop_rendered":false}"#
            else { throw NotReady("The preview result must contain only the fixed receipt and identifiers") }
            skydive.pollInkFeedback { true }
            try await Task.sleep(nanoseconds: 100_000_000)
            guard observer.clientEvents.count == 1 else { throw NotReady("Continuation sent before acknowledgement") }
            for _ in 0..<2 {
                try send(["type": "conversation.item.created", "item": [
                    "id": itemId, "type": "function_call_output", "call_id": "call_1",
                ]])
            }
            try await waitUntil("A matching echo permits one continuation") {
                skydive.pollInkFeedback { true }
                return observer.clientEvents.count == 2
            }
            guard observer.clientEvents[1]["type"] as? String == "response.create"
            else { throw NotReady("The second event must request one follow-up") }
            try send(["type": "response.created", "response": ["id": "follow_up"]])
            try send(["type": "response.done", "response": [
                "id": "follow_up", "status": "completed", "output": [
                    ["type": "message", "content": [["type": "text", "text": "Review the local suggestion."]]],
                ],
            ]])
            try await waitUntil("Follow-up text arrived without another Ink proposal") {
                followUp == "Review the local suggestion."
            }
            try suggest(response: "valid")
            let beforeSpeech = cleared
            try send(["type": "input_audio_buffer.speech_started"])
            try await waitUntil("Next speech turn clears the previous suggestion") { cleared == beforeSpeech + 1 }
            guard suggestions.count == 1 else { throw NotReady("Replayed function proposal was accepted") }
            confirmation["tools"] = []
            try send(["type": "session.updated", "session": confirmation])
            try await waitUntil("An altered tool policy stops the accepted peer") { failed }
            print("Native Ink sent one preview-only receipt and one follow-up after exact echo. Early, replayed and policy-drift events were rejected.")
        }
        print("Native H.264 decoded both canvas updates after confirmation. Audio SDP is \(direction) and capture stayed off.")
        if !reserveInk {
            guard skydive.close(), skydive.close(), !skydive.microphoneRunning, !skydive.audioOutputAvailable,
                  !skydive.setMicrophone(true),
                  (try? await skydive.offer(model: "qwen3.8-omni-flash-realtime")) == nil
            else { throw NotReady("Closed publisher accepted microphone or signaling") }
            let afterClose = try composedImage(canvas, shades: [200, 20])
            for _ in 0..<8 {
                guard !submit(afterClose, to: skydive) else { throw NotReady("Closed peer counted a submission") }
                try await Task.sleep(nanoseconds: 50_000_000)
            }
            guard (received.lastContrast ?? 0) < -90
            else { throw NotReady("Received video from the closed publisher") }
            print("Closed native publisher refused subsequent video, microphone, and Offer.")
        }
    }

    @MainActor
    private static func verifyNativeWindowInk(peer: LivePeer, received: ReceivedCanvas, nextFrame: CVPixelBuffer,
                                              send: ([String: Any]) throws -> Void) async throws {
        let app = NSApplication.shared
        _ = app.setActivationPolicy(.accessory)
        guard let screen = NSScreen.main, let device = MTLCreateSystemDefaultDevice(),
              let renderer = InkMetalRenderer(device: device), (received.lastContrast ?? 0) < -90
        else { throw NotReady("The window loopback needs a screen, Metal and the decoded fixture pattern") }
        let work = screen.visibleFrame
        let frame = CGRect(x: floor(work.midX - 408), y: floor(work.midY - 233), width: 816, height: 466)
        guard work.contains(frame) else { throw NotReady("The fixture crop does not fit on this screen") }
        let targetWindow = NSPanel(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel],
                                   backing: .buffered, defer: false)
        targetWindow.isOpaque = false
        targetWindow.backgroundColor = .clear
        targetWindow.hasShadow = false
        targetWindow.ignoresMouseEvents = true
        targetWindow.sharingType = .none
        targetWindow.orderFrontRegardless()
        defer { targetWindow.close() }
        guard targetWindow.isVisible, let anchor = ownedInkAnchor(for: targetWindow),
              let onScreen = targetWindow.screen,
              let display = (onScreen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value,
              let picture = PictureGeometry(display: onScreen.frame, workArea: onScreen.visibleFrame,
                                            window: targetWindow.frame),
              let crop = LiveWindowCrop(geometry: picture, maximumHeight: 1600),
              let shifted = PictureGeometry(display: onScreen.frame, workArea: onScreen.visibleFrame,
                                            window: frame.offsetBy(dx: 6, dy: 0)),
              let wrongCrop = LiveWindowCrop(geometry: shifted, maximumHeight: 1600),
              wrongCrop.width == crop.width, wrongCrop.height == crop.height, wrongCrop != crop,
              received.lastSize == CGSize(width: crop.width, height: crop.height)
        else { throw NotReady("The synthetic decode does not match the verified fixture crop") }

        let source = LiveFrameSource.fixture(crop: crop)
        let otherSource = LiveFrameSource.fixture(crop: crop)
        func fixtureTarget(_ geometry: PictureGeometry) -> PictureTarget {
            .init(window: .init(id: anchor.window, pid: anchor.pid, frame: geometry.window, quartzFrame: geometry.window),
                  display: display, processStartedAt: anchor.processStartedAt,
                  geometry: geometry, scale: onScreen.backingScaleFactor)
        }
        let session = LiveSession(fixturePeer: peer, source: source, anchor: anchor, target: fixtureTarget(picture))
        defer {
            peer.lineInkUpdated = nil
            session.close()
        }

        func currentTarget(binding: UUID) -> LiveWindowInk.Target? {
            guard targetWindow.isVisible, let current = ownedInkAnchor(for: targetWindow),
                  let screen = targetWindow.screen, screen === onScreen
            else { return nil }
            return .init(anchor: current, observation: binding, frame: targetWindow.frame,
                         approvedArea: screen.visibleFrame, captureExcluded: true)
        }
        var grant: (response: String, binding: UUID, attached: Bool)?
        var native: NSPanel? { session.nativeInkWindowForTest }
        var displayed: LiveLineInk.Snapshot?
        var keptScope = false
        peer.lineInkUpdated = { update in
            guard let current = grant else { return }
            switch update {
            case .clear:
                session.receiveLineInk(.clear, windowBinding: current.attached ? current.binding : nil)
                displayed = nil
            case .snapshot(let snapshot):
                guard snapshot.response == current.response else { return }
                if !current.attached {
                    @MainActor func attach(_ expectedSource: LiveFrameSource, _ captureCrop: LiveWindowCrop,
                                           _ captureAnchor: InkAnchor, _ allowed: Bool) -> Bool {
                        session.attachVerifiedWindowInk(source: expectedSource, renderer: renderer, crop: captureCrop,
                                                        anchor: captureAnchor, observation: current.binding, snapshot: snapshot,
                                                        authorized: { allowed },
                                                        resolveTarget: { currentTarget(binding: current.binding) })
                    }
                    let staleAnchor = InkAnchor(window: anchor.window, pid: anchor.pid,
                                                processStartedAt: anchor.processStartedAt.addingTimeInterval(-1))
                    keptScope = !attach(otherSource, crop, anchor, true) && !attach(source, wrongCrop, anchor, true)
                        && !attach(source, crop, staleAnchor, true) && !attach(source, crop, anchor, false)
                    guard keptScope, attach(source, crop, anchor, true) else { return }
                    grant?.attached = true
                }
                if session.receiveLineInk(update, windowBinding: current.binding) {
                    displayed = snapshot
                }
            }
        }
        func begin(_ response: String) throws -> UUID {
            let binding = UUID()
            grant = (response, binding, false)
            try send(["type": "response.created", "response": ["id": response]])
            return binding
        }
        func delta(_ response: String, _ text: String) throws {
            try send(["type": "response.text.delta", "response_id": response, "item_id": "window-ink",
                      "output_index": 0, "content_index": 0, "event_id": UUID().uuidString, "delta": text])
        }
        let start = "skydive-lines/1\nPEN s1\nPOINT s1 1200 2400 420 0\n"
        let tail = "POINT s1 4800 6100 700 16\nEND s1\n"
        let oldBinding = try begin("window-1")
        try delta("window-1", start)
        try await waitUntil("First DataChannel stroke did not reach the visible native overlay") {
            keptScope && native?.isVisible == true && displayed?.drawing.stroke?.count == 1
        }
        guard let firstPanel = native, !firstPanel.isKeyWindow
        else { throw NotReady("The overlay took focus") }
        let initialBounds = firstPanel.frame
        let initialOrigin = targetWindow.frame.origin
        let translated = targetWindow.frame.offsetBy(dx: 12, dy: 0)
        guard work.contains(translated) else { throw NotReady("The translated fixture crop does not fit") }
        targetWindow.setFrameOrigin(translated.origin)
        guard targetWindow.frame.origin != initialOrigin else { throw NotReady("The fixture window did not move") }
        try await waitUntil("The overlay did not track a native translation during a DataChannel gap") {
            native === firstPanel && firstPanel.frame == initialBounds.offsetBy(
                dx: targetWindow.frame.minX - initialOrigin.x, dy: targetWindow.frame.minY - initialOrigin.y
            ) && displayed?.drawing.stroke?.count == 1
        }
        let firstBounds = firstPanel.frame
        try delta("window-1", tail)
        try await waitUntil("Second point did not extend the same native panel before terminal") {
            native === firstPanel && firstPanel.frame.width > firstBounds.width
                && displayed?.drawing.stroke?.count == 2 && displayed?.completed == false
        }
        guard let retiredSnapshot = displayed else { throw NotReady("Missing first overlay snapshot") }
        session.cancelResponse("window-1", authorized: { true })
        guard session.cancellingResponse, !firstPanel.isVisible, displayed == nil
        else { throw NotReady("Local cancel did not hide the native overlay before acknowledgement") }
        try send(["type": "response.done", "response": ["id": "window-1", "status": "cancelled"]])
        try await waitUntil("The mock cancel was not acknowledged") { !peer.cancellingResponse }
        guard !session.receiveLineInk(.snapshot(retiredSnapshot))
        else { throw NotReady("A retired bound response fell back to the review canvas") }
        let reviewOnly = LiveLineInk.Snapshot(response: "review-only", drawing: retiredSnapshot.drawing,
                                              completed: false, expiresAt: ProcessInfo.processInfo.systemUptime + 15)
        guard session.receiveLineInk(.snapshot(reviewOnly)), session.lineInkPreview == reviewOnly, native == nil
        else { throw NotReady("Clearing the native binding did not restore the separate review path") }
        try await sendUntilDecoded(nextFrame, to: peer, check: { (received.lastContrast ?? 0) > 90 })

        let freshBinding = try begin("window-2")
        try delta("window-2", start)
        try await waitUntil("The fresh response did not create a separate panel") {
            native !== firstPanel && native?.isVisible == true && displayed?.response == "window-2"
        }
        guard let fresh = displayed, let secondPanel = native, !session.receiveLineInk(.snapshot(fresh))
        else { throw NotReady("An unbound update changed presentation during a verified overlay") }
        guard !session.attachVerifiedWindowInk(source: source, renderer: renderer, crop: crop, anchor: anchor, observation: UUID(),
                                               snapshot: retiredSnapshot, authorized: { true }, resolveTarget: { nil })
        else { throw NotReady("A retired response acquired a fresh window binding") }
        session.receiveLineInk(.clear, windowBinding: oldBinding)
        try delta("window-1", tail)
        try send(["type": "response.done", "response": ["id": "window-1", "status": "completed"]])
        try delta("window-2", tail)
        try await waitUntil("Late events damaged the new overlay or restored the retired one") {
            displayed?.response == "window-2" && displayed?.drawing.stroke?.count == 2
                && native?.isVisible == true && !firstPanel.isVisible
        }
        guard session.lineInkPreview == nil
        else { throw NotReady("A verified overlay update leaked into the separate review") }
        guard let moved = PictureGeometry(display: onScreen.frame, workArea: work, window: targetWindow.frame),
              moved.isTranslation(of: picture)
        else { throw NotReady("The fixture's translated window changed the approved crop") }
        session.updateWindowTarget(fixtureTarget(moved))
        session.cancelResponse("window-2", authorized: { true })
        guard !source.isAdmitting, !secondPanel.isVisible, !session.canReviewLineInk,
              session.interruptibleResponse == nil, !session.cancellingResponse,
              session.status == "Following shared window · Mic off",
              await source.stop().value
        else { throw NotReady("Moving to the new crop did not retire capture and feedback before rebinding") }
        guard let latest = displayed, !session.receiveLineInk(.snapshot(latest), windowBinding: freshBinding),
              !session.attachVerifiedWindowInk(source: source, renderer: renderer, crop: crop, anchor: anchor, observation: UUID(),
                                               snapshot: latest, authorized: { true }, resolveTarget: { nil })
        else { throw NotReady("A retired capture accepted another Ink update or registration") }
        print("Native Live host tracked bound Ink over WebRTC and retired the old capture and feedback on crop change.")
    }

    @MainActor
    private static func verifyWindowRebind(peer: LivePeer, receiver: LKRTCPeerConnection, received: ReceivedCanvas,
                                           send: ([String: Any]) throws -> Void) async throws {
        let screen = CGRect(x: 0, y: 0, width: 1200, height: 800)
        let original = CGRect(x: 300, y: 300, width: 336, height: 196)
        let launched = Date(timeIntervalSinceReferenceDate: 1)
        func target(dx: CGFloat) -> PictureTarget {
            let window = original.offsetBy(dx: dx, dy: 0)
            return .init(window: .init(id: 1, pid: getpid(), frame: window, quartzFrame: window),
                         display: 1, processStartedAt: launched,
                         geometry: PictureGeometry(display: screen, workArea: screen, window: window)!, scale: 1)
        }
        var current = target(dx: 0)
        var observedMove: PictureTarget?
        let initial = try syntheticWindowFrame(left: 30, right: 220)
        let replacement = try syntheticWindowFrame(left: 220, right: 30)
        let retired = try syntheticWindowFrame(left: 130, right: 130)
        let session = LiveSession(fixturePeer: peer)
        let stop = AsyncStream<Bool>.makeStream(bufferingPolicy: .bufferingNewest(1))
        var oldStopStarted = false
        var oldStopConfirmed = false
        var staleInkShown = false
        var starts: [(source: LiveFrameSource, target: PictureTarget)] = []
        peer.lineInkUpdated = { [weak session] update in
            guard session?.receiveLineInk(update) == true else { return }
            if oldStopStarted, case .snapshot(let snapshot) = update, snapshot.response == "before-rebind" {
                staleInkShown = true
            }
        }
        let capture = Task { @MainActor in
            try await session.shareWindowForTest(resolve: {
                if let move = observedMove {
                    observedMove = nil
                    return move
                }
                return current
            }) { source, approved, height, waiting, authorized in
                let first = starts.isEmpty
                guard authorized(), waiting != first,
                      first || (oldStopConfirmed && starts.count == 1),
                      let crop = LiveWindowCrop(geometry: approved.geometry, maximumHeight: height),
                      crop.accepts(initial), crop.accepts(replacement), crop.accepts(retired),
                      source.startFixture(crop: crop, stop: first ? {
                          oldStopStarted = true
                          var receipts = stop.stream.makeAsyncIterator()
                          oldStopConfirmed = await receipts.next() == true
                          return oldStopConfirmed
                      } : nil)
                else { throw NotReady("The window start escaped its verified crop or old stop barrier") }
                starts.append((source, approved))
                return true
            }
        }
        defer {
            stop.continuation.finish()
            session.close()
            peer.lineInkUpdated = nil
        }

        func label(_ response: String, body: String) throws {
            try send(["type": "response.text.delta", "response_id": response, "item_id": "window-ink",
                      "output_index": 0, "content_index": 0, "event_id": UUID().uuidString, "delta": body])
        }
        try await waitUntil("The initial crop did not start") { starts.count == 1 }
        let old = starts[0].source
        try await waitUntil("The initial crop did not decode") {
            if (received.lastContrast ?? 0) < -90 { return true }
            old.sendFixture(initial)
            return false
        }
        try send(["type": "response.created", "response": ["id": "before-rebind"]])
        try label("before-rebind", body: "skydive-lines/1\nLABEL 2000 1500 \"Old crop\"\n")
        try await waitUntil("Initial response did not reach the review through the selected channel") {
            session.lineInkPreview?.response == "before-rebind"
        }

        observedMove = target(dx: 60)
        old.sendFixture(retired)
        try await waitUntil("The old capture did not begin stopping") { oldStopStarted }
        guard session.sharing, session.status == "Following shared window · Mic off"
        else { throw NotReady("The capture loop lost the translation seen during frame admission") }
        current = target(dx: 105)
        try label("before-rebind", body: "ARROW 2000 2500 5000 7000\n")
        for _ in 0..<8 {
            old.sendFixture(retired)
            try await Task.sleep(for: .milliseconds(50))
            guard starts.count == 1, !old.isAdmitting, session.lineInkPreview == nil,
                  !received.sawGrayFrame, (received.lastContrast ?? 0) < -90
            else { throw NotReady("A retired frame or Ink escaped while the old source was draining") }
        }
        stop.continuation.yield(true)
        stop.continuation.finish()
        try await waitUntil("The replacement did not start after teardown") { starts.count == 2 }
        guard starts[1].target.geometry.window == current.geometry.window
        else { throw NotReady("The replacement reused the position that was superseded during teardown") }
        try await waitUntil("Replacement pixels did not reach the original receiver") {
            if (received.lastContrast ?? 0) > 90 { return true }
            starts[1].source.sendFixture(replacement)
            return false
        }
        old.sendFixture(retired)
        try label("before-rebind", body: "BOX 2000 2500 5000 7000\n")
        try send(["type": "response.done", "response": ["id": "before-rebind", "status": "completed"]])
        try send(["type": "response.created", "response": ["id": "after-rebind"]])
        try label("after-rebind", body: "skydive-lines/1\nLABEL 2000 1500 \"New crop\"\n")
        try await waitUntil("Fresh Ink did not reach the replacement layout") {
            session.lineInkPreview?.response == "after-rebind"
        }
        let stats = await statistics(from: receiver)
        guard stats.values.contains(where: {
            guard $0.type == "inbound-rtp", let count = $0.values["framesDecoded"] as? NSNumber,
                  count.intValue > 0, let codec = $0.values["codecId"] as? String else { return false }
            return (stats[codec]?.values["mimeType"] as? String)?.lowercased() == "video/h264"
        }) else { throw NotReady("Replacement frames did not keep the native H.264 connection") }
        guard !staleInkShown, !received.sawGrayFrame, session.lineInkPreview?.drawing.box == nil,
              starts.count == 2, received.lastSize == CGSize(width: 640, height: 360)
        else { throw NotReady("A retired frame or Ink reached the replacement layout") }
        guard await session.close().value else { throw NotReady("Replacement capture did not stop") }
        try await capture.value
    }

    private static func syntheticWindowFrame(left: Int32, right: Int32) throws -> CVPixelBuffer {
        let width = 640
        let height = 360
        var buffer: CVPixelBuffer?
        let attributes = [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary
        guard CVPixelBufferCreate(kCFAllocatorDefault, width, height, LiveWindowCrop.pixelFormat,
                                  attributes, &buffer) == kCVReturnSuccess, let buffer,
              CVPixelBufferLockBaseAddress(buffer, []) == kCVReturnSuccess
        else { throw NotReady("Could not allocate synthetic NV12 pixels") }
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        guard let luma = CVPixelBufferGetBaseAddressOfPlane(buffer, 0),
              let chroma = CVPixelBufferGetBaseAddressOfPlane(buffer, 1)
        else { throw NotReady("Synthetic window frame has no NV12 planes") }
        let stride = CVPixelBufferGetBytesPerRowOfPlane(buffer, 0)
        for y in 0..<height {
            let row = luma.advanced(by: y * stride)
            memset(row, left, width / 2)
            memset(row.advanced(by: width / 2), right, width / 2)
        }
        memset(chroma, 128, CVPixelBufferGetBytesPerRowOfPlane(buffer, 1) * CVPixelBufferGetHeightOfPlane(buffer, 1))
        return buffer
    }

    private static func displayCanvas() throws -> DisplayCanvas {
        let landscape = DisplayCanvas.Display(id: 1, frame: CGRect(x: 0, y: 0, width: 800, height: 450),
                                              scale: 2, rotation: 0)
        let portrait = DisplayCanvas.Display(id: 2, frame: CGRect(x: -300, y: 0, width: 300, height: 500),
                                             scale: 1, rotation: 90)
        guard let canvas = DisplayCanvas(displays: [landscape, portrait], primary: 2)
        else { throw NotReady("Could not lay out the synthetic displays") }
        return canvas
    }

    private static func composedImage(_ canvas: DisplayCanvas, shades: [UInt32]) throws -> CVPixelBuffer {
        guard let renderer = DisplayCanvasRenderer()
        else { throw NotReady("Could not create the Metal canvas renderer") }
        let frames = try canvas.tiles.enumerated().map { index, tile in
            let size = canvas.captureSize(for: tile.display)
            var buffer: CVPixelBuffer?
            guard CVPixelBufferCreate(kCFAllocatorDefault, Int(size.width), Int(size.height),
                                      kCVPixelFormatType_32BGRA, nil, &buffer) == kCVReturnSuccess, let buffer
            else { throw NotReady("Could not allocate a synthetic display buffer") }
            guard CVPixelBufferLockBaseAddress(buffer, []) == kCVReturnSuccess
            else { throw NotReady("Could not access the synthetic display buffer") }
            defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
            guard let base = CVPixelBufferGetBaseAddress(buffer)?.assumingMemoryBound(to: UInt32.self)
            else { throw NotReady("Could not access the synthetic display pixels") }
            let opaqueGray = 0xff000000 | shades[index] * 0x010101
            let stride = CVPixelBufferGetBytesPerRow(buffer) / MemoryLayout<UInt32>.stride
            for y in 0..<Int(size.height) {
                base.advanced(by: y * stride).update(repeating: opaqueGray, count: Int(size.width))
            }
            return DisplayFrameSet.Frame(pixels: buffer, capturedAt: .zero, confirmedAt: .zero)
        }
        guard let rendered = renderer.render(canvas, frames: frames)
        else { throw NotReady("Could not compose the two synthetic displays") }
        return rendered.pixels
    }

    @MainActor
    private static func verifyDraftActions(in root: URL, peer: LivePeer, observer: MockModelChannel,
                                           received: ReceivedCanvas, retiredPixels: CVPixelBuffer, resumePixels: CVPixelBuffer,
                                           nativeInput: Bool, send: ([String: Any]) throws -> Void) async throws {
        let response = "draft-response"
        let item = "draft-item"
        let observation = UUID().uuidString.lowercased()
        let batchID = UUID().uuidString.lowercased()
        let firstID = UUID()
        let secondID = UUID()
        let controlEpoch = 7
        let initial = "Draft: "
        let firstText = "会议纪要"
        let firstLine = "TYPE e12 \"\(firstText)\""
        let suffix = " 已复核"
        let secondLine = "TYPE e12 \"\(suffix)\""
        var prefix = LiveDraftPrefixFixture(responseID: response, itemID: item, observation: observation)
        var inbound = 0
        var invalid = false
        var ready: LocalAction?
        var receiptAck: [String: Any]?
        var resumeAck: [String: Any]?
        let editor = NSTextView()
        editor.string = initial
        editor.setSelectedRange(NSRange(location: initial.utf16.count, length: 0))
        peer.draftFixtureEvents = { event in
            inbound += 1
            switch event["type"] as? String {
            case "action.receipts.ack": receiptAck = event; return
            case "action.resume.ack": resumeAck = event; return
            default: break
            }
            let responseObject = event["response"] as? [String: Any]
            let eventResponseID = (event["response_id"] as? String) ?? (responseObject?["id"] as? String)
            if prefix.responseID != response && eventResponseID == response { return }
            do {
                if let action = try prefix.receive(event, now: ProcessInfo.processInfo.systemUptime) {
                    guard ready == nil else { throw NotReady("Overlapping sealed draft segments") }
                    ready = action
                }
            } catch {
                invalid = true
                prefix.revoke()
            }
        }
        defer { peer.draftFixtureEvents = nil }

        func deliver(_ event: [String: Any]) async throws {
            let before = inbound
            try send(event)
            try await waitUntil("Draft event was processed on the selected DataChannel") { inbound > before }
            guard !invalid else { throw NotReady("Invalid scoped draft stream") }
        }
        func delta(_ text: String) -> [String: Any] {
            ["type": "response.text.delta", "response_id": prefix.responseID, "item_id": prefix.itemID, "output_index": 0,
             "content_index": 0, "event_id": UUID().uuidString, "delta": text]
        }
        func seal(_ line: String, _ id: UUID, _ sequence: Int) -> [String: Any] {
            ["type": "skydive.fixture.segment.committed", "response_id": prefix.responseID, "item_id": prefix.itemID,
             "observation_ref": prefix.observation, "line": line, "command_id": id.uuidString, "sequence": sequence]
        }
        func store() -> SkydiveTaskStore {
            SkydiveTaskStore(workspace: "direct-draft-fixture", label: "Test draft",
                             directory: root.appendingPathComponent("direct-draft"),
                             testKey: SymmetricKey(data: Data(repeating: 21, count: 32)))
        }
        func feedback(_ type: String, task: SkydiveTask, _ fields: [String: Any]) -> [String: Any] {
            fields.merging(["type": type, "sessionEpoch": 1, "batchId": batchID, "taskRevision": task.revision]) { _, scope in scope }
        }
        func matches(_ actual: [String: Any]?, _ expected: [String: Any]) -> Bool {
            guard let actual, let bytes = try? JSONSerialization.data(withJSONObject: actual, options: .sortedKeys),
                  let expectedBytes = try? JSONSerialization.data(withJSONObject: expected, options: .sortedKeys)
            else { return false }
            return bytes == expectedBytes
        }
        func arm(_ revoke: @escaping (LocalInputMonitor.Reason) -> Void) throws -> LocalInputMonitor? {
            guard nativeInput else { return nil }
            guard let monitor = LocalInputMonitor(fixtureInputCount: { 0 }, onRevoke: revoke)
            else { throw NotReady("Could not install native input arbitration for the fixture draft") }
            return monitor
        }
        func edit(_ action: LocalAction, in batch: LocalActionBatch, after expected: String,
                  anchoredTo frameID: Int, monitor: LocalInputMonitor?) async throws -> ActionReceipt? {
            let responseID = prefix.responseID
            guard try await batch.enqueue(action) else { throw NotReady("Could not queue the scoped draft segment") }
            return try await batch.dispatch(isCurrent: {
                !invalid && prefix.isCurrent(at: ProcessInfo.processInfo.systemUptime)
                    && prefix.responseID == responseID && peer.interruptibleResponse == responseID
                    && received.draftFrame?.id == frameID && editor.string == expected
                    && editor.selectedRange() == NSRange(location: expected.utf16.count, length: 0)
                    && (monitor?.permitsDispatch() ?? true)
            }, apply: { text in
                editor.insertText(text, replacementRange: editor.selectedRange())
                return editor.string == expected + text ? .observed : .uncertain
            })
        }

        let profile = ["protocol": "skydive-lines/1", "response_id": response, "item_id": item, "observation_ref": observation]
        guard peer.sendDraftFixtureFeedback(profile.merging(["type": "skydive.fixture.draft.open"]) { _, type in type })
        else { throw NotReady("Could not open the decoded test observation") }
        try await waitUntil("Mock received the fixture observation") {
            observer.clientEvents.contains { $0["type"] as? String == "skydive.fixture.draft.open"
                && $0["observation_ref"] as? String == observation }
        }
        try await deliver(profile.merging(["type": "skydive.fixture.draft.ready"]) { _, type in type })

        func editAndRevoke() async throws -> (SkydiveTask, ReceivedCanvas.DraftFrame) {
            let db = store()
            let task = try await db.begin(.live)
            let batch = LocalActionBatch(store: db, task: task)
            var revokedAt: Int64?
            var inputReason: LocalInputMonitor.Reason?
            let revoke: (LocalInputMonitor.Reason) -> Void = { reason in
                inputReason = reason
                revokedAt = batch.revoke()
                prefix.revoke()
                ready = nil
            }
            let monitor = try arm(revoke)
            defer { monitor?.close() }
            try await deliver(["type": "response.created", "response": ["id": response]])
            try await deliver(delta("skydive-lines/1\nTYPE e12 \"会议"))
            guard ready == nil, editor.string == initial else { throw NotReady("Partial line executed") }
            let tail = delta("纪要\"\n")
            try await deliver(tail)
            try await deliver(tail)
            guard ready == nil, editor.string == initial else { throw NotReady("Unsealed line executed") }
            let firstCommit = seal(firstLine, firstID, 1)
            for (field, wrong) in [("observation_ref", "other-frame"), ("line", secondLine)] {
                var rejected = prefix
                var invalidCommit = firstCommit
                invalidCommit[field] = wrong
                do {
                    _ = try rejected.receive(invalidCommit, now: ProcessInfo.processInfo.systemUptime)
                    throw NotReady("Draft accepted an unbound commit")
                } catch LiveDraftPrefixFixture.Invalid.event {}
            }
            try await deliver(firstCommit)
            try await deliver(firstCommit)
            guard let first = ready, first.id == firstID, first.text == firstText
            else { throw NotReady("Expected exactly one sealed draft segment") }
            ready = nil
            let readback = try await edit(first, in: batch, after: initial, anchoredTo: 1, monitor: monitor)
            guard readback?.state == .observed, editor.string == initial + firstText,
                  peer.interruptibleResponse == response else { throw NotReady("Draft was not observed before the response terminal") }

            try await deliver(delta(secondLine + "\n"))
            try await deliver(seal(secondLine, secondID, 2))
            guard let second = ready, second.id == secondID, try await batch.enqueue(second)
            else { throw NotReady("Could not queue the sealed tail") }
            ready = nil
            if let monitor {
                guard monitor.postFixtureRelease() else { throw NotReady("Could not post the local fixture release") }
                try await waitUntil("Native input callback revoked the staged draft tail") { inputReason != nil }
            } else {
                revoke(.input)
            }
            guard inputReason == .input, let cutoff = revokedAt, cutoff == 2,
                  let retiredFrame = received.draftFrame, retiredFrame.id == 1,
                  peer.sendDraftFixtureFeedback(feedback("input.nack", task: task, [
                "oldControlEpoch": controlEpoch, "newControlEpoch": controlEpoch + 1, "cutoffSeq": cutoff, "reason": "user_input",
            ])) else { throw NotReady("Could not report local takeover") }
            let late = #"TYPE e12 " late""#
            try await deliver(delta(late + "\n"))
            try await deliver(seal(late, UUID(), 3))
            try await deliver(["type": "response.done", "response": ["id": response, "status": "cancelled"]])
            var submittedTail = false
            let skipped = try await batch.dispatch(isCurrent: { true }, apply: { _ in
                submittedTail = true
                return .uncertain
            })
            guard skipped == ActionReceipt(id: secondID, sequence: 2, state: .skipped), !submittedTail,
                  ready == nil, editor.string == initial + firstText
            else { throw NotReady("Revoked output reached the old draft") }
            try await batch.finish(as: .interrupted)
            return (task, retiredFrame)
        }

        let (task, retiredFrame) = try await editAndRevoke()
        let receipts = try await store().actionReceipts(task)
        guard receipts == [ActionReceipt(id: firstID, sequence: 1, state: .observed),
                           ActionReceipt(id: secondID, sequence: 2, state: .skipped)]
        else { throw NotReady("Reopened draft did not contain observed and skipped receipts") }
        let payload = feedback("action.receipts", task: task, ["controlEpoch": controlEpoch, "receiptVersion": 1,
            "receipts": receipts.map { ["commandId": $0.id.uuidString.lowercased(), "seq": $0.sequence, "disposition": $0.state.rawValue] },
        ])
        guard peer.sendDraftFixtureFeedback(payload) else { throw NotReady("Could not send durable action receipts") }
        try await waitUntil("Mock received the takeover and durable receipts") {
            observer.clientEvents.contains { $0["type"] as? String == "action.receipts" }
        }
        let messages = observer.clientEvents.filter { ["input.nack", "action.receipts"].contains($0["type"] as? String ?? "") }
        let nack = feedback("input.nack", task: task, [
            "oldControlEpoch": controlEpoch, "newControlEpoch": controlEpoch + 1, "cutoffSeq": 2, "reason": "user_input",
        ])
        guard messages.count == 2, matches(messages[0], nack), matches(messages[1], payload)
        else { throw NotReady("Unexpected draft feedback on the wire") }

        guard let wireReceipt = messages.last, let entries = wireReceipt["receipts"] as? [[String: Any]],
              let version = wireReceipt["receiptVersion"] as? Int, let oldEpoch = wireReceipt["controlEpoch"] as? Int
        else { throw NotReady("Mock could not read the durable receipt packet") }
        let receiptFields: [String: Any] = ["controlEpoch": oldEpoch, "receiptVersion": version]
        let correctReceiptAck = feedback("action.receipts.ack", task: task, receiptFields)
        func resume(approved: Bool, frame: ReceivedCanvas.DraftFrame?) -> [String: Any]? {
            guard approved, matches(receiptAck, correctReceiptAck), let frame,
                  frame.id > retiredFrame.id, frame.ordinal > retiredFrame.ordinal else { return nil }
            return feedback("input.resume", task: task, [
                "controlEpoch": oldEpoch + 1, "receiptVersion": version, "frameId": frame.id,
            ])
        }
        try await sendUntilDecoded(retiredPixels, to: peer, check: {
            guard let replay = received.draftFrame else { return false }
            return replay.id == retiredFrame.id && replay.ordinal > retiredFrame.ordinal
        })
        guard let replayedFrame = received.draftFrame else { throw NotReady("Mock did not decode the replayed old frame") }
        try await sendUntilDecoded(resumePixels, to: peer, check: { received.draftFrame?.id == 2 })
        guard let newFrame = received.draftFrame, resume(approved: true, frame: newFrame) == nil
        else { throw NotReady("Resume opened before the receipt was acknowledged") }
        for badVersion in [version + 1, true] as [Any] {
            try await deliver(feedback("action.receipts.ack", task: task, [
                "controlEpoch": oldEpoch, "receiptVersion": badVersion,
            ]))
            guard resume(approved: true, frame: newFrame) == nil
            else { throw NotReady("An invalid receipt version authorized resume") }
        }
        try await deliver(correctReceiptAck)
        guard resume(approved: true, frame: replayedFrame) == nil,
              resume(approved: false, frame: newFrame) == nil,
              let request = resume(approved: true, frame: newFrame), peer.sendDraftFixtureFeedback(request)
        else { throw NotReady("Draft resume did not require fresh pixels and explicit approval") }
        try await waitUntil("Mock received the resume request") {
            observer.clientEvents.contains { $0["type"] as? String == "input.resume" }
        }
        let wireResume = observer.clientEvents.last { $0["type"] as? String == "input.resume" }
        guard matches(wireResume, request), let decoded = received.draftFrame,
              decoded.id == wireResume?["frameId"] as? Int, decoded.ordinal > retiredFrame.ordinal
        else { throw NotReady("Resume did not identify the mock's fresh decoded frame") }
        let remaining = entries.filter { $0["disposition"] as? String == "skipped" }.compactMap { $0["commandId"] as? String }
        let firstKey = firstID.uuidString.lowercased()
        let secondKey = secondID.uuidString.lowercased()
        let previousPlan = [firstKey: firstLine, secondKey: secondLine]
        let acceptedPlan = feedback("action.resume.ack", task: task, [
            "controlEpoch": oldEpoch + 1, "receiptVersion": version, "frameId": decoded.id, "remaining": [secondKey],
        ])
        try await deliver(feedback("action.resume.ack", task: task, [
            "controlEpoch": oldEpoch + 1, "receiptVersion": version, "frameId": decoded.id, "remaining": [firstKey],
        ]))
        guard !matches(resumeAck, acceptedPlan) else { throw NotReady("Resume admitted a previously observed command") }
        try await deliver(feedback("action.resume.ack", task: task, [
            "controlEpoch": oldEpoch + 1, "receiptVersion": version, "frameId": decoded.id, "remaining": remaining,
        ]))
        guard matches(resumeAck, acceptedPlan), let pending = remaining.first, let line = previousPlan[pending]
        else { throw NotReady("Mock did not exclude the observed segment from its correction") }

        let recoveryID = UUID()
        let recoveredResponse = "resumed-draft-response"
        let recoveredItem = "resumed-draft-item"
        let recoveredObservation = "fixture-frame-\(decoded.id)"
        prefix = LiveDraftPrefixFixture(responseID: recoveredResponse, itemID: recoveredItem, observation: recoveredObservation)
        try await deliver(["type": "skydive.fixture.draft.ready", "protocol": "skydive-lines/1", "response_id": recoveredResponse,
                           "item_id": recoveredItem, "observation_ref": recoveredObservation])
        try await deliver(["type": "response.created", "response": ["id": recoveredResponse]])
        try await deliver(["type": "response.text.delta", "response_id": response, "item_id": item,
                           "delta": "TYPE e12 \"old\"\n", "event_id": UUID().uuidString, "output_index": 0, "content_index": 0])
        try await deliver(["type": "response.done", "response": ["id": response, "status": "cancelled"]])
        try await deliver(delta("skydive-lines/1\n" + line + "\n"))
        try await deliver(seal(line, recoveryID, 1))
        guard let pendingEdit = ready, pendingEdit.id == recoveryID, pendingEdit.text == suffix, editor.string == initial + firstText
        else { throw NotReady("Only the remaining segment should become available after resume") }
        ready = nil
        let resumed: SkydiveTask
        do {
            let db = store()
            resumed = try await db.begin(.live)
            let batch = LocalActionBatch(store: db, task: resumed)
            let monitor = try arm { _ in
                batch.revoke()
                prefix.revoke()
                ready = nil
            }
            defer { monitor?.close() }
            let inserted = try await edit(pendingEdit, in: batch, after: initial + firstText,
                                          anchoredTo: decoded.id, monitor: monitor)
            guard inserted?.state == .observed, editor.string == initial + firstText + suffix,
                  editor.selectedRange() == NSRange(location: editor.string.utf16.count, length: 0),
                  peer.interruptibleResponse == recoveredResponse
            else { throw NotReady("Resume did not apply the suffix exactly once") }
            try await deliver(["type": "response.done", "response": ["id": recoveredResponse, "status": "completed"]])
            try await batch.finish(as: .completed)
        }
        let reopened = store()
        let original = try await reopened.actionReceipts(task)
        let resumedReceipts = try await reopened.actionReceipts(resumed)
        guard resumed.id != task.id, original == receipts,
              resumedReceipts == [ActionReceipt(id: recoveryID, sequence: 1, state: .observed)]
        else { throw NotReady("Resume changed old receipts or replayed an observed action") }
        print("Native direct WebRTC applied and reconciled only the skipped draft suffix after fresh decoded pixels and explicit resume.")
    }

    private static func submit(_ pixels: CVPixelBuffer, to peer: LivePeer) -> Bool {
        let time = Int64(ProcessInfo.processInfo.systemUptime * 1_000_000_000)
        return peer.submit(pixels, at: time)
    }

    @MainActor
    private static func sendUntilDecoded(_ pixels: CVPixelBuffer, to peer: LivePeer,
                                         check: () -> Bool) async throws {
        for _ in 0..<100 {
            guard submit(pixels, to: peer) else { throw NotReady("Confirmed peer refused the frame") }
            try await Task.sleep(nanoseconds: 50_000_000)
            if check() { return }
        }
        throw NotReady("Decoded frame did not contain the expected main and secondary display pixels")
    }

    private static func statistics(from peer: LKRTCPeerConnection) async -> [String: LKRTCStatistics] {
        await withCheckedContinuation { continuation in
            peer.statistics { report in continuation.resume(returning: report.statistics) }
        }
    }

    @available(macOS 14.2, *)
    private static func hardwareAudioState() throws -> (input: Bool, output: Bool) {
        var pid = ProcessInfo.processInfo.processIdentifier
        var object = AudioObjectID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        let scope = kAudioObjectPropertyScopeGlobal
        let element = kAudioObjectPropertyElementMain
        var property = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyTranslatePIDToProcessObject,
                                                  mScope: scope, mElement: element)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &property,
                                         UInt32(MemoryLayout.size(ofValue: pid)), &pid, &size, &object) == noErr,
              object != kAudioObjectUnknown else { throw NotReady("CoreAudio did not expose this process") }
        func running(_ selector: AudioObjectPropertySelector) throws -> Bool {
            var property = AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: element)
            var running: UInt32 = 0
            var size = UInt32(MemoryLayout<UInt32>.size)
            guard AudioObjectGetPropertyData(object, &property, 0, nil, &size, &running) == noErr
            else { throw NotReady("CoreAudio did not expose the process device state") }
            return running != 0
        }
        return (try running(kAudioProcessPropertyIsRunningInput), try running(kAudioProcessPropertyIsRunningOutput))
    }

    private static func hasMediaPackets(_ stats: [String: LKRTCStatistics], kind: String) -> Bool {
        stats.values.contains { stat in
            let mediaKind = (stat.values["kind"] ?? stat.values["mediaType"]) as? String
            return stat.type == "inbound-rtp" && mediaKind == kind
                && ((stat.values["packetsReceived"] as? NSNumber)?.intValue ?? 0) > 0
        }
    }

    @MainActor
    private static func waitUntil(_ step: String, _ ready: () async -> Bool) async throws {
        let deadline = ProcessInfo.processInfo.systemUptime + 10
        while !(await ready()), ProcessInfo.processInfo.systemUptime < deadline {
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        guard await ready() else { throw NotReady(step) }
    }
}
