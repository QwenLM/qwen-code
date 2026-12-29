import CoreMedia
import CoreVideo
import Darwin
import Foundation
#if SKYDIVE_TEST
import os
#endif

@main
enum RoomPeerSmoke {
    @MainActor
    static func main() async throws {
        try verifyVideoWriteGate()
        try verifyMicrophoneWriteGate()
        if CommandLine.arguments.dropFirst().elementsEqual(["--write-gates-only"]) {
            print("Room write gates rejected an unavailable window source, stale frames and revoked microphone data.")
            return
        }
        let env = ProcessInfo.processInfo.environment
        guard let gateway = env["SKYDIVE_GATEWAY_URL"], gateway.hasPrefix("http://127.0.0.1:"),
              let liveKit = env["SKYDIVE_LIVEKIT_URL"], liveKit.hasPrefix("ws://127.0.0.1:"),
              let token = env["SKYDIVE_DEVICE_TOKEN"], let node = env["SKYDIVE_TEST_NODE"],
              let entry = env["SKYDIVE_TEST_ROOM_ENTRY"]
        else { throw WorkerPipe.Failure.unavailable }
        #if SKYDIVE_TEST
        if env["SKYDIVE_TEST_NATIVE_MICROPHONE"] == "1", let host = env["SKYDIVE_MODEL_API_HOST"] {
            let peer = RoomLivePeer(.init(node: node, entry: entry, gateway: gateway, liveKit: liveKit,
                                          token: token, host: host))
            do {
                try await verifyNativeMicrophone(peer, duplex: env["SKYDIVE_TEST_NATIVE_DUPLEX"] == "1")
            } catch {
                FileHandle.standardError.write(Data("Native room microphone test failed: \(error.localizedDescription)\n".utf8))
                exit(1)
            }
            return
        }
        if let action = env["SKYDIVE_TEST_NATIVE_PLAYBACK_STOP"], let host = env["SKYDIVE_MODEL_API_HOST"] {
            guard action == "mute" || action == "cancel" else { throw WorkerPipe.Failure.unavailable }
            let peer = RoomLivePeer(.init(node: node, entry: entry, gateway: gateway, liveKit: liveKit,
                                          token: token, host: host))
            do {
                try await verifyNativePlayback(peer, cancel: action == "cancel")
            } catch {
                FileHandle.standardError.write(Data("Native room playback failed: \(error.localizedDescription)\n".utf8))
                exit(1)
            }
            return
        }
        #endif
        let testMicrophone = env["SKYDIVE_TEST_ROOM_MICROPHONE"] == "1"
        let testLineInk = env["SKYDIVE_TEST_ROOM_LINE_INK"] == "1"
        let testPlayback = env["SKYDIVE_TEST_ROOM_PLAYBACK"] == "1"
        let testLayoutReceipts = !testMicrophone && !testLineInk && !testPlayback
        guard [testMicrophone, testLineInk, testPlayback].filter({ $0 }).count <= 1
        else { throw WorkerPipe.Failure.unavailable }
        let peer = RoomLivePeer(.init(node: node, entry: entry, gateway: gateway, liveKit: liveKit, token: token, host: ""))
        let buffer = try syntheticFrame(left: 20, right: 225)
        let translated = testLayoutReceipts ? try syntheticFrame(left: 225, right: 20) : buffer

        var ready = false
        var observedLayouts: [UInt32] = []
        var observed: Bool { !observedLayouts.isEmpty }
        var failed = false
        var audioVerified = false
        var revocationVerified = false
        var cancellationConfirmed = false
        var closedEpochs: [UInt32] = []
        var micStarted: TimeInterval = 0
        var layout: UInt32 = 1
        var lineInkDisplayed = false
        var checkedBusyPublisher = false
        var playbackReady = false
        var played = 0
        var muted = false
        var muteConfirmed = false
        peer.onReady = { ready = true }
        peer.onObserved = { observedLayouts.append($0) }
        peer.onFailure = { failed = true }
        peer.onText = {
            if $0 == "Cancellation verified." { audioVerified = true }
            else if $0 == "Video continued after revocation.", testMicrophone { revocationVerified = true }
            else if $0 == "Playback muted.", testPlayback { muteConfirmed = true }
            else { failed = true }
        }
        peer.onPlaybackReady = { playbackReady = observed }
        peer.onPlayback = { pcm in
            if playbackReady && !muted && pcm.count == 1920 && pcm.allSatisfy({ $0 == 0x22 }) {
                played += 1
            } else { failed = true }
        }
        peer.onResponseCancelled = { cancellationConfirmed = true }
        peer.onLineInk = { update in
            guard case .snapshot(let snapshot) = update else { return }
            guard snapshot.response == "ink_\(layout)", snapshot.drawing.stroke?.count == 2 else {
                failed = true
                return
            }
            lineInkDisplayed = true
        }
        peer.onMicrophone = { state in
            switch state {
            case .active: micStarted = ProcessInfo.processInfo.systemUptime
            case .stopping(let epoch): closedEpochs.append(epoch)
            default: break
            }
        }
        try peer.start(microphone: testMicrophone, lineInk: testLineInk, playback: testPlayback)
        let deadline = ProcessInfo.processInfo.systemUptime + 25
        func finished() -> Bool {
            if testLayoutReceipts { return observedLayouts == [1, 2] }
            if testLineInk { return observedLayouts == [1, 2] && checkedBusyPublisher && layout == 2 && lineInkDisplayed && cancellationConfirmed }
            if testPlayback { return played == 1 && muted && muteConfirmed && peer.microphone == .unavailable }
            return observed && closedEpochs == [1, 2, 3] && peer.microphone == .off &&
                audioVerified && cancellationConfirmed && revocationVerified
        }
        while !finished() && !failed && ProcessInfo.processInfo.systemUptime < deadline {
            if testLayoutReceipts && observed && layout == 1 {
                layout = 2
                peer.requireLayout(layout)
            }
            let stamp = CMTimeConvertScale(CMClockGetTime(CMClockGetHostTimeClock()), timescale: 1_000_000_000,
                                           method: .default)
            if ready, testLineInk, !checkedBusyPublisher {
                guard peer.submit(.init(pixels: buffer, time: stamp.value - 200_000_000), layout: layout),
                      !peer.submit(.init(pixels: buffer, time: stamp.value), layout: layout + 1)
                else { failed = true; break }
                checkedBusyPublisher = true
            } else if ready {
                peer.submit(.init(pixels: layout == 1 ? buffer : translated, time: stamp.value), layout: layout)
            }
            if testPlayback, !muted, played > 0 {
                muted = true
                peer.mutePlayback()
            }
            if testLineInk && lineInkDisplayed {
                if layout == 1 {
                    layout = 2
                    peer.requireLayout(layout)
                    lineInkDisplayed = false
                } else if peer.cancellingResponse == nil, !cancellationConfirmed {
                    guard peer.cancelResponse("ink_2") else { failed = true; break }
                }
            }
            if testMicrophone && observed {
                switch peer.microphone {
                case .off where closedEpochs.count < 2: peer.setMicrophone(true)
                case .off where closedEpochs == [1, 2] && cancellationConfirmed: peer.setMicrophone(true)
                case .off where closedEpochs == [1, 2, 3]:
                    peer.setMicrophone(true)
                    guard peer.microphone == .off else { failed = true; break }
                case .active(let epoch) where ProcessInfo.processInfo.systemUptime - micStarted >= 0.25:
                    if epoch == 2 {
                        guard !peer.cancelResponse("stale"), peer.cancelResponse("resp_fixture") else {
                            failed = true
                            break
                        }
                    } else if epoch == 3 {
                        peer.revokeMicrophone()
                    } else {
                        peer.setMicrophone(false)
                    }
                    peer.submitAudio(.init(pcm: Data(repeating: 0x7f, count: 1920), time: stamp.value), epoch: epoch)
                case .active(let epoch):
                    if epoch > 1 {
                        peer.submitAudio(.init(pcm: Data(repeating: 0x7f, count: 1920), time: stamp.value),
                                         epoch: epoch - 1)
                    }
                    peer.submitAudio(.init(pcm: Data(repeating: UInt8(truncatingIfNeeded: epoch), count: 1920),
                                           time: stamp.value), epoch: epoch)
                default: break
                }
            }
            try await Task.sleep(for: .milliseconds(testMicrophone ? 20 : 140))
        }
        let stopped = await peer.close().value
        guard finished(), !failed, stopped else { throw WorkerPipe.Failure.unavailable }
        print("swift-observed")
    }

    #if SKYDIVE_TEST
    @MainActor
    private static func verifyNativeMicrophone(_ peer: RoomLivePeer, duplex: Bool) async throws {
        let initial = try syntheticFrame(left: 20, right: 225)
        let next = try syntheticFrame(left: 225, right: 20)
        let final = duplex ? try syntheticFrame(left: 255, right: 255) : next
        func tone(_ hz: Double) -> Data {
            let samples = (0..<960).map { index in
                Int16(14_000 * sin(Double(index) * 2 * .pi * hz / 48_000)).littleEndian
            }
            return samples.withUnsafeBytes { Data($0) }
        }
        let firstPCM = tone(400)
        let secondPCM = tone(1000)
        let pcmAfterMute = duplex ? tone(1500) : secondPCM
        let stalePCM = tone(2200)
        var ready = false
        var failed = false
        var started = false
        var layout: UInt32 = 1
        var retired: UInt32 = 0
        var confirmedFirstOff = false
        var staleAttemptsAfterReopen = 0
        var revoked = false
        var reopenRejected = false
        var receivedNextText = false
        var released = false
        var speaker: RoomSpeaker?
        var renderedAfterMicOff: OSAllocatedUnfairLock<Bool>?
        var reportedDuplexActive = false
        var reportedPlaybackAfterMicOff = false
        var playbackStopped = false
        defer { speaker?.stop() }

        peer.onReady = { ready = true }
        peer.onFailure = { failed = true }
        peer.onMicrophone = { state in
            if case .stopping(let epoch) = state { retired = epoch }
        }
        peer.onText = { [weak peer] text in
            let expected = duplex ? "Fixture decoded after both audio controls." : "Fixture decoded both patterns."
            receivedNextText = reopenRejected && peer?.observedLayout == (duplex ? 3 : 2) && text == expected
            if receivedNextText {
                FileHandle.standardOutput.write(Data("swift-room-mic-revoked\n".utf8))
            } else { failed = true }
        }
        if duplex {
            peer.onPlaybackReady = { [weak peer] in
                guard peer?.observedLayout == 1 else { failed = true; return }
                do {
                    let output = try RoomSpeaker()
                    renderedAfterMicOff = output.observeMixerForTest(volume: 0.035, frequency: 900)
                    speaker = output
                } catch {
                    failed = true
                }
            }
            peer.onPlayback = { [weak peer] pcm in
                guard !playbackStopped, let speaker else { failed = true; return }
                speaker.play(pcm)
                if peer?.microphone == .active(1), !reportedDuplexActive {
                    reportedDuplexActive = true
                    FileHandle.standardOutput.write(Data("swift-room-duplex-active\n".utf8))
                }
            }
            peer.onPlaybackEnded = {
                speaker?.stop()
                playbackStopped = speaker?.stoppedForTest == true
            }
        }

        try peer.start(microphone: true, playback: duplex)
        let command = Task { @MainActor in
            var input = FileHandle.standardInput.bytes.makeAsyncIterator()
            // The coordinator acknowledges model readback before advancing each epoch.
            guard (try? await input.next()) == 49, peer.microphone == .active(1) else { failed = true; return }
            peer.setMicrophone(false)
            guard (try? await input.next()) == 50, peer.microphone == .off else { failed = true; return }
            peer.setMicrophone(true)
            if duplex {
                guard (try? await input.next()) == 52, peer.microphone == .active(2) else { failed = true; return }
                peer.mutePlayback()
                guard playbackStopped, peer.microphone == .active(2) else {
                    FileHandle.standardError.write(Data("Playback mute did not stop output while preserving the active microphone.\n".utf8))
                    failed = true
                    return
                }
            }
            guard (try? await input.next()) == 51, peer.microphone == .active(2) else { failed = true; return }
            revoked = true
            peer.revokeMicrophone()
            released = (try? await input.next()) == 10
        }
        defer { command.cancel() }
        let deadline = ContinuousClock.now + .seconds(25)
        var nextVideo = ContinuousClock.now
        while !failed, !released, ContinuousClock.now < deadline {
            if !started, peer.observedLayout == 1, peer.microphone == .off {
                started = true
                peer.setMicrophone(true)
            }
            if revoked, peer.microphone == .off, !reopenRejected {
                peer.setMicrophone(true)
                guard peer.microphone == .off else { failed = true; break }
                reopenRejected = true
                layout = duplex ? 3 : 2
                peer.requireLayout(layout)
            }
            let stamp = CMTimeConvertScale(CMClockGetTime(CMClockGetHostTimeClock()), timescale: 1_000_000_000,
                                           method: .default)
            if ready, ContinuousClock.now >= nextVideo {
                let pixels = reopenRejected ? final : layout == 1 ? initial : next
                peer.submit(.init(pixels: pixels, time: stamp.value), layout: layout)
                nextVideo = ContinuousClock.now + .milliseconds(125)
            }
            if case .active(2) = peer.microphone, staleAttemptsAfterReopen < 8 {
                staleAttemptsAfterReopen += 1
                peer.submitAudio(.init(pcm: stalePCM, time: stamp.value), epoch: retired)
            } else if case .active(let epoch) = peer.microphone {
                let pcm = epoch == 1 ? firstPCM : playbackStopped ? pcmAfterMute : secondPCM
                peer.submitAudio(.init(pcm: pcm, time: stamp.value), epoch: epoch)
            } else if retired > 0 {
                peer.submitAudio(.init(pcm: stalePCM, time: stamp.value), epoch: retired)
                if retired == 1, peer.microphone == .off, !confirmedFirstOff {
                    confirmedFirstOff = true
                    if duplex {
                        layout = 2
                        peer.requireLayout(layout)
                    }
                    FileHandle.standardOutput.write(Data("swift-room-first-mic-off\n".utf8))
                }
            }
            if duplex, peer.microphone == .off, peer.observedLayout == 2,
               !reportedPlaybackAfterMicOff, renderedAfterMicOff?.withLock({ $0 }) == true {
                reportedPlaybackAfterMicOff = true
                FileHandle.standardOutput.write(Data("swift-room-playback-after-mic-off\n".utf8))
            }
            try await Task.sleep(for: .milliseconds(20))
        }
        let passed = !failed && released && receivedNextText && reopenRejected && retired == 2 &&
            (!duplex || (reportedDuplexActive && reportedPlaybackAfterMicOff && playbackStopped))
        let closed = await peer.close().value
        guard passed, closed else { throw WorkerPipe.Failure.unavailable }
    }

    @MainActor
    private static func verifyNativePlayback(_ peer: RoomLivePeer, cancel: Bool) async throws {
        let initial = try syntheticFrame(left: 20, right: 225)
        let next = try syntheticFrame(left: 225, right: 20)
        var ready = false
        var failed = false
        var speaker: RoomSpeaker?
        var rendered: OSAllocatedUnfairLock<Bool>?
        var ended = false
        var receivedNextText = false
        var cancelled = false
        defer { speaker?.stop() }

        peer.onReady = { ready = true }
        peer.onFailure = { failed = true }
        peer.onPlaybackReady = { [weak peer] in
            guard peer?.observedLayout == 1 else { failed = true; return }
            do {
                let output = try RoomSpeaker()
                rendered = output.observeMixerForTest(volume: 0.035)
                speaker = output
            } catch {
                failed = true
            }
        }
        peer.onPlayback = { pcm in
            guard !ended, let speaker else { failed = true; return }
            speaker.play(pcm)
        }
        peer.onPlaybackEnded = {
            speaker?.stop()
            ended = speaker?.stoppedForTest == true
        }
        peer.onResponseCancelled = { cancelled = true }
        peer.onText = { text in
            let expected = cancel ? "Next response after cancellation." : "Fixture decoded both patterns."
            receivedNextText = ended && text == expected
            if !receivedNextText { failed = true }
        }

        try peer.start(playback: true)
        let deadline = ContinuousClock.now + .seconds(20)
        func finished() -> Bool { ended && receivedNextText && (!cancel || cancelled) }
        while !failed, !finished(), ContinuousClock.now < deadline {
            if !ended, rendered?.withLock({ $0 }) == true {
                if cancel {
                    if peer.responseTarget == "resp_first", !peer.cancelResponse("resp_first") { failed = true }
                } else {
                    peer.mutePlayback()
                }
            }
            if ready {
                let stamp = CMTimeConvertScale(CMClockGetTime(CMClockGetHostTimeClock()), timescale: 1_000_000_000,
                                               method: .default)
                peer.submit(.init(pixels: ended ? next : initial, time: stamp.value))
            }
            try await Task.sleep(for: .milliseconds(125))
        }
        var workerStopped = false
        if !failed, finished() {
            FileHandle.standardOutput.write(Data("swift-room-audio-rendered-and-stopped\n".utf8))
            var confirmation = FileHandle.standardInput.bytes.makeAsyncIterator()
            workerStopped = (try? await confirmation.next()) == 10
        }
        let passed = !failed && finished() && workerStopped
        let closed = await peer.close().value
        guard passed, closed else { throw WorkerPipe.Failure.unavailable }
    }
    #endif

    private static func syntheticFrame(left: Int32, right: Int32) throws -> CVPixelBuffer {
        let width = 1600
        let height = 900
        var buffer: CVPixelBuffer?
        guard CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, nil, &buffer) == kCVReturnSuccess,
              let buffer, CVPixelBufferLockBaseAddress(buffer, []) == kCVReturnSuccess
        else { throw WorkerPipe.Failure.unavailable }
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        guard let base = CVPixelBufferGetBaseAddress(buffer) else { throw WorkerPipe.Failure.unavailable }
        let stride = CVPixelBufferGetBytesPerRow(buffer)
        let halfRow = width * 2
        for row in 0..<height {
            let start = base.advanced(by: row * stride)
            memset(start, left, halfRow)
            memset(start.advanced(by: halfRow), right, halfRow)
        }
        return buffer
    }

    private static func verifyVideoWriteGate() throws {
        let gate = RoomWriteGate()
        let pipe = Pipe()
        let sentAt = CMTimeConvertScale(CMClockGetTime(CMClockGetHostTimeClock()), timescale: 1_000_000_000,
                                       method: .default).value
        let payload = Data([1, 2, 3])
        let writer = pipe.fileHandleForWriting
        guard gate.permitsVideo(1) else { throw WorkerPipe.Failure.unavailable }
        gate.requireLayout(2)
        let unavailable = LiveFrameSource()
        guard try !gate.writeVideo(payload, layout: 1, capturedAt: sentAt, to: writer),
              try !gate.writeVideo(payload, layout: 2, capturedAt: sentAt - 600_000_000, to: writer),
              try !gate.writeVideo(payload, layout: 2, capturedAt: sentAt, windowSource: unavailable, to: writer),
              try gate.writeVideo(payload, layout: 2, capturedAt: sentAt, to: writer)
        else { throw WorkerPipe.Failure.unavailable }
        try writer.close()
        guard try pipe.fileHandleForReading.readToEnd() == payload else { throw WorkerPipe.Failure.unavailable }
    }

    private static func verifyMicrophoneWriteGate() throws {
        let gate = RoomWriteGate()
        let pipe = Pipe()
        let descriptor = pipe.fileHandleForWriting.fileDescriptor
        let flags = fcntl(descriptor, F_GETFL)
        guard flags >= 0 else { throw WorkerPipe.Failure.unavailable }
        func packet() -> RoomMicrophone.Packet {
            let now = CMTimeConvertScale(CMClockGetTime(CMClockGetHostTimeClock()), timescale: 1_000_000_000,
                                         method: .default)
            return .init(pcm: Data(count: 1920), time: now.value)
        }
        let data = Data(count: 1937)
        gate.setMicrophone(1)
        gate.requireLayout(2)
        guard try gate.writeMicrophone(data, packet: packet(), epoch: 1, to: descriptor),
              pipe.fileHandleForReading.availableData.count == data.count
        else { throw WorkerPipe.Failure.unavailable }
        let pending = packet()
        gate.setMicrophone(nil)
        let reader = pipe.fileHandleForReading.fileDescriptor
        let readFlags = fcntl(reader, F_GETFL)
        guard try !gate.writeMicrophone(data, packet: pending, epoch: 1, to: descriptor),
              readFlags >= 0, fcntl(reader, F_SETFL, readFlags | O_NONBLOCK) == 0
        else { throw WorkerPipe.Failure.unavailable }
        var unexpected: UInt8 = 0
        guard Darwin.read(reader, &unexpected, 1) < 0, errno == EAGAIN,
              fcntl(reader, F_SETFL, readFlags) == 0,
              fcntl(descriptor, F_SETFL, flags | O_NONBLOCK) == 0
        else { throw WorkerPipe.Failure.unavailable }
        var saturated = false
        let block = Data(count: 512)
        for _ in 0..<512 {
            let count = block.withUnsafeBytes { Darwin.write(descriptor, $0.baseAddress, $0.count) }
            if count < 0 && errno == EAGAIN { saturated = true; break }
            guard count == block.count else { throw WorkerPipe.Failure.unavailable }
        }
        guard saturated, fcntl(descriptor, F_SETFL, flags) == 0 else { throw WorkerPipe.Failure.unavailable }
        gate.setMicrophone(2)
        guard try !gate.writeMicrophone(data, packet: packet(), epoch: 2, to: descriptor),
              fcntl(descriptor, F_GETFL) & O_NONBLOCK == flags & O_NONBLOCK
        else { throw WorkerPipe.Failure.unavailable }
    }
}
