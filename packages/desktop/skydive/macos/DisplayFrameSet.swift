import CoreMedia
import CoreVideo

struct DisplayFrameSet {
    // Retaining the buffer keeps the capture surface alive. Consumers only read it.
    struct Frame: @unchecked Sendable {
        let pixels: CVPixelBuffer
        let capturedAt: CMTime
        let confirmedAt: CMTime
    }

    private(set) var canvas: DisplayCanvas
    private(set) var generation: UInt64 = 0
    private var confirmedAfter: CMTime = .zero
    private var latest: [UInt32: Frame] = [:]
    private var eventTime: [UInt32: CMTime] = [:]

    var hasAllDisplays: Bool { latest.count == canvas.displays.count }

    init(canvas: DisplayCanvas) { self.canvas = canvas }

    mutating func changeLayout(_ canvas: DisplayCanvas, at time: CMTime) -> Bool {
        guard time.isNumeric, time > confirmedAfter, self.canvas.displays == canvas.displays,
              self.canvas != canvas
        else { return false }
        self.canvas = canvas
        confirmedAfter = time
        generation += 1
        return true
    }

    mutating func record(display: UInt32, at time: CMTime, pixels: CVPixelBuffer?, unchanged: Bool) {
        guard time.isNumeric, time > .zero,
              let source = canvas.displays.first(where: { $0.id == display }),
              eventTime[display].map({ time > $0 }) ?? true
        else { return }
        eventTime[display] = time
        let size = canvas.captureSize(for: source)
        if unchanged {
            if let previous = latest[display] {
                latest[display] = Frame(pixels: previous.pixels, capturedAt: previous.capturedAt, confirmedAt: time)
            }
        } else if let pixels,
                  CVPixelBufferGetWidth(pixels) == Int(size.width), CVPixelBufferGetHeight(pixels) == Int(size.height) {
            latest[display] = Frame(pixels: pixels, capturedAt: time, confirmedAt: time)
        } else {
            latest[display] = nil
        }
    }

    mutating func invalidate(display: UInt32, at time: CMTime? = nil) {
        latest[display] = nil
        if let time, time.isNumeric, time > (eventTime[display] ?? .zero) {
            eventTime[display] = time
        }
    }

    func aligned(at now: CMTime, forVideo: Bool = false) -> (frames: [Frame], skew: CMTime)? {
        let frames = canvas.tiles.compactMap { latest[$0.display.id] }
        let maxAge = CMTime(value: 500, timescale: 1_000)
        guard frames.count == canvas.tiles.count, let primary = frames.first, now.isNumeric else { return nil }
        let anchor = forVideo ? primary.confirmedAt : primary.capturedAt
        guard anchor >= confirmedAfter,
              now - anchor <= maxAge,
              frames.allSatisfy({ $0.confirmedAt >= confirmedAfter && now >= $0.confirmedAt && now - $0.confirmedAt <= maxAge })
        else { return nil }
        // An idle event extends the interval of unchanged pixels without creating a new capture.
        let times = frames.map { min(max(anchor, $0.capturedAt), $0.confirmedAt) }
        guard let oldest = times.min(), let newest = times.max(),
              newest - oldest <= CMTime(value: 100, timescale: 1_000)
        else { return nil }
        return (frames, newest - oldest)
    }
}
