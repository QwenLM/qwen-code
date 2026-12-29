import CoreMedia
import Foundation
import ScreenCaptureKit

// Stream lifecycle stays on the main actor, and only the sample queue touches frame state.
final class DisplayCapture: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    struct Sample: Sendable {
        let canvas: DisplayCanvas
        let generation: UInt64
        let frames: [DisplayFrameSet.Frame]
        let skew: CMTime
        let observedAt: CMTime

        func fresh(at time: CMTime) -> Bool {
            let maxAge = CMTime(value: 500, timescale: 1_000)
            return time.isNumeric && time >= observedAt
                && frames.allSatisfy { time >= $0.confirmedAt && time - $0.confirmedAt <= maxAge }
        }
    }

    private let queue = DispatchQueue(label: "qwen.skydive.displays")
    private let result = AsyncStream<Sample>.makeStream(bufferingPolicy: .bufferingNewest(1))
    private let canvas: DisplayCanvas
    private let continuous: Bool
    private let stopped: (@MainActor () -> Void)?
    private var frames: DisplayFrameSet
    private var sources: [ObjectIdentifier: UInt32] = [:]
    private var stoppedStreams: Set<ObjectIdentifier> = []
    private var waitingForStart = 0
    private var finished = false
    private var beganAt: CMTime = .zero
    private var lastEligible: CMTime?
    private var lastEmission: CMTime?
    private var lastPublication: CMTime?
    private var lastCaptures: [CMTime] = []
    private var watchdog: DispatchSourceTimer?

    @MainActor private var streams: [SCStream] = []
    @MainActor private var startResults: [AsyncStream<Bool>] = []
    @MainActor private var cancelled = false
    @MainActor private var shutdown: Task<Bool, Never>?
    var samples: AsyncStream<Sample> { result.stream }

    init(canvas: DisplayCanvas, continuous: Bool = false, stopped: (@MainActor () -> Void)? = nil) {
        self.canvas = canvas
        self.continuous = continuous
        self.stopped = stopped
        frames = DisplayFrameSet(canvas: canvas)
    }

    @MainActor
    func take(authorized: @MainActor () -> Bool) async throws -> Sample? {
        defer { cancel() }
        guard try await start(authorized: authorized) else { return nil }
        for await sample in samples {
            if !cancelled, authorized() { return sample }
        }
        return nil
    }

    @MainActor
    func start(authorized: @MainActor () -> Bool) async throws -> Bool {
        guard #available(macOS 14.2, *), !cancelled, streams.isEmpty, authorized() else { return false }
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        let pid = ProcessInfo.processInfo.processIdentifier
        guard !cancelled, authorized() else { return false }
        let selected = try canvas.displays.map { try CaptureUnavailable.display($0.id, in: content.displays) }
        guard let ownApp = content.applications.first(where: { $0.processID == pid }) else { return false }

        var sources: [ObjectIdentifier: UInt32] = [:]
        var prepared: [SCStream] = []
        for (source, display) in zip(canvas.displays, selected) {
            let id = source.id
            guard display.frame == CGDisplayBounds(id), display.frame.size == source.frame.size
            else { return false }
            let filter = SCContentFilter(display: display, excludingApplications: [ownApp], exceptingWindows: [])
            let displayRect = CGRect(origin: .zero, size: display.frame.size)
            guard (filter.contentRect == display.frame || filter.contentRect == displayRect),
                  CGFloat(filter.pointPixelScale) == source.scale
            else { return false }
            filter.includeMenuBar = false
            let config = SCStreamConfiguration()
            config.sourceRect = displayRect
            let size = canvas.captureSize(for: source)
            config.width = Int(size.width)
            config.height = Int(size.height)
            config.pixelFormat = kCVPixelFormatType_32BGRA
            config.colorSpaceName = CGColorSpace.sRGB
            config.preservesAspectRatio = false
            config.minimumFrameInterval = CMTime(value: 1, timescale: 15)
            config.queueDepth = 3
            config.showsCursor = false
            config.capturesAudio = false
            if #available(macOS 15, *) { config.captureMicrophone = false }

            let stream = SCStream(filter: filter, configuration: config, delegate: self)
            try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
            prepared.append(stream)
            sources[ObjectIdentifier(stream)] = id
        }
        guard authorized() else { return false }
        queue.sync {
            self.sources = sources
            self.waitingForStart = sources.count
            self.beganAt = Self.now()
            armWatchdog()
        }
        streams = prepared
        startResults = prepared.map { start($0) }
        return true
    }

    @MainActor
    func changeLayout(_ canvas: DisplayCanvas) -> Bool {
        guard !cancelled, continuous else { return false }
        return queue.sync {
            let now = Self.now()
            guard !finished, frames.changeLayout(canvas, at: now) else { return false }
            beganAt = now
            lastEligible = nil
            lastEmission = nil
            lastPublication = nil
            lastCaptures = []
            return true
        }
    }

    @MainActor
    func withCurrentSample(_ sample: Sample, submit: (() -> Bool)? = nil) -> Bool {
        !cancelled && queue.sync {
            let now = Self.now()
            guard !finished, frames.hasAllDisplays, frames.generation == sample.generation, sample.fresh(at: now)
            else { return false }
            if let submit {
                guard submit() else { return false }
                lastPublication = now
            }
            return true
        }
    }

    @MainActor
    func cancel() {
        _ = stopAndWait()
    }

    @MainActor
    func stopAndWait() -> Task<Bool, Never> {
        if let shutdown { return shutdown }
        cancelled = true
        let candidates = Array(zip(streams, startResults))
        streams.removeAll()
        startResults.removeAll()
        queue.sync { finish() }
        let shutdown = Task { @MainActor in
            var started: [SCStream] = []
            for (stream, result) in candidates {
                var receipt = result.makeAsyncIterator()
                if await receipt.next() == true { started.append(stream) }
            }
            return await stopScreenStreams(started) { stream in
                queue.sync { stoppedStreams.contains(ObjectIdentifier(stream)) }
            }
        }
        self.shutdown = shutdown
        return shutdown
    }

    private func start(_ stream: SCStream) -> AsyncStream<Bool> {
        let result = AsyncStream<Bool>.makeStream(bufferingPolicy: .bufferingNewest(1))
        stream.startCapture { [weak self] error in
            result.continuation.yield(error == nil)
            result.continuation.finish()
            guard let self else {
                if error == nil { stream.stopCapture(completionHandler: nil) }
                return
            }
            self.queue.async {
                guard !self.finished else { return }
                if error != nil {
                    self.finish()
                    return
                }
                self.waitingForStart -= 1
                self.completeIfReady()
            }
        }
        return result.stream
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer buffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard !finished, type == .screen, let display = sources[ObjectIdentifier(stream)] else { return }
        let entries = CMSampleBufferGetSampleAttachmentsArray(buffer, createIfNecessary: false)
            as? [[SCStreamFrameInfo: Any]]
        guard let entries,
              let info = entries.first, let value = info[.status] as? Int,
              let status = SCFrameStatus(rawValue: value),
              let clock = info[.displayTime] as? UInt64, clock > 0
        else {
            if continuous { finish() }
            else { frames.invalidate(display: display) }
            return
        }
        let time = CMClockMakeHostTimeFromSystemUnits(clock)
        guard status == .complete || status == .started || status == .idle else {
            if continuous { finish() }
            else { frames.invalidate(display: display, at: time) }
            return
        }
        if continuous, status != .idle, (!buffer.isValid || buffer.imageBuffer == nil) {
            finish()
            return
        }
        frames.record(display: display, at: time,
                      pixels: buffer.isValid ? buffer.imageBuffer : nil, unchanged: status == .idle)
        completeIfReady()
    }

    func stream(_ stream: SCStream, didStopWithError error: any Error) {
        let stopped = ObjectIdentifier(stream)
        queue.async { [weak self] in
            self?.stoppedStreams.insert(stopped)
            self?.finish()
        }
    }

    private func completeIfReady() {
        let now = Self.now()
        guard waitingForStart == 0, let sample = frames.aligned(at: now, forVideo: continuous)
        else { return }
        lastEligible = now
        let captures = sample.frames.map(\.capturedAt)
        if let lastEmission {
            let elapsed = now - lastEmission
            guard elapsed >= CMTime(value: 1, timescale: 15),
                  lastCaptures != captures || elapsed >= CMTime(value: 3, timescale: 4)
            else { return }
        }
        lastEmission = now
        lastCaptures = captures
        result.continuation.yield(Sample(canvas: frames.canvas, generation: frames.generation, frames: sample.frames,
                                         skew: sample.skew, observedAt: now))
        if !continuous { finish() }
    }

    private func armWatchdog() {
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + .milliseconds(250), repeating: .milliseconds(250))
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            if self.hasTimedOut(at: Self.now()) { self.finish() }
        }
        watchdog = timer
        timer.resume()
    }

    private func hasTimedOut(at now: CMTime) -> Bool {
        let oneSecond = CMTime(value: 1, timescale: 1)
        if let lastEligible, now - lastEligible >= oneSecond { return true }
        let progress = continuous ? lastPublication : lastEligible
        let limit = progress == nil ? CMTime(value: 3, timescale: 1) : oneSecond
        return now - (progress ?? beganAt) >= limit
    }

    private static func now() -> CMTime { CMClockGetTime(CMClockGetHostTimeClock()) }

    private func finish() {
        guard !finished else { return }
        finished = true
        watchdog?.cancel()
        watchdog = nil
        sources.removeAll()
        frames = DisplayFrameSet(canvas: canvas)
        result.continuation.finish()
        if continuous {
            DispatchQueue.main.async { [weak self] in
                guard let self, !self.cancelled else { return }
                self.cancel()
                self.stopped?()
            }
        }
    }
}

#if SKYDIVE_TEST
extension DisplayCapture {
    @MainActor
    func verifyPublicationProgress(_ buffers: [UInt32: CVPixelBuffer], switchingTo updated: DisplayCanvas) {
        func nextSample() -> Sample {
            queue.sync {
                let now = Self.now()
                for display in frames.canvas.displays {
                    frames.record(display: display.id, at: now, pixels: buffers[display.id], unchanged: false)
                }
                let aligned = frames.aligned(at: now, forVideo: true)!
                lastEligible = now
                return Sample(canvas: frames.canvas, generation: frames.generation, frames: aligned.frames,
                              skew: aligned.skew, observedAt: now)
            }
        }

        queue.sync { beganAt = Self.now() }
        let original = nextSample()
        precondition(withCurrentSample(original))
        precondition(!withCurrentSample(original) { false })
        queue.sync {
            precondition(lastPublication == nil)
            let deadline = beganAt + CMTime(value: 3, timescale: 1)
            lastEligible = deadline
            precondition(hasTimedOut(at: deadline))
        }

        precondition(withCurrentSample(nextSample()) { true })
        let published = queue.sync { lastPublication! }
        precondition(!withCurrentSample(nextSample()) { false })
        queue.sync {
            precondition(lastPublication == published)
            let deadline = published + CMTime(value: 1, timescale: 1)
            lastEligible = deadline - CMTime(value: 100, timescale: 1_000)
            precondition(!hasTimedOut(at: deadline - CMTime(value: 1, timescale: 1_000)))
            precondition(hasTimedOut(at: deadline))
        }

        precondition(changeLayout(updated))
        precondition(!withCurrentSample(original) { preconditionFailure("An old layout reached the sender") })
        let switched = nextSample()
        precondition(!withCurrentSample(switched) { false } && queue.sync { lastPublication == nil })
        precondition(withCurrentSample(switched) { true } && queue.sync { lastPublication != nil })
    }
}
#endif

@MainActor
func stopScreenStreams(_ candidates: [SCStream], stoppedBySystem: (SCStream) -> Bool) async -> Bool {
    let streams = candidates.filter { !stoppedBySystem($0) }
    let stops = streams.map { stream in
        let result = AsyncStream<Bool>.makeStream(bufferingPolicy: .bufferingNewest(1))
        stream.stopCapture { error in
            result.continuation.yield(error == nil)
            result.continuation.finish()
        }
        return result.stream
    }
    var stopped = true
    for (stream, stop) in zip(streams, stops) {
        var receipt = stop.makeAsyncIterator()
        if await receipt.next() != true, !stoppedBySystem(stream) {
            // The system may report its stop just after the explicit request returns an error.
            try? await Task.sleep(nanoseconds: 100_000_000)
            if !stoppedBySystem(stream) { stopped = false }
        }
    }
    return stopped
}
