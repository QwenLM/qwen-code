import CoreMedia
import CoreVideo
import Foundation
import ScreenCaptureKit

final class LiveFrameSource: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    // The stream owns the finished buffer. Consumers only read its pixels.
    struct Frame: @unchecked Sendable {
        let pixels: CVPixelBuffer
        let time: Int64
    }

    private let queue = DispatchQueue(label: "qwen.skydive.screen")
    private let lock = NSLock()
    private let result = AsyncStream<Frame>.makeStream(bufferingPolicy: .bufferingNewest(1))
    @MainActor private var stream: SCStream?
    @MainActor private var starting: Task<Void, Error>?
    @MainActor private var shutdown: Task<Bool, Never>?
    @MainActor private var lastSubmittedTime: Int64 = 0
    #if SKYDIVE_TEST
    @MainActor private var fixtureStop: (() async -> Bool)?
    #endif
    private var admission: CaptureAdmission = .pending
    private var crop: LiveWindowCrop?
    private var stoppedBySystem = false

    var samples: AsyncStream<Frame> { result.stream }
    var isAdmitting: Bool { lock.withLock { admission == .allowed } }

    func acceptsInkCrop(_ crop: LiveWindowCrop) -> Bool {
        lock.withLock { admission == .allowed && self.crop == crop }
    }

    @MainActor
    func start(display: UInt32, window: UInt32, owner: pid_t, quartzFrame: CGRect,
               geometry: PictureGeometry, maximumHeight: CGFloat, waitForWindowFrame: Bool = false,
               authorized: () -> Bool) async throws -> Bool {
        guard #available(macOS 14.2, *), authorized(),
              let crop = LiveWindowCrop(geometry: geometry, maximumHeight: maximumHeight),
              let filter = try await PictureCapture.filter(displayID: display, windowID: window,
                                                           ownerPID: owner, quartzWindowFrame: quartzFrame,
                                                           geometry: geometry, waitForWindowFrame: waitForWindowFrame,
                                                           mayCapture: authorized),
              authorized(), prepare(crop)
        else { return false }
        let config = SCStreamConfiguration()
        config.sourceRect = crop.sourceRect
        config.width = crop.width
        config.height = crop.height
        config.pixelFormat = LiveWindowCrop.pixelFormat
        config.preservesAspectRatio = false
        config.minimumFrameInterval = CMTime(value: 1, timescale: 12)
        config.queueDepth = 3
        config.capturesAudio = false
        config.showsCursor = false
        config.includeChildWindows = false
        if #available(macOS 15, *) { config.captureMicrophone = false }

        let next = SCStream(filter: filter, configuration: config, delegate: self)
        try next.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        stream = next
        let starting = Task { @MainActor in
            guard stream === next else { throw CancellationError() }
            try await next.startCapture()
        }
        self.starting = starting
        do {
            try await starting.value
            guard authorized(), stream === next, openAdmission() else {
                stop()
                return false
            }
            self.starting = nil
            return true
        } catch {
            finish(stoppedBySystem: true)
            stop()
            throw error
        }
    }

    private func prepare(_ crop: LiveWindowCrop) -> Bool {
        lock.withLock {
            guard admission == .pending, self.crop == nil else { return false }
            self.crop = crop
            return true
        }
    }

    private func openAdmission() -> Bool {
        lock.withLock {
            guard crop != nil else { return false }
            admission.allow()
            return admission == .allowed
        }
    }

    @MainActor
    @discardableResult
    func submitIfCurrent(_ frame: Frame, _ submit: () -> Bool) -> Bool {
        let time = CMTimeConvertScale(CMClockGetTime(CMClockGetHostTimeClock()), timescale: 1_000_000_000,
                                      method: .default)
        return lock.withLock {
            guard time.isNumeric, frame.time > lastSubmittedTime,
                  admission.admits(capturedAt: frame.time, now: time.value), submit() else { return false }
            lastSubmittedTime = frame.time
            return true
        }
    }

    @MainActor
    @discardableResult
    func stop() -> Task<Bool, Never> {
        if let shutdown { return shutdown }
        finish()
        let stream = self.stream
        let starting = self.starting
        self.stream = nil
        self.starting = nil
        let shutdown = Task { @MainActor in
            #if SKYDIVE_TEST
            if let fixtureStop { return await fixtureStop() }
            #endif
            guard let stream else { return true }
            if let starting {
                do { try await starting.value } catch { return true }
            }
            return await stopScreenStreams([stream]) { _ in lock.withLock { stoppedBySystem } }
        }
        self.shutdown = shutdown
        return shutdown
    }

    func stream(_ stream: SCStream, didStopWithError error: any Error) {
        finish(stoppedBySystem: true)
    }

    private func finish(stoppedBySystem: Bool = false) {
        lock.withLock {
            self.stoppedBySystem = self.stoppedBySystem || stoppedBySystem
            admission = .closed
            result.continuation.finish()
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false)
                as? [[SCStreamFrameInfo: Any]],
              let value = attachments.first?[.status] as? Int, let status = SCFrameStatus(rawValue: value)
        else { return }
        receive(status, pixels: sampleBuffer.isValid ? sampleBuffer.imageBuffer : nil, at: sampleBuffer.presentationTimeStamp)
    }

    private func receive(_ status: SCFrameStatus, pixels: CVPixelBuffer?, at timestamp: CMTime) {
        switch status {
        case .blank, .suspended, .stopped:
            finish()
            return
        case .started, .complete:
            break
        case .idle:
            return
        @unknown default:
            return
        }
        guard let pixels else { return }
        let time = CMTimeConvertScale(timestamp, timescale: 1_000_000_000, method: .default)
        guard time.isNumeric, time.value > 0 else { return }
        lock.withLock {
            // A static source can deliver its only new frame before startCapture returns.
            if admission != .closed, crop?.accepts(pixels) == true {
                result.continuation.yield(Frame(pixels: pixels, time: time.value))
            }
        }
    }

    #if SKYDIVE_TEST
    static func fixture(crop: LiveWindowCrop) -> LiveFrameSource {
        let source = LiveFrameSource()
        precondition(source.prepare(crop) && source.openAdmission())
        return source
    }

    @MainActor
    func startFixture(crop: LiveWindowCrop, stop: (() async -> Bool)?) -> Bool {
        guard prepare(crop), openAdmission() else { return false }
        fixtureStop = stop
        return true
    }

    func sendFixture(_ pixels: CVPixelBuffer) {
        receive(.complete, pixels: pixels, at: CMClockGetTime(CMClockGetHostTimeClock()))
    }

    @MainActor
    static func verifySourceRevocation() async {
        let rect = CGRect(x: 0, y: 0, width: 320, height: 240)
        let geometry = PictureGeometry(display: rect, workArea: rect, window: rect)!
        let crop = LiveWindowCrop(geometry: geometry, maximumHeight: 1600)!
        var buffer: CVPixelBuffer?
        precondition(CVPixelBufferCreate(kCFAllocatorDefault, crop.width, crop.height, LiveWindowCrop.pixelFormat,
                                         nil, &buffer) == kCVReturnSuccess)
        let pixels = buffer!

        for status: SCFrameStatus in [.blank, .suspended, .stopped] {
            let pending = LiveFrameSource()
            precondition(pending.prepare(crop))
            pending.receive(status, pixels: nil, at: .invalid)
            precondition(!pending.openAdmission(), "A source lost during startup became active")

            let source = LiveFrameSource()
            precondition(source.prepare(crop))
            let now = CMClockGetTime(CMClockGetHostTimeClock())
            source.receive(.started, pixels: pixels, at: now)
            let at = CMTimeConvertScale(now, timescale: 1_000_000_000, method: .default).value
            precondition(!source.submitIfCurrent(.init(pixels: pixels, time: at), { preconditionFailure("Before confirmation") }))
            source.receive(.idle, pixels: nil, at: now)
            precondition(source.openAdmission())
            source.receive(.idle, pixels: nil, at: now)
            precondition(source.isAdmitting, "A static window lost its sharing grant")

            source.receive(status, pixels: nil, at: .invalid)
            precondition(!source.isAdmitting)
            source.receive(.complete, pixels: pixels, at: CMClockGetTime(CMClockGetHostTimeClock()))
            var frames = source.samples.makeAsyncIterator()
            guard let queued = await frames.next() else { preconditionFailure("The first frame was not buffered") }
            precondition(queued.time == at, "A late complete frame replaced the buffered frame")
            precondition(!source.submitIfCurrent(queued, { preconditionFailure("A retired frame reached the sender") }))
            let late = await frames.next()
            precondition(late == nil, "The retired source continued to yield frames")
        }
    }
    #endif
}
