import AVFoundation
#if SKYDIVE_TEST
import os
#endif

@MainActor
final class RoomSpeaker {
    private let engine = AVAudioEngine()
    private let player = AVAudioPlayerNode()
    private let format: AVAudioFormat
    private var pending = 0

    init() throws {
        guard let format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1) else {
            throw WorkerPipe.Failure.unavailable
        }
        self.format = format
        engine.attach(player)
        engine.connect(player, to: engine.mainMixerNode, format: format)
        try engine.start()
        player.play()
    }

    func play(_ pcm: Data) {
        guard pending < 3, engine.isRunning, pcm.count == 1920,
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 960),
              let samples = buffer.floatChannelData?.pointee else { return }
        buffer.frameLength = 960
        pcm.withUnsafeBytes { bytes in
            for index in 0..<960 {
                let sample = bytes.loadUnaligned(fromByteOffset: index * 2, as: Int16.self)
                samples[index] = Float(Int16(littleEndian: sample)) / 32_768
            }
        }
        pending += 1
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            Task { @MainActor in self?.pending -= 1 }
        }
    }

    func stop() {
        player.stop()
        engine.stop()
    }

    #if SKYDIVE_TEST
    private struct CheckFailure: LocalizedError {
        let errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }

    func observeMixerForTest(volume: Float, frequency: Double? = nil) -> OSAllocatedUnfairLock<Bool> {
        let mixer = engine.mainMixerNode
        mixer.outputVolume = volume
        let rendered = OSAllocatedUnfairLock(initialState: false)
        mixer.installTap(onBus: 0, bufferSize: 960, format: nil) { buffer, _ in
            guard let samples = buffer.floatChannelData?.pointee else { return }
            let count = Int(buffer.frameLength)
            guard count > 1, (0..<count).contains(where: { abs(samples[$0]) > 0.004 }) else { return }
            if let frequency {
                let step = 2 * Double.pi * frequency / buffer.format.sampleRate
                var real = 0.0
                var imaginary = 0.0
                var energy = 0.0
                for index in 0..<count {
                    let sample = Double(samples[index])
                    let phase = Double(index) * step
                    real += sample * cos(phase)
                    imaginary += sample * sin(phase)
                    energy += sample * sample
                }
                guard 2 * (real * real + imaginary * imaginary) >= 0.6 * Double(count) * energy else { return }
            }
            rendered.withLock { $0 = true }
        }
        return rendered
    }

    var stoppedForTest: Bool { !engine.isRunning && !player.isPlaying }

    static func verifyOutput() async throws {
        let speaker = try RoomSpeaker()
        defer { speaker.stop() }
        let rendered = speaker.observeMixerForTest(volume: 1)
        defer { speaker.engine.mainMixerNode.removeTap(onBus: 0) }

        let samples = (0..<960).map { index in
            Int16((sin(Double(index) * 2 * .pi * 450 / 48_000) * 500).rounded()).littleEndian
        }
        let pcm = samples.withUnsafeBytes { Data($0) }
        speaker.play(Data(repeating: 0, count: pcm.count - 1))
        guard speaker.pending == 0 else { throw CheckFailure("Malformed PCM reached the queue.") }
        for _ in 0..<4 { speaker.play(pcm) }
        guard speaker.pending == 3 else { throw CheckFailure("The playback queue did not cap at three frames.") }

        let deadline = ContinuousClock.now + .seconds(3)
        while speaker.pending != 0 || !rendered.withLock({ $0 }) {
            guard ContinuousClock.now < deadline else {
                throw CheckFailure("The default audio device did not render and finish the test signal.")
            }
            try await Task.sleep(for: .milliseconds(10))
        }
        guard speaker.engine.outputNode.lastRenderTime?.isSampleTimeValid == true else {
            throw CheckFailure("The output node did not report device rendering.")
        }
        speaker.play(pcm)
        guard speaker.pending == 1 else { throw CheckFailure("No queued frame was available to stop.") }
        speaker.stop()
        let pending = speaker.pending
        speaker.play(pcm)
        guard speaker.stoppedForTest, speaker.pending == pending else {
            throw CheckFailure("The stopped audio engine accepted another frame.")
        }
    }
    #endif
}
