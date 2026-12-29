#if canImport(LiveKitWebRTC)
import CoreMedia
import CoreVideo
import Darwin
import Foundation

@MainActor
final class RoomLivePeer {
    nonisolated static let maximumHeight: CGFloat = 1048
    struct Config {
        let node: String
        let entry: String
        let gateway: String
        let liveKit: String
        let token: String
        let host: String

        var route: PictureRoute {
            PictureRoute(model: "qwen3.8-omni-flash-realtime", endpoint: "\(host)/api/v1/webrtc/realtime?model=qwen3.8-omni-flash-realtime")
        }

    }

    private struct Event: Decodable {
        let kind: String
        let text: String?
        let epoch: UInt32?
        let responseId: String?
        let layout: UInt32?
        let seq: UInt64?
        let sentAt: Int64?
        let pcm: String?
    }

    enum Microphone: Equatable {
        case unavailable, off, starting(UInt32), active(UInt32), stopping(UInt32)
    }

    private let config: Config
    private let process = Process()
    private let input = Pipe()
    private let output = Pipe()
    private let gate = RoomWriteGate()
    private let termination = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
    private var spawned = false
    private var ready = false
    private var inFlight = false
    private(set) var observedLayout: UInt32 = 0
    private var observed: Bool { observedLayout > 0 }
    private var closed = false
    private var lastSubmission: Int64 = 0
    private var shutdown: Task<Bool, Never>?
    private var microphoneAllowed = false
    private var microphoneRevoked = false
    private var lineInkAllowed = false
    private var playbackAllowed = false
    private var playbackReady = false
    private var playbackMuted = false
    private var mutePending = false
    private var playbackSeq: UInt64 = 0
    private var lineInk = LiveLineInk()
    private var lastLayout: UInt32 = 0
    private var epoch: UInt32 = 0
    private var microphoneDeadline: Task<Void, Never>?
    private var control: (format: UInt8, epoch: UInt32)?
    private var pcm: RoomMicrophone.Packet?
    private(set) var microphone: Microphone = .unavailable
    private(set) var responseTarget: String?
    private(set) var cancellingResponse: String?
    private var cancelSent = false
    private var cancelBy: TimeInterval = 0
    private var cancelDeadline: Task<Void, Never>?
    var onReady: (() -> Void)?
    var onObserved: ((UInt32) -> Void)?
    var onText: ((String) -> Void)?
    var onFailure: (() -> Void)?
    var onMicrophone: ((Microphone) -> Void)?
    var onResponseTarget: (() -> Void)?
    var onResponseCancelled: (() -> Void)?
    var onLineInk: ((LiveLineInk.Update) -> Void)?
    var onPlaybackReady: (() -> Void)?
    var onPlayback: ((Data) -> Void)?
    var onPlaybackEnded: (() -> Void)?

    init(_ config: Config) { self.config = config }

    func start(microphone: Bool = false, lineInk: Bool = false, playback: Bool = false) throws {
        guard !spawned, !closed, !lineInk || !playback else { throw WorkerPipe.Failure.unavailable }
        microphoneAllowed = microphone && !microphoneRevoked
        lineInkAllowed = lineInk
        playbackAllowed = playback
        process.executableURL = URL(fileURLWithPath: config.node)
        process.arguments = [config.entry]
        process.environment = [
            "NODE_ENV": "production",
            "SKYDIVE_GATEWAY_URL": config.gateway,
            "SKYDIVE_LIVEKIT_URL": config.liveKit,
            "SKYDIVE_DEVICE_TOKEN": config.token,
            "SKYDIVE_MODEL_API_HOST": config.host,
        ]
        if microphoneAllowed { process.environment?["SKYDIVE_DEVICE_MICROPHONE"] = "1" }
        if lineInk { process.environment?["SKYDIVE_DEVICE_LINE_INK"] = "1" }
        if playback { process.environment?["SKYDIVE_DEVICE_PLAYBACK"] = "1" }
        process.standardInput = input
        process.standardOutput = FileHandle.nullDevice
        process.standardError = output
        let terminated = termination.continuation
        let gate = self.gate
        process.terminationHandler = { [weak self] _ in
            gate.close()
            terminated.finish()
            Task { @MainActor [weak self] in self?.fail() }
        }
        guard fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1) != -1 else {
            throw WorkerPipe.Failure.unavailable
        }
        try process.run()
        spawned = true
        let reader = output.fileHandleForReading
        Task.detached(priority: .userInitiated) { [weak self] in
            var line = Data()
            var block = [UInt8](repeating: 0, count: 2048)
            while true {
                let count = block.withUnsafeMutableBytes {
                    Darwin.read(reader.fileDescriptor, $0.baseAddress, $0.count)
                }
                if count < 0 && errno == EINTR { continue }
                guard count > 0 else { break }
                for byte in block.prefix(count) {
                    if byte == 10 {
                        let received = ProcessInfo.processInfo.systemUptime
                        guard let event = try? JSONDecoder().decode(Event.self, from: line),
                              await self?.receive(event, json: line, received: received) == true else {
                            await self?.fail()
                            return
                        }
                        line.removeAll(keepingCapacity: true)
                    } else {
                        line.append(byte)
                        if line.count > (lineInk ? 11 * 1024 : 4096) { await self?.fail(); return }
                    }
                }
            }
            await self?.fail()
        }
    }

    @discardableResult
    func submit(_ frame: LiveFrameSource.Frame, layout: UInt32 = 1, windowSource: LiveFrameSource? = nil) -> Bool {
        guard ready, !closed, !inFlight, layout >= lastLayout, gate.permitsVideo(layout),
              frame.time - lastSubmission >= 125_000_000 else { return false }
        inFlight = true
        lastSubmission = frame.time
        if layout != lastLayout {
            lastLayout = layout
            lineInk.setAvailable(false)
            if lineInkAllowed { onLineInk?(.clear) }
        }
        updateLineAdmission()
        let writer = input.fileHandleForWriting
        let gate = self.gate
        Task.detached(priority: .userInitiated) { [weak self] in
            guard gate.permitsVideo(layout) else { await self?.discardSubmission(); return }
            guard let packet = Self.pack(frame.pixels, layout: layout, time: frame.time) else {
                await self?.fail()
                return
            }
            do {
                if try !gate.writeVideo(packet, layout: layout, capturedAt: frame.time, windowSource: windowSource, to: writer) {
                    await self?.discardSubmission()
                }
            } catch {
                await self?.fail()
            }
        }
        return true
    }

    private func discardSubmission() {
        inFlight = false
        drainControlAndAudio()
    }

    func setMicrophone(_ enabled: Bool) {
        guard !closed else { return }
        switch microphone {
        case .off where enabled && !microphoneRevoked && cancellingResponse == nil:
            guard epoch < UInt32.max else { fail(); return }
            epoch += 1
            control = (0x21, epoch)
            updateMicrophone(.starting(epoch))
        case .starting(let current) where !enabled, .active(let current) where !enabled:
            gate.setMicrophone(nil)
            pcm = nil
            if control?.format == 0x21 {
                control = nil
                updateMicrophone(.off)
                return
            }
            control = (0x22, current)
            updateMicrophone(.stopping(current))
        default:
            return
        }
        drainControlAndAudio()
    }

    func revokeMicrophone() {
        guard !microphoneRevoked else { return }
        microphoneRevoked = true
        setMicrophone(false)
    }

    func cancelResponse(_ id: String) -> Bool {
        guard !closed, observed, responseTarget == id, cancellingResponse == nil else { return false }
        responseTarget = nil
        cancellingResponse = id
        retirePlayback()
        updateLineAdmission()
        if lineInkAllowed { onLineInk?(.clear) }
        cancelSent = false
        cancelBy = ProcessInfo.processInfo.systemUptime + 3
        cancelDeadline = Task { @MainActor [weak self] in
            do { try await Task.sleep(for: .seconds(3)) } catch { return }
            self?.fail()
        }
        setMicrophone(false)
        drainControlAndAudio()
        return !closed
    }

    func mutePlayback() {
        guard !closed, playbackAllowed, !playbackMuted else { return }
        retirePlayback()
        mutePending = true
        drainControlAndAudio()
    }

    private func retirePlayback() {
        guard playbackAllowed, !playbackMuted else { return }
        playbackMuted = true
        onPlaybackEnded?()
    }

    func requireLayout(_ layout: UInt32) {
        gate.requireLayout(layout)
        updateLineAdmission()
        if lineInkAllowed { onLineInk?(.clear) }
    }

    private func updateLineAdmission() {
        lineInk.setAvailable(lineInkAllowed && observedLayout == lastLayout && gate.permitsVideo(lastLayout) &&
                             cancellingResponse == nil && !closed)
    }

    func submitAudio(_ packet: RoomMicrophone.Packet, epoch: UInt32) {
        guard !closed, !microphoneRevoked, microphone == .active(epoch) else { return }
        pcm = packet
        drainControlAndAudio()
    }

    private func updateMicrophone(_ state: Microphone) {
        microphone = state
        microphoneDeadline?.cancel()
        microphoneDeadline = nil
        switch state {
        case .starting, .stopping:
            microphoneDeadline = Task { @MainActor [weak self] in
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
                self?.fail()
            }
        default: break
        }
        onMicrophone?(state)
    }

    private func drainControlAndAudio() {
        guard ready, !closed, !inFlight else { return }
        if let control {
            self.control = nil
            writeAudio(format: control.format, epoch: control.epoch, packet: nil)
        } else if mutePending {
            mutePending = false
            writeAudio(format: 0x32, epoch: 1, packet: nil)
        } else if let id = cancellingResponse, !cancelSent,
                  microphone == .off || microphone == .unavailable {
            guard ProcessInfo.processInfo.systemUptime < cancelBy else { fail(); return }
            cancelSent = true
            let body = Data(id.utf8)
            var data = Data([0x31, 0, UInt8(body.count), 0, 0, 0, 0, 0, 1])
            data.append(Data(count: 8))
            data.append(body)
            inFlight = true
            let writer = input.fileHandleForWriting
            let gate = self.gate
            let deadline = cancelBy
            Task.detached(priority: .userInitiated) { [weak self] in
                guard gate.isOpen else { return }
                guard ProcessInfo.processInfo.systemUptime < deadline else { await self?.fail(); return }
                do { try writer.write(contentsOf: data) }
                catch { await self?.fail() }
            }
        } else if let pcm, case .active(let epoch) = microphone {
            self.pcm = nil
            writeAudio(format: 0x23, epoch: epoch, packet: pcm)
        }
    }

    private func writeAudio(format: UInt8, epoch: UInt32, packet: RoomMicrophone.Packet?) {
        inFlight = true
        let writer = input.fileHandleForWriting
        let gate = self.gate
        Task.detached(priority: .userInitiated) { [weak self] in
            guard gate.isOpen else { return }
            var data = Data([format, 0, 0, 0, 0])
            var generation = epoch.bigEndian
            var time = UInt64((packet?.time ?? 0) / 1000).bigEndian
            withUnsafeBytes(of: &generation) { data.append(contentsOf: $0) }
            withUnsafeBytes(of: &time) { data.append(contentsOf: $0) }
            if let packet { data.append(packet.pcm) }
            do {
                if let packet {
                    if try !gate.writeMicrophone(data, packet: packet, epoch: epoch, to: writer.fileDescriptor) {
                        await self?.discardSubmission()
                    }
                } else {
                    try writer.write(contentsOf: data)
                }
            } catch { await self?.fail() }
        }
    }

    func close() -> Task<Bool, Never> {
        if let shutdown { return shutdown }
        gate.close()
        closed = true
        retirePlayback()
        microphoneDeadline?.cancel()
        cancelDeadline?.cancel()
        control = nil
        pcm = nil
        let process = self.process
        let exit = termination.stream
        let spawned = self.spawned
        if spawned && process.isRunning { process.terminate() }
        let shutdown = Task { @MainActor in
            guard spawned else { return true }
            let deadline = Task { @MainActor in
                try? await Task.sleep(for: .seconds(2))
                if !Task.isCancelled && process.isRunning { Darwin.kill(process.processIdentifier, SIGKILL) }
            }
            for await _ in exit {}
            deadline.cancel()
            return !process.isRunning
        }
        self.shutdown = shutdown
        return shutdown
    }

    private func fail() {
        guard !closed else { return }
        onFailure?()
        _ = close()
    }

    private func receive(_ event: Event, json: Data, received: TimeInterval) -> Bool {
        guard !closed else { return false }
        switch event.kind {
        case "ready" where !ready:
            ready = true
            onReady?()
        case "consumed" where inFlight:
            discardSubmission()
        case "observed" where ready && lastSubmission > 0:
            guard let layout = event.layout, layout > 0, layout <= lastLayout else { return false }
            guard layout > observedLayout else { return true }
            observedLayout = layout
            updateLineAdmission()
            onObserved?(layout)
        case "playbackReady" where playbackAllowed && observed && !playbackReady:
            playbackReady = true
            if !playbackMuted { onPlaybackReady?() }
        case "playbackEnded" where playbackAllowed:
            retirePlayback()
        case "playback" where playbackAllowed && playbackReady && observed:
            if playbackMuted || !gate.isOpen || ProcessInfo.processInfo.systemUptime - received > 0.1 { return true }
            guard let sentAt = event.sentAt, let seq = event.seq, seq > 0 else { return false }
            let now = Int64(Date().timeIntervalSince1970 * 1_000)
            if sentAt < now - 120 || sentAt > now { return true }
            guard let body = event.pcm, body.utf8.count == 2560,
                  let pcm = Data(base64Encoded: body), pcm.count == 1920 else { return false }
            if seq > playbackSeq {
                playbackSeq = seq
                onPlayback?(pcm)
            }
        case "lineInk" where lineInkAllowed && observed:
            guard let layout = event.layout, layout > 0,
                  let payload = try? JSONSerialization.jsonObject(with: json) as? [String: Any],
                  let parsed = payload["event"] as? [String: Any] else { return false }
            if layout == lastLayout, layout == observedLayout, gate.permitsVideo(layout), cancellingResponse == nil,
               let update = lineInk.receive(parsed, now: ProcessInfo.processInfo.systemUptime) {
                onLineInk?(update)
            }
        case "text" where observed:
            guard let layout = event.layout, layout > 0,
                  let text = event.text, !text.isEmpty, text.utf16.count <= 600,
                  text.unicodeScalars.allSatisfy({ $0.properties.generalCategory != .control && $0.properties.generalCategory != .format })
            else { return false }
            if layout == observedLayout, layout == lastLayout, cancellingResponse == nil { onText?(text) }
        case "responseTarget" where observed:
            if let id = event.responseId,
               id.range(of: #"\A[A-Za-z0-9_-]{1,128}\z"#, options: .regularExpression) == nil { return false }
            if cancellingResponse == nil {
                responseTarget = event.responseId
                onResponseTarget?()
            }
        case "responseCancelled" where observed:
            guard let id = event.responseId, id == cancellingResponse, cancelSent,
                  ProcessInfo.processInfo.systemUptime < cancelBy else { return false }
            cancellingResponse = nil
            updateLineAdmission()
            cancelDeadline?.cancel()
            cancelDeadline = nil
            onResponseCancelled?()
        case "microphoneReady" where observed && microphoneAllowed && microphone == .unavailable:
            updateMicrophone(.off)
        case "microphoneActive":
            guard let epoch = event.epoch else { return false }
            if microphone == .starting(epoch) {
                gate.setMicrophone(epoch)
                updateMicrophone(.active(epoch))
            }
            else if microphone != .stopping(epoch) { return false }
        case "microphoneStopped":
            guard let epoch = event.epoch, microphone == .stopping(epoch) else { return false }
            updateMicrophone(.off)
            drainControlAndAudio()
        default: return false
        }
        return true
    }

    private nonisolated static func pack(_ pixels: CVPixelBuffer, layout: UInt32, time: Int64) -> Data? {
        let width = CVPixelBufferGetWidth(pixels)
        let height = CVPixelBufferGetHeight(pixels)
        guard (2...1920).contains(width), height >= 2, CGFloat(height) <= maximumHeight,
              width.isMultiple(of: 2), height.isMultiple(of: 2), layout > 0, time >= 1000,
              CVPixelBufferLockBaseAddress(pixels, .readOnly) == kCVReturnSuccess
        else { return nil }
        defer { CVPixelBufferUnlockBaseAddress(pixels, .readOnly) }
        let format = CVPixelBufferGetPixelFormatType(pixels)
        let nv12 = format == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        guard nv12 || format == kCVPixelFormatType_32BGRA else { return nil }
        var data = Data(capacity: 17 + (nv12 ? width * height * 3 / 2 : width * height * 4))
        data.append(contentsOf: [nv12 ? 0x11 : 0x12, UInt8(width >> 8), UInt8(truncatingIfNeeded: width),
                                 UInt8(height >> 8), UInt8(truncatingIfNeeded: height)])
        var layoutBytes = layout.bigEndian
        var captureBytes = UInt64(time / 1000).bigEndian
        withUnsafeBytes(of: &layoutBytes) { data.append(contentsOf: $0) }
        withUnsafeBytes(of: &captureBytes) { data.append(contentsOf: $0) }
        func append(_ base: UnsafeMutableRawPointer?, stride: Int, bytes: Int, rows: Int) -> Bool {
            guard let base, stride >= bytes else { return false }
            for row in 0..<rows {
                data.append(base.advanced(by: row * stride).assumingMemoryBound(to: UInt8.self), count: bytes)
            }
            return true
        }
        if nv12 {
            guard CVPixelBufferGetPlaneCount(pixels) == 2,
                  append(CVPixelBufferGetBaseAddressOfPlane(pixels, 0), stride: CVPixelBufferGetBytesPerRowOfPlane(pixels, 0), bytes: width, rows: height),
                  append(CVPixelBufferGetBaseAddressOfPlane(pixels, 1), stride: CVPixelBufferGetBytesPerRowOfPlane(pixels, 1), bytes: width, rows: height / 2)
            else { return nil }
        } else if !append(CVPixelBufferGetBaseAddress(pixels), stride: CVPixelBufferGetBytesPerRow(pixels), bytes: width * 4, rows: height) {
            return nil
        }
        return data
    }
}

extension RoomLivePeer.Config {
    init?(_ env: [String: String] = ProcessInfo.processInfo.environment) {
        guard let node = env["QWEN_SKYDIVE_WORKER_NODE"], node.hasPrefix("/"),
              let entry = env["QWEN_SKYDIVE_ROOM_ENTRY"], entry.hasPrefix("/"),
              let gateway = Self.origin(env["SKYDIVE_GATEWAY_URL"], secure: "https", loopback: "http"),
              let liveKit = Self.origin(env["SKYDIVE_LIVEKIT_URL"], secure: "wss", loopback: "ws"),
              let token = env["SKYDIVE_DEVICE_TOKEN"], token.range(of: "\\A[A-Za-z0-9_-]{32,128}\\z", options: .regularExpression) != nil,
              let host = Self.origin(env["SKYDIVE_MODEL_API_HOST"], secure: "https", loopback: nil),
              host.range(of: #"\Ahttps://[a-z0-9-]+\.(cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com\z"#,
                         options: .regularExpression) != nil
        else { return nil }
        self.init(node: node, entry: entry, gateway: gateway, liveKit: liveKit, token: token, host: host)
    }

    private static func origin(_ value: String?, secure: String, loopback: String?) -> String? {
        guard let value, var parts = URLComponents(string: value), let scheme = parts.scheme,
              let host = parts.host, !host.isEmpty,
              scheme == secure || (scheme == loopback && (host == "127.0.0.1" || host == "[::1]")),
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.percentEncodedPath == "" || parts.percentEncodedPath == "/"
        else { return nil }
        if parts.port == (scheme == secure ? 443 : 80) { parts.port = nil }
        parts.path = ""
        return parts.string
    }
}

final class RoomWriteGate: @unchecked Sendable {
    private let lock = NSLock()
    private var open = true
    private var microphone: UInt32?
    private var minimumLayout: UInt32 = 1
    var isOpen: Bool { lock.withLock { open } }

    func requireLayout(_ layout: UInt32) {
        lock.withLock { minimumLayout = max(minimumLayout, layout) }
    }

    func permitsVideo(_ layout: UInt32) -> Bool {
        lock.withLock { open && layout >= minimumLayout }
    }

    func writeVideo(_ data: Data, layout: UInt32, capturedAt: Int64, windowSource: LiveFrameSource? = nil,
                    to writer: FileHandle) throws -> Bool {
        let now = CMTimeConvertScale(CMClockGetTime(CMClockGetHostTimeClock()), timescale: 1_000_000_000,
                                     method: .default)
        guard now.isNumeric, CaptureAdmission.allowed.admits(capturedAt: capturedAt, now: now.value),
              permitsVideo(layout), windowSource?.isAdmitting != false else { return false }
        // A framed write finishes once admitted. Never hold an admission lock across pipe I/O.
        try writer.write(contentsOf: data)
        return true
    }

    func writeMicrophone(_ data: Data, packet: RoomMicrophone.Packet, epoch: UInt32, to descriptor: Int32) throws -> Bool {
        try lock.withLock {
            guard open, microphone == epoch, packet.isFresh else { return false }
            // Admit PCM and issue its write under one gate without waiting for the publisher.
            let flags = fcntl(descriptor, F_GETFL)
            guard flags >= 0, fcntl(descriptor, F_SETFL, flags | O_NONBLOCK) == 0
            else { throw WorkerPipe.Failure.unavailable }
            let count = data.withUnsafeBytes { Darwin.write(descriptor, $0.baseAddress, $0.count) }
            let writeError = errno
            guard fcntl(descriptor, F_SETFL, flags) == 0 else { throw WorkerPipe.Failure.unavailable }
            if count < 0 && (writeError == EAGAIN || writeError == EINTR) { return false }
            guard count == data.count else { throw WorkerPipe.Failure.unavailable }
            return true
        }
    }
    func setMicrophone(_ epoch: UInt32?) { lock.withLock { microphone = epoch } }
    func close() { lock.withLock { open = false; microphone = nil } }
}
#endif
