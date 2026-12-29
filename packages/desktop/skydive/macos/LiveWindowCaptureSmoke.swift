import AppKit
import CoreMedia
import CoreVideo
import Metal
import ScreenCaptureKit

@main
enum LiveWindowCaptureSmoke {
    private struct Failure: LocalizedError {
        let errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }

    @MainActor
    static func main() async {
        guard #available(macOS 14.2, *), CGPreflightScreenCaptureAccess() else {
            fputs("Live capture smoke requires macOS 14.2 and existing screen-recording permission.\n", stderr)
            exit(77)
        }
        let deadline = DispatchWorkItem {
            fputs("The single-window capture smoke exceeded its deadline.\n", stderr)
            exit(124)
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + 30, execute: deadline)
        defer { deadline.cancel() }
        let source = LiveFrameSource()
        do {
            try await verify(source)
            guard await source.stop().value else { throw Failure("The capture stream did not stop.") }
            print("Fresh single-window capture and local H.264 decode excluded the composited Ink overlay.")
            print("The translated window kept its marker after stopping the old stream and starting the new crop.")
        } catch {
            _ = await source.stop().value
            fputs("\(error.localizedDescription)\n", stderr)
            exit(1)
        }
    }

    @MainActor
    @available(macOS 14.2, *)
    private static func verify(_ source: LiveFrameSource) async throws {
        let app = NSApplication.shared
        _ = app.setActivationPolicy(.accessory)
        app.finishLaunching()
        guard let screen = NSScreen.main,
              let display = (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value,
              let device = MTLCreateSystemDefaultDevice(), let renderer = InkMetalRenderer(device: device)
        else { throw Failure("The capture smoke needs a local AppKit screen and Metal.") }
        let work = screen.visibleFrame
        let target = NSPanel(contentRect: CGRect(x: work.midX - 150, y: work.midY - 110, width: 300, height: 220),
                             styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        defer { target.close() }
        target.level = .normal
        target.hasShadow = false
        target.isOpaque = true
        target.ignoresMouseEvents = true
        target.sharingType = .readOnly
        let fiducial = NSView(frame: CGRect(x: 34, y: 160, width: 28, height: 18))
        fiducial.wantsLayer = true
        fiducial.layer?.backgroundColor = CGColor(gray: 0, alpha: 1)
        target.contentView?.addSubview(fiducial)
        func hostTime() -> Int64 {
            CMTimeConvertScale(CMClockGetTime(CMClockGetHostTimeClock()), timescale: 1_000_000_000,
                               method: .default).value
        }
        func paint(_ white: CGFloat) -> Int64 {
            let before = hostTime()
            target.backgroundColor = NSColor(white: white, alpha: 1)
            target.display()
            return before
        }
        _ = paint(0.87)
        target.orderFrontRegardless()
        guard let anchor = ownedInkAnchor(for: target),
              let geometry = PictureGeometry(display: screen.frame, workArea: work, window: target.frame),
              let crop = LiveWindowCrop(geometry: geometry, maximumHeight: 1600)
        else { throw Failure("Could not resolve the test window identity and geometry.") }
        let scale = screen.backingScaleFactor
        func approved(_ expected: PictureGeometry) -> Bool {
            guard CGPreflightScreenCaptureAccess(), target.isVisible, ownedInkAnchor(for: target) == anchor,
                  let current = target.screen,
                  (current.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == display,
                  current.backingScaleFactor == scale
            else { return false }
            return PictureGeometry(display: current.frame, workArea: current.visibleFrame, window: target.frame) == expected
        }
        let authorized = { approved(geometry) }
        let (_, owned) = try await captureSources(display: display, anchors: [anchor], authorized: authorized)
        guard let still = try await PictureCapture.take(displayID: display, windowID: anchor.window,
                                                         ownerPID: anchor.pid, quartzWindowFrame: owned[0].frame,
                                                         geometry: geometry, mayCapture: authorized),
              let marker = luma(in: still.image, x: 0.14, y: 0.21),
              let background = luma(in: still.image, x: 0.14, y: 0.79),
              Int(marker) + 50 < Int(background)
        else { throw Failure("Picture did not capture the expected upper-left marker in the approved crop.") }
        guard try await source.start(display: display, window: anchor.window, owner: anchor.pid,
                                     quartzFrame: owned[0].frame, geometry: geometry, maximumHeight: 1600,
                                     authorized: authorized)
        else { throw Failure("Could not start the production single-window capture.") }
        let timeout = Task { @MainActor in
            do { try await Task.sleep(for: .seconds(12)) } catch { return }
            _ = await source.stop().value
        }
        defer { timeout.cancel() }

        var frames = source.samples.makeAsyncIterator()
        func next(after time: Int64, _ accepts: (Int) -> Bool) async throws -> (CVPixelBuffer, CaptureRaster) {
            while let sample = await frames.next() {
                guard sample.time > time, authorized(), source.submitIfCurrent(sample, { true }) else { continue }
                let frame = try CaptureRaster(sample.pixels)
                if accepts(frame.meanLuma) { return (sample.pixels, frame) }
            }
            throw Failure("No fresh frame matched the target's next color.")
        }

        let (_, dark) = try await next(after: paint(0.22)) { (40...115).contains($0) }
        let (cleanPixels, light) = try await next(after: paint(0.72)) { $0 > dark.meanLuma + 45 }
        guard light.luma(x: 0.14, y: 0.21) + 50 < light.luma(x: 0.14, y: 0.79)
        else { throw Failure("The live crop did not contain the expected upper-left marker.") }
        let cleanDecoded = try CaptureRaster(CanvasCodecCheck.roundTrip(cleanPixels))
        let now = ProcessInfo.processInfo.systemUptime
        var lines = LiveLineInk()
        lines.setAvailable(true)
        _ = lines.receive(["type": "response.created", "response": ["id": "capture"]], now: now)
        let commands = """
            skydive-lines/1
            PEN p
            POINT p 2000 3200 350 0
            POINT p 6700 6500 900 16
            END p
            ARROW 2800 2100 7600 2400
            LABEL 5000 5200 "Capture test"

            """
        guard case .snapshot(let mark)? = lines.receive([
            "type": "response.text.delta", "response_id": "capture", "item_id": "ink",
            "output_index": 0, "content_index": 0, "event_id": "first", "delta": commands
        ], now: now)
        else { throw Failure("Could not parse the fixture's Live Ink.") }
        let binding = UUID()
        let overlay = LiveWindowInk(renderer: renderer, crop: crop, anchor: anchor,
                                    observation: binding, snapshot: mark) {
            guard authorized() else { return nil }
            return LiveWindowInk.Target(anchor: anchor, observation: binding, frame: target.frame,
                                        approvedArea: work, captureExcluded: true)
        }
        defer { overlay.retire() }
        guard overlay.update(mark, from: binding)
        else { throw Failure("Could not present the native Ink overlay.") }
        let native = overlay.nativePanelForTest
        try await verifyPositiveControl(display: display, target: target, overlay: native,
                                        crop: crop, region: geometry.region, authorized: authorized)

        let (_, currentDark) = try await next(after: paint(0.22)) { abs($0 - dark.meanLuma) <= 3 }
        let (currentPixels, currentLight) = try await next(after: paint(0.72)) { abs($0 - light.meanLuma) <= 3 }
        let currentDecoded = try CaptureRaster(CanvasCodecCheck.roundTrip(currentPixels))
        guard native.isVisible, native.sharingType == .none,
              try dark.changedBytes(from: currentDark, tolerance: 2) == 0,
              try light.changedBytes(from: currentLight, tolerance: 2) == 0,
              try cleanDecoded.changedBytes(from: currentDecoded, tolerance: 4) == 0
        else { throw Failure("The live or decoded frame changed with the Ink visible.") }

        overlay.retire()
        let moved = target.frame.offsetBy(dx: 20, dy: 0)
        target.setFrameOrigin(moved.origin)
        guard let movedGeometry = PictureGeometry(display: screen.frame, workArea: work, window: target.frame),
              movedGeometry.isTranslation(of: geometry), movedGeometry.sourceRect != geometry.sourceRect,
              !authorized(), await source.stop().value, !source.isAdmitting
        else { throw Failure("Could not retire the original crop after translating the fixture window.") }
        let movedAuthorized = { approved(movedGeometry) }
        let movedQuartz = owned[0].frame.offsetBy(dx: movedGeometry.window.minX - geometry.window.minX,
                                                   dy: geometry.window.minY - movedGeometry.window.minY)
        let replacement = LiveFrameSource()
        do {
            guard try await replacement.start(display: display, window: anchor.window, owner: anchor.pid,
                                              quartzFrame: movedQuartz, geometry: movedGeometry,
                                              maximumHeight: 1600, waitForWindowFrame: true, authorized: movedAuthorized)
            else { throw Failure("Could not start capture of the translated crop.") }
            let cutoff = paint(0.22)
            var cleanCrop = false
            for await sample in replacement.samples {
                guard movedAuthorized(), sample.time > cutoff,
                      replacement.submitIfCurrent(sample, { true }) else { continue }
                let shifted = try CaptureRaster(sample.pixels)
                guard abs(shifted.meanLuma - dark.meanLuma) <= 3 else { continue }
                let decoded = try CaptureRaster(CanvasCodecCheck.roundTrip(sample.pixels))
                cleanCrop = shifted.luma(x: 0.14, y: 0.21) + 25 < shifted.luma(x: 0.14, y: 0.79)
                    && decoded.luma(x: 0.14, y: 0.21) + 25 < decoded.luma(x: 0.14, y: 0.79)
                break
            }
            guard await replacement.stop().value, cleanCrop
            else { throw Failure("The translated live crop did not preserve the expected marker.") }
        } catch {
            _ = await replacement.stop().value
            throw error
        }
    }

    private static func luma(in image: CGImage, x: CGFloat, y: CGFloat) -> UInt8? {
        let point = CGRect(x: floor(x * CGFloat(image.width)), y: floor(y * CGFloat(image.height)),
                           width: 1, height: 1)
        guard let pixel = image.cropping(to: point) else { return nil }
        var luminance: UInt8 = 0
        let sample = withUnsafeMutableBytes(of: &luminance) { bytes in
            guard let context = CGContext(data: bytes.baseAddress, width: 1, height: 1, bitsPerComponent: 8,
                                          bytesPerRow: 1, space: CGColorSpaceCreateDeviceGray(),
                                          bitmapInfo: CGImageAlphaInfo.none.rawValue)
            else { return false }
            context.draw(pixel, in: CGRect(x: 0, y: 0, width: 1, height: 1))
            return true
        }
        return sample ? luminance : nil
    }

    @MainActor
    @available(macOS 14.2, *)
    private static func captureSources(
        display: UInt32, anchors: [InkAnchor], authorized: () -> Bool
    ) async throws -> (SCDisplay, [SCWindow]) {
        let deadline = ContinuousClock.now + .seconds(2)
        var foundAllWindows = false
        repeat {
            guard authorized() else { throw Failure("Capture consent or fixture geometry changed.") }
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            guard authorized() else { throw Failure("Capture consent or fixture geometry changed.") }
            let windows = anchors.compactMap { anchor in
                content.windows.first {
                    $0.windowID == anchor.window && $0.owningApplication?.processID == anchor.pid && $0.isOnScreen
                }
            }
            foundAllWindows = windows.count == anchors.count
            if foundAllWindows, let screen = content.displays.first(where: {
                $0.displayID == display && $0.frame == CGDisplayBounds(display)
            }) {
                return (screen, windows)
            }
            try await Task.sleep(for: .milliseconds(100))
        } while ContinuousClock.now < deadline
        if foundAllWindows { throw CaptureUnavailable.approvedDisplay }
        throw Failure("ScreenCaptureKit did not enumerate the fixture's own visible windows.")
    }

    @MainActor
    @available(macOS 14.2, *)
    private static func verifyPositiveControl(
        display: UInt32, target: NSPanel, overlay: NSPanel, crop: LiveWindowCrop, region: CGRect, authorized: () -> Bool
    ) async throws {
        guard overlay.isVisible, overlay.sharingType == .none,
              let baseAnchor = ownedInkAnchor(for: target), let markAnchor = ownedInkAnchor(for: overlay)
        else { throw Failure("Ink is not visible for calibration.") }
        overlay.sharingType = .readOnly
        defer { overlay.sharingType = .none }
        let overlayCurrent = { overlay.isVisible && ownedInkAnchor(for: overlay) == markAnchor }
        let (screen, windows) = try await captureSources(display: display, anchors: [baseAnchor, markAnchor]) {
            authorized() && overlayCurrent()
        }
        let configuration = SCStreamConfiguration()
        configuration.sourceRect = crop.sourceRect
        configuration.width = crop.width
        configuration.height = crop.height
        configuration.pixelFormat = LiveWindowCrop.pixelFormat
        configuration.preservesAspectRatio = false
        configuration.showsCursor = false
        configuration.includeChildWindows = false
        configuration.capturesAudio = false
        func capture(_ windows: [SCWindow]) async throws -> CVPixelBuffer {
            guard authorized(), overlayCurrent() else { throw Failure("The positive control scope changed.") }
            let filter = SCContentFilter(display: screen, including: windows)
            filter.includeMenuBar = false
            let result = try await SCScreenshotManager.captureSampleBuffer(contentFilter: filter, configuration: configuration)
            guard authorized(), overlayCurrent(), let buffer = result.imageBuffer, crop.accepts(buffer)
            else { throw Failure("The positive control returned incompatible pixels.") }
            return buffer
        }
        let clean = try await capture(Array(windows.prefix(1)))
        let drawn = try await capture(windows)
        let cleanRaw = try CaptureRaster(clean), drawnRaw = try CaptureRaster(drawn)
        let cleanDecoded = try CaptureRaster(CanvasCodecCheck.roundTrip(clean))
        let drawnDecoded = try CaptureRaster(CanvasCodecCheck.roundTrip(drawn))
        let markBounds = overlay.frame.intersection(region)
        guard !markBounds.isEmpty else { throw Failure("The calibration panel is outside the capture.") }
        let inkArea = CGRect(x: (markBounds.minX - region.minX) / region.width,
                             y: (region.maxY - markBounds.maxY) / region.height,
                             width: markBounds.width / region.width, height: markBounds.height / region.height)
        let background = cleanRaw.luma(x: 0.90, y: 0.08)
        let marker = cleanRaw.luma(x: 0.14, y: 0.21)
        guard marker + 50 < background,
              abs(drawnRaw.luma(x: 0.90, y: 0.08) - background) <= 2,
              abs(drawnRaw.luma(x: 0.14, y: 0.21) - marker) <= 2,
              try cleanRaw.changedBytes(from: drawnRaw, tolerance: 8, in: inkArea) >= 256,
              try cleanDecoded.changedBytes(from: drawnDecoded, tolerance: 8, in: inkArea) >= 256
        else { throw Failure("The positive control did not detect visible Ink pixels.") }
    }
}
