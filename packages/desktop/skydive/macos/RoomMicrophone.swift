#if canImport(LiveKitWebRTC)
import AVFoundation
import CoreMedia
import Foundation

final class RoomMicrophone: NSObject, AVCaptureAudioDataOutputSampleBufferDelegate, @unchecked Sendable {
    struct Packet: Sendable {
        let pcm: Data
        let time: Int64

        var isFresh: Bool {
            let now = RoomMicrophone.nanoseconds(CMClockGetTime(CMClockGetHostTimeClock()))
            return now.map { $0 >= time && $0 - time <= 100_000_000 } ?? false
        }
    }

    private let queue = DispatchQueue(label: "org.qwen.skydive.room-microphone")
    private let lock = NSLock()
    private var accepting = true
    private let session = AVCaptureSession()
    private let device: AVCaptureDevice
    private let samples = AsyncStream<Packet>.makeStream(bufferingPolicy: .bufferingNewest(1))
    private var buffered = Data()
    private var bufferedAt: Int64 = 0
    private var nextTime: Int64?

    var packets: AsyncStream<Packet> { samples.stream }

    init(device: AVCaptureDevice) {
        self.device = device
    }

    func start() {
        queue.async {
            guard self.isAuthorized else { self.samples.continuation.finish(); return }
            do {
                let input = try AVCaptureDeviceInput(device: self.device)
                let output = AVCaptureAudioDataOutput()
                output.audioSettings = [
                    AVFormatIDKey: kAudioFormatLinearPCM,
                    AVSampleRateKey: 48_000,
                    AVNumberOfChannelsKey: 1,
                    AVLinearPCMBitDepthKey: 16,
                    AVLinearPCMIsBigEndianKey: false,
                    AVLinearPCMIsFloatKey: false,
                    AVLinearPCMIsNonInterleaved: false,
                ]
                guard self.session.canAddInput(input) else { throw WorkerPipe.Failure.unavailable }
                self.session.addInput(input)
                guard self.session.canAddOutput(output) else { throw WorkerPipe.Failure.unavailable }
                self.session.addOutput(output)
                output.setSampleBufferDelegate(self, queue: self.queue)
                guard self.isAuthorized else { throw WorkerPipe.Failure.unavailable }
                self.session.startRunning()
                if !self.session.isRunning { throw WorkerPipe.Failure.unavailable }
            } catch {
                self.samples.continuation.finish()
            }
        }
    }

    func close() -> Task<Void, Never> {
        lock.withLock { accepting = false }
        samples.continuation.finish()
        return Task {
            await withCheckedContinuation { continuation in
                queue.async {
                    if self.session.isRunning { self.session.stopRunning() }
                    self.buffered.removeAll()
                    continuation.resume()
                }
            }
        }
    }

    private var isAuthorized: Bool {
        lock.withLock { accepting } && AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
            && device.isConnected && AVCaptureDevice.default(for: .audio)?.uniqueID == device.uniqueID
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput sample: CMSampleBuffer,
                       from connection: AVCaptureConnection) {
        guard isAuthorized else { samples.continuation.finish(); return }
        guard let clock = session.synchronizationClock,
              let time = Self.nanoseconds(CMSyncConvertTime(CMSampleBufferGetPresentationTimeStamp(sample),
                                                            from: clock, to: CMClockGetHostTimeClock())),
              let description = CMSampleBufferGetFormatDescription(sample),
              let format = CMAudioFormatDescriptionGetStreamBasicDescription(description)?.pointee,
              format.mFormatID == kAudioFormatLinearPCM, format.mSampleRate == 48_000,
              format.mChannelsPerFrame == 1, format.mBytesPerFrame == 2, format.mBitsPerChannel == 16,
              format.mFormatFlags & (kAudioFormatFlagIsFloat | kAudioFormatFlagIsBigEndian) == 0,
              format.mFormatFlags & kAudioFormatFlagIsSignedInteger != 0,
              let block = CMSampleBufferGetDataBuffer(sample)
        else { samples.continuation.finish(); return }
        let frames = CMSampleBufferGetNumSamples(sample)
        guard (1...9_600).contains(frames), CMBlockBufferGetDataLength(block) == frames * 2 else {
            samples.continuation.finish()
            return
        }
        if let nextTime, abs(time - nextTime) > 2_000_000 { buffered.removeAll(keepingCapacity: true) }
        nextTime = time + Int64(frames) * 1_000_000_000 / 48_000
        if buffered.isEmpty { bufferedAt = time }
        let byteCount = frames * 2
        var pcm = Data(count: byteCount)
        let copied = pcm.withUnsafeMutableBytes { bytes in
            guard let base = bytes.baseAddress else { return kCMBlockBufferBadLengthParameterErr }
            return CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: byteCount, destination: base)
        }
        guard copied == kCMBlockBufferNoErr else { samples.continuation.finish(); return }
        buffered.append(pcm)
        while buffered.count >= 1_920 {
            let packet = Packet(pcm: Data(buffered.prefix(1_920)), time: bufferedAt)
            buffered.removeFirst(1_920)
            bufferedAt += 20_000_000
            if packet.isFresh && lock.withLock({ accepting }) { samples.continuation.yield(packet) }
        }
    }

    private static func nanoseconds(_ timestamp: CMTime) -> Int64? {
        let ns = CMTimeConvertScale(timestamp, timescale: 1_000_000_000, method: .default)
        return ns.isNumeric && ns.value >= 1_000 && ns.value < Int64.max / 2 ? ns.value : nil
    }
}
#endif
