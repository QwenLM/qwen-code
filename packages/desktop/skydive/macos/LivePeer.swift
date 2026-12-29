#if canImport(LiveKitWebRTC)
import CoreVideo
import Foundation
import LiveKitWebRTC

final class LivePeer: NSObject, LKRTCPeerConnectionDelegate, LKRTCDataChannelDelegate {
    private enum Failure: Error { case unavailable }
    private static let factory: LKRTCPeerConnectionFactory = {
        LKRTCInitializeSSL()
        return LKRTCPeerConnectionFactory(audioDeviceModuleType: .audioEngine,
                                          bypassVoiceProcessing: false,
                                          encoderFactory: LKRTCDefaultVideoEncoderFactory(),
                                          decoderFactory: LKRTCDefaultVideoDecoderFactory(),
                                          audioProcessingModule: nil)
    }()

    private let videoSource = factory.videoSource(forScreenCast: true)
    private let videoCapturer = LKRTCVideoCapturer()
    private let captureLock = NSLock()
    private let layoutLock = NSLock()
    private var layout: UInt64 = 1
    private var admittedLayout: UInt64 = 0
    private let ingressQueue = DispatchQueue(label: "com.alibaba.qwen-code.skydive.model-ingress")
    private var pendingEvents = 0
    private var permitsFrames = false
    private var submittedFrame = false
    private var peer: LKRTCPeerConnection?
    private var video: LKRTCRtpTransceiver?
    private var audio: LKRTCRtpTransceiver?
    private var reserveMicrophone = false
    private var microphoneRevoked = false
    private var reservePlayback = false
    private var playbackRevoked = false
    @MainActor private(set) var playingVoice = false
    private var channels: [Int: LKRTCDataChannel] = [:]
    private var readiness = LiveReadiness()
    private var inkTracker = LiveInkTracker()
    private var lineInk = LiveLineInk()
    private var reserveLineInk = false
    private var reserveInk = false
    private var inkAllowed = false
    private var inkFeedback: LiveInkFeedback?
    private var responseCancel = LiveResponseCancel()
    private var cancellationChannel: LKRTCDataChannel?
    private var ended = false
    private var audioClosed = true
    private var expectedModel: String?
    var ready: (() -> Void)?
    var failed: (() -> Void)?
    var text: ((String) -> Void)?
    var ink: ((LiveInkTracker.Update) -> Void)?
    var lineInkUpdated: ((LiveLineInk.Update) -> Void)?
    var responseCancelled: (() -> Void)?

    #if SKYDIVE_TEST
    @MainActor var draftFixtureEvents: (([String: Any]) -> Void)?

    @MainActor
    func sendDraftFixtureFeedback(_ event: [String: Any]) -> Bool {
        guard !ended, draftFixtureEvents != nil, peer?.connectionState == .connected,
              let channel = cancellationChannel, channel.readyState == .open,
              readiness.acceptsData(channel: id(channel)),
              let data = try? JSONSerialization.data(withJSONObject: event)
        else { return false }
        return channel.sendData(LKRTCDataBuffer(data: data, isBinary: false))
    }
    #endif

    @MainActor var cancellingResponse: Bool { responseCancel.isPending }

    @MainActor var interruptibleResponse: String? {
        guard !ended, cancellationChannel?.readyState == .open, inkFeedback?.continuationInFlight != true else { return nil }
        return responseCancel.target
    }

    @MainActor
    var microphoneRunning: Bool {
        let device = Self.factory.audioDeviceModule
        return device.engineAvailability.isInputAvailable.boolValue
            && device.isEngineRunning && device.engineState.inputRunning.boolValue
    }

    @MainActor
    var microphoneNegotiated: Bool {
        var direction = LKRTCRtpTransceiverDirection.inactive
        return reserveMicrophone && audio?.currentDirection(&direction) == true
            && (direction == .sendOnly || direction == .sendRecv)
    }

    @MainActor
    var playbackNegotiated: Bool {
        var direction = LKRTCRtpTransceiverDirection.inactive
        return reservePlayback && audio?.currentDirection(&direction) == true
            && (direction == .recvOnly || direction == .sendRecv)
    }

    @MainActor
    func offer(model: String, reserveMicrophone: Bool = false, reservePlayback: Bool = false, reserveInk: Bool = false,
               reserveInkFeedback: Bool = false, reserveLineInk: Bool = false) async throws -> String {
        let reserveMicrophone = reserveMicrophone && !microphoneRevoked
        let device = Self.factory.audioDeviceModule
        let settings = LKRTCConfiguration()
        settings.sdpSemantics = .unifiedPlan
        let constraints = LKRTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        // Apple Voice Processing I/O couples the hardware paths. Use software processing when
        // model output may play independently of recording permission.
        guard !ended, !reserveLineInk || (!reserveInk && !reservePlayback && !reserveInkFeedback),
              setAudioDevices(input: false, output: false),
              device.setPlatformVoiceProcessingAllowed(!reservePlayback) == 0,
              device.isPlatformVoiceProcessingAllowed == !reservePlayback,
              let connection = Self.factory.peerConnection(with: settings, constraints: constraints, delegate: self)
        else { throw Failure.unavailable }
        peer = connection
        expectedModel = model
        self.reserveMicrophone = reserveMicrophone
        self.reservePlayback = reservePlayback
        readiness = LiveReadiness(modalities: outputModalities)
        self.reserveInk = reserveInk
        self.reserveLineInk = reserveLineInk
        inkFeedback = reserveInk && reserveInkFeedback ? LiveInkFeedback() : nil

        let audioDirection = LKRTCRtpTransceiverInit()
        if reservePlayback {
            audioDirection.direction = reserveMicrophone ? .sendRecv : .recvOnly
        } else {
            audioDirection.direction = reserveMicrophone ? .sendOnly : .inactive
        }
        let videoDirection = LKRTCRtpTransceiverInit()
        videoDirection.direction = .sendOnly
        guard let sound = connection.addTransceiver(of: .audio, init: audioDirection),
              let screen = connection.addTransceiver(of: .video, init: videoDirection),
              let events = connection.dataChannel(forLabel: "oai-events", configuration: LKRTCDataChannelConfiguration())
        else { throw Failure.unavailable }
        if reserveMicrophone || reservePlayback { audio = sound }
        video = screen
        let codecs = Self.factory.rtpSenderCapabilities(forKind: kLKRTCMediaStreamTrackKindVideo).codecs
        let h264 = codecs.filter { $0.name.caseInsensitiveCompare("H264") == .orderedSame }
        let others = codecs.filter { $0.name.caseInsensitiveCompare("H264") != .orderedSame }
        guard !h264.isEmpty else { throw Failure.unavailable }
        try screen.setCodecPreferences(h264 + others, error: ())
        watch(events)

        let description = try await connection.offer(for: constraints)
        try await connection.setLocalDescription(description)
        let deadline = ProcessInfo.processInfo.systemUptime + 10
        while !ended, connection.iceGatheringState != .complete, ProcessInfo.processInfo.systemUptime < deadline {
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        guard !ended, connection.iceGatheringState == .complete, let offer = connection.localDescription?.sdp
        else { throw Failure.unavailable }
        return offer
    }

    @MainActor
    func accept(_ sdp: String) async throws {
        guard !ended, let peer else { throw Failure.unavailable }
        let lines = sdp.split(whereSeparator: \.isNewline)
        guard lines.first == "v=0", sdp.utf8.count <= 128 * 1024 else { throw Failure.unavailable }
        try await peer.setRemoteDescription(LKRTCSessionDescription(type: .answer,
                                                                     sdp: lines.joined(separator: "\r\n") + "\r\n"))
    }

    @discardableResult
    func submit(_ pixels: CVPixelBuffer, at time: Int64) -> Bool {
        captureLock.lock()
        defer { captureLock.unlock() }
        guard permitsFrames else { return false }
        let frameLayout = layoutLock.withLock { layout }
        let frame = LKRTCVideoFrame(buffer: LKRTCCVPixelBuffer(pixelBuffer: pixels),
                                    rotation: LKRTCVideoRotation(rawValue: 0)!, timeStampNs: time)
        videoSource.capturer(videoCapturer, didCapture: frame)
        submittedFrame = true
        layoutLock.withLock {
            if layout == frameLayout { admittedLayout = frameLayout }
        }
        return true
    }

    @MainActor
    func setMicrophone(_ enabled: Bool) -> Bool {
        guard !ended, reserveMicrophone, let audio else { return false }
        if !enabled {
            audio.sender.track = nil
            let stopped = setAudioDevices(input: false, output: playingVoice)
            if !stopped { fail() }
            return stopped
        }
        guard !microphoneRevoked, readiness.mediaAllowed, microphoneNegotiated, !cancellingResponse else { return false }
        let source = Self.factory.audioSource(with: nil)
        let track = Self.factory.audioTrack(with: source, trackId: "skydive-microphone")
        audio.sender.track = track
        guard audio.sender.track?.trackId == track.trackId,
              setAudioDevices(input: true, output: playingVoice || !reservePlayback), microphoneRunning
        else {
            fail()
            return false
        }
        return true
    }

    @MainActor
    func revokeMicrophone() {
        guard !microphoneRevoked else { return }
        microphoneRevoked = true
        if reserveMicrophone { _ = setMicrophone(false) }
    }

    @MainActor
    func startVoice() -> Bool {
        guard !ended, !playbackRevoked, !cancellingResponse, readiness.mediaAllowed, playbackNegotiated,
              captureLock.withLock({ submittedFrame }) else { return false }
        if playingVoice { return true }
        guard setAudioDevices(input: audio?.sender.track != nil, output: true) else { fail(); return false }
        playingVoice = true
        return true
    }

    @MainActor
    @discardableResult
    func muteVoice() -> Bool {
        playbackRevoked = true
        guard playingVoice else { return true }
        playingVoice = false
        guard setAudioDevices(input: audio?.sender.track != nil, output: false) else { fail(); return false }
        return true
    }

    private var outputModalities: [String] { reservePlayback ? ["text", "audio"] : ["text"] }

    @MainActor
    private func setAudioDevices(input: Bool, output: Bool) -> Bool {
        let device = Self.factory.audioDeviceModule
        let state = LKRTCAudioEngineAvailability(isInputAvailable: ObjCBool(input), isOutputAvailable: ObjCBool(output))
        guard device.setEngineAvailability(state) == 0 else { return false }
        // WebRTC can request recording while SDP is send-capable. The device gate still
        // controls hardware access when the logical input/output state remains requested.
        return device.engineAvailability.isInputAvailable.boolValue == input
            && device.engineAvailability.isOutputAvailable.boolValue == output
            && (input || output || !device.isEngineRunning)
    }

    #if SKYDIVE_TEST
    @MainActor var audioOutputAvailable: Bool { Self.factory.audioDeviceModule.engineAvailability.isOutputAvailable.boolValue }

    @MainActor var audioEngineRunning: Bool { Self.factory.audioDeviceModule.isEngineRunning }

    @MainActor
    var audioStateSummary: String {
        let device = Self.factory.audioDeviceModule
        let state = device.engineState
        return "engine=\(device.isEngineRunning) input=\(state.inputEnabled)/\(state.inputRunning) available=\(device.engineAvailability.isInputAvailable) output=\(state.outputEnabled)/\(state.outputRunning) available=\(device.engineAvailability.isOutputAvailable)"
    }

    @MainActor
    func decodedVoice() async -> Bool {
        guard let peer else { return false }
        return await withCheckedContinuation { continuation in
            peer.statistics { report in
                continuation.resume(returning: report.statistics.values.contains { stat in
                    stat.type == "inbound-rtp" && stat.values["kind"] as? String == "audio"
                        && ((stat.values["totalSamplesReceived"] as? NSNumber)?.intValue ?? 0) > 0
                })
            }
        }
    }
    #endif

    @MainActor
    func invalidateDisplayLayout() {
        layoutLock.withLock {
            layout += 1
            admittedLayout = 0
        }
        allowInk(false)
    }

    @MainActor
    func allowInk(_ allowed: Bool) {
        inkAllowed = allowed
        inkTracker.setAvailable(reserveInk && allowed && !cancellingResponse)
        lineInk.setAvailable(reserveLineInk && allowed && !cancellingResponse)
        if !allowed { inkFeedback?.interrupt() }
    }

    @MainActor
    func stageInkFeedback(callId: String) {
        inkFeedback?.stage(callId: callId, now: ProcessInfo.processInfo.systemUptime)
    }

    @MainActor
    func pollInkFeedback(authorized: () -> Bool) {
        guard !ended, !cancellingResponse, ingressQueue.sync(execute: { pendingEvents == 0 }) else { return }
        let event = inkFeedback?.next(now: ProcessInfo.processInfo.systemUptime)
        if inkFeedback?.stopped == true { fail(); return }
        guard let event else { return }
        guard authorized(), peer?.connectionState == .connected,
              let channel = channels.values.first(where: { readiness.acceptsData(channel: id($0)) }),
              channel.readyState == .open, let bytes = try? JSONSerialization.data(withJSONObject: event)
        else { fail(); return }
        let sent = sendAfterIngressCheck(LKRTCDataBuffer(data: bytes, isBinary: false), to: channel)
        if sent == nil { inkFeedback?.disable() }
        else if sent == false { fail() }
    }

    @MainActor
    func cancelResponse(_ expected: String, authorized: () -> Bool) -> Bool {
        guard interruptibleResponse == expected, authorized(),
              peer?.connectionState == .connected, let channel = cancellationChannel,
              ingressQueue.sync(execute: { pendingEvents == 0 })
        else { return false }
        if audio?.sender.track != nil, !setMicrophone(false) { return false }
        guard authorized(), ingressQueue.sync(execute: { pendingEvents == 0 }),
              responseCancel.begin(expected, now: ProcessInfo.processInfo.systemUptime)
        else { return false }
        guard muteVoice() else { return false }
        inkTracker.setAvailable(false)
        lineInk.setAvailable(false)
        inkFeedback?.interrupt()
        ink?(.clear)
        lineInkUpdated?(.clear)
        let event = ["type": "response.cancel", "event_id": "event_\(UUID().uuidString)"]
        guard !ended, authorized(), channel.readyState == .open,
              let data = try? JSONSerialization.data(withJSONObject: event),
              sendAfterIngressCheck(LKRTCDataBuffer(data: data, isBinary: false), to: channel) == true
        else { fail(); return false }
        DispatchQueue.main.asyncAfter(deadline: .now() + LiveResponseCancel.confirmationTimeout) { [weak self] in
            guard let self, self.responseCancel.expired(now: ProcessInfo.processInfo.systemUptime) else { return }
            self.fail()
        }
        return true
    }

    private func sendAfterIngressCheck(_ buffer: LKRTCDataBuffer, to channel: LKRTCDataChannel) -> Bool? {
        ingressQueue.sync {
            guard pendingEvents == 0 else { return nil }
            return channel.sendData(buffer)
        }
    }

    @MainActor
    @discardableResult
    func close() -> Bool {
        guard !ended else { return audioClosed }
        ended = true
        cancellationChannel = nil
        #if SKYDIVE_TEST
        draftFixtureEvents = nil
        #endif
        readiness.stop()
        allowInk(false)
        captureLock.lock()
        permitsFrames = false
        captureLock.unlock()
        if let audio {
            playingVoice = false
            audioClosed = setAudioDevices(input: false, output: false)
            audio.sender.track = nil
        }
        video?.sender.track = nil
        for channel in channels.values {
            channel.delegate = nil
            channel.close()
        }
        channels = [:]
        peer?.delegate = nil
        peer?.close()
        peer = nil
        video = nil
        audio = nil
        return audioClosed
    }

    private func id(_ channel: LKRTCDataChannel) -> Int {
        Int(bitPattern: ObjectIdentifier(channel))
    }

    @MainActor
    private func watch(_ channel: LKRTCDataChannel) {
        guard !ended, ["txt", "oai-events"].contains(channel.label) else { return }
        channels[id(channel)] = channel
        channel.delegate = self
        if channel.readyState == .open { apply(readiness.opened(id(channel))) }
    }

    @MainActor
    private func apply(_ step: LiveReadiness.Step?) {
        switch step {
        case .configure(let channel):
            var session: [String: Any] = [
                "modalities": outputModalities, "turn_detection": ["type": "server_vad"], "enable_search": false,
            ]
            if reserveInk { session["tools"] = [LiveInkSuggestion.tool] }
            if reserveLineInk { session["instructions"] = LiveLineInk.instructions }
            let config: [String: Any] = [
                "type": "session.update",
                "event_id": "event_\(UUID().uuidString)",
                "session": session,
            ]
            guard let events = channels[channel] else { fail(); return }
            // The pinned SDK's UInt16 limit properties cannot distinguish nil from UInt16.max.
            if events.isOrdered && events.isReliable { cancellationChannel = events }
            else { inkFeedback = nil }
            if reserveLineInk && cancellationChannel !== events { fail(); return }
            guard let bytes = try? JSONSerialization.data(withJSONObject: config),
                  events.sendData(LKRTCDataBuffer(data: bytes, isBinary: false))
            else { fail(); return }
        case .attach:
            var direction = LKRTCRtpTransceiverDirection.inactive
            guard (!reservePlayback || playbackNegotiated), !microphoneRunning, let video, video.currentDirection(&direction),
                  direction == .sendOnly || direction == .sendRecv
            else { fail(); return }
            video.sender.track = Self.factory.videoTrack(with: videoSource, trackId: "skydive-screen")
            captureLock.lock()
            permitsFrames = true
            captureLock.unlock()
            ready?()
        case .stop: fail()
        case nil: break
        }
    }

    @MainActor
    private func fail() {
        guard !ended else { return }
        close()
        failed?()
    }

    @MainActor
    private func receive(_ bytes: Data, from channel: LKRTCDataChannel, eventLayout: UInt64) {
        guard !ended, channels[id(channel)] === channel else { return }
        guard let event = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any],
              let type = event["type"] as? String
        else { rejectMalformedEvent(from: channel); return }
        let session = event["session"] as? [String: Any]
        switch type {
        case "session.created":
            guard let sessionID = session?["id"] as? String else { fail(); return }
            apply(readiness.created(sessionID, channel: id(channel)))
            return
        case "session.updated":
            let turn = session?["turn_detection"] as? [String: Any]
            let search = session?["enable_search"]
            let tools = session?["tools"]
            let model = session?["model"]
            let toolMatches = reserveInk ? LiveInkSuggestion.matchesTools(tools)
                : (tools == nil || (tools as? [Any])?.isEmpty == true)
            let policyMatches = (search == nil || (search as? Bool) == false)
                && toolMatches
                && (!reserveLineInk || session?["instructions"] as? String == LiveLineInk.instructions)
                && (model == nil || model as? String == expectedModel)
            apply(readiness.confirmed(session?["id"] as? String ?? "", channel: id(channel),
                                      modalities: session?["modalities"] as? [String] ?? [],
                                      turnDetection: turn?["type"] as? String ?? "", policyMatches: policyMatches))
            return
        case "error":
            if readiness.acceptsError(channel: id(channel)) { fail() }
            return
        default: break
        }
        guard channel.readyState == .open, readiness.acceptsData(channel: id(channel)) else { return }
        let now = ProcessInfo.processInfo.systemUptime
        let currentLayout = layoutLock.withLock { admittedLayout == eventLayout ? eventLayout : 0 }
        let response = event["response"] as? [String: Any]
        let responseID = type == "response.created" || type == "response.done"
            ? response?["id"] as? String : event["response_id"] as? String
        let canPreview = responseCancel.allowsPreview(responseID, layout: currentLayout)
        switch responseCancel.receive(event, now: now, layout: currentLayout) {
        case .pass: break
        case .discard: return
        case .cancelled:
            inkTracker.setAvailable(reserveInk && inkAllowed)
            lineInk.setAvailable(reserveLineInk && inkAllowed)
            responseCancelled?()
            return
        case .close: fail(); return
        }
        #if SKYDIVE_TEST
        if let draftFixtureEvents, cancellationChannel === channel {
            if captureLock.withLock({ submittedFrame }) { draftFixtureEvents(event) }
            return
        }
        #endif
        let allowsInkEvent = !type.hasPrefix("response.") || (type == "response.created"
            ? responseCancel.allowsPreview(responseID, layout: currentLayout) : canPreview)
        if reserveLineInk {
            if allowsInkEvent, let update = lineInk.receive(event, now: now) { lineInkUpdated?(update) }
            return
        }
        let ordinary = inkFeedback?.receive(event, now: now) ?? true
        if inkFeedback?.stopped == true { fail(); return }
        guard ordinary else { return }
        if reserveInk, allowsInkEvent, let update = inkTracker.receive(event, now: now) { ink?(update) }

        guard canPreview, type == "response.done", let response, response["status"] as? String == "completed",
              let outputs = response["output"] as? [[String: Any]], outputs.allSatisfy({ $0["type"] as? String == "message" })
        else { return }
        let answer = outputs.compactMap { $0["content"] as? [[String: Any]] }.flatMap { $0 }.compactMap { part -> String? in
            switch part["type"] as? String {
            case "text": return part["text"] as? String
            case "audio" where reservePlayback: return part["transcript"] as? String
            default: return nil
            }
        }.joined(separator: " ")
        if !answer.isEmpty { text?(String(answer.prefix(500))) }
    }

    func dataChannelDidChangeState(_ channel: LKRTCDataChannel) {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.channels[self.id(channel)] === channel, !self.ended else { return }
            if channel.readyState == .open { self.apply(self.readiness.opened(self.id(channel))) }
            if channel.readyState == .closed { self.apply(self.readiness.closed(self.id(channel))) }
        }
    }

    func dataChannel(_ channel: LKRTCDataChannel, didReceiveMessageWith buffer: LKRTCDataBuffer) {
        let eventLayout = layoutLock.withLock { admittedLayout }
        let bytes = !buffer.isBinary && buffer.data.count <= 64 * 1024 ? buffer.data : nil
        ingressQueue.async { [weak self] in
            guard let self else { return }
            self.pendingEvents += 1
            DispatchQueue.main.async {
                defer { self.ingressQueue.sync { self.pendingEvents -= 1 } }
                if let bytes { self.receive(bytes, from: channel, eventLayout: eventLayout) }
                else { self.rejectMalformedEvent(from: channel) }
            }
        }
    }

    @MainActor
    private func rejectMalformedEvent(from channel: LKRTCDataChannel) {
        guard cancellationChannel === channel else { return }
        if cancellingResponse || reserveLineInk { fail() }
        else { cancellationChannel = nil }
    }

    func peerConnection(_ peer: LKRTCPeerConnection, didChange state: LKRTCPeerConnectionState) {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.peer === peer, !self.ended else { return }
            switch state {
            case .connected: self.apply(self.readiness.connect())
            case .failed, .disconnected, .closed: self.fail()
            default: break
            }
        }
    }

    func peerConnection(_ peer: LKRTCPeerConnection, didOpen channel: LKRTCDataChannel) {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.peer === peer else { return }
            self.watch(channel)
        }
    }

    func peerConnection(_ peer: LKRTCPeerConnection, didChange state: LKRTCSignalingState) {}
    func peerConnection(_ peer: LKRTCPeerConnection, didAdd stream: LKRTCMediaStream) {}
    func peerConnection(_ peer: LKRTCPeerConnection, didRemove stream: LKRTCMediaStream) {}
    func peerConnectionShouldNegotiate(_ peer: LKRTCPeerConnection) {}
    func peerConnection(_ peer: LKRTCPeerConnection, didChange state: LKRTCIceConnectionState) {}
    func peerConnection(_ peer: LKRTCPeerConnection, didChange state: LKRTCIceGatheringState) {}
    func peerConnection(_ peer: LKRTCPeerConnection, didGenerate candidate: LKRTCIceCandidate) {}
    func peerConnection(_ peer: LKRTCPeerConnection, didRemove candidates: [LKRTCIceCandidate]) {}
}
#endif
