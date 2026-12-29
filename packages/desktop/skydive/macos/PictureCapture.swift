import CoreGraphics
import Foundation
import ScreenCaptureKit

enum CaptureUnavailable: LocalizedError {
    case approvedDisplay

    var errorDescription: String? { "The approved display is unavailable for capture." }

    static func display(_ id: CGDirectDisplayID, in displays: [SCDisplay]) throws -> SCDisplay {
        guard let display = displays.first(where: { $0.displayID == id })
        else { throw Self.approvedDisplay }
        return display
    }
}

struct CapturedPicture {
    let image: CGImage
    let geometry: PictureGeometry

    func windowPoint(_ point: CGPoint) -> CGPoint? {
        geometry.windowPoint(point, width: image.width, height: image.height)
    }
}

enum PictureCapture {
    @MainActor
    static func filter(
        displayID: CGDirectDisplayID,
        windowID: CGWindowID,
        ownerPID: pid_t,
        quartzWindowFrame: CGRect,
        geometry: PictureGeometry,
        waitForWindowFrame: Bool = false,
        mayCapture: () -> Bool
    ) async throws -> SCContentFilter? {
        guard #available(macOS 14.2, *), mayCapture(), CGDisplayRotation(displayID) == 0 else { return nil }
        let deadline = ContinuousClock.now + .milliseconds(400)
        repeat {
            guard mayCapture() else { return nil }
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            guard mayCapture() else { return nil }
            let display = try CaptureUnavailable.display(displayID, in: content.displays)
            guard display.frame == CGDisplayBounds(displayID), display.frame.size == geometry.display.size else { return nil }
            if let window = content.windows.first(where: {
                $0.windowID == windowID && $0.owningApplication?.processID == ownerPID
                    && $0.frame == quartzWindowFrame && $0.isOnScreen
            }) {
                let filter = SCContentFilter(display: display, including: [window])
                filter.includeMenuBar = false
                let localDisplay = CGRect(origin: .zero, size: display.frame.size)
                guard filter.contentRect == display.frame || filter.contentRect == localDisplay else { return nil }
                return filter
            }
            guard waitForWindowFrame, ContinuousClock.now < deadline else { return nil }
            // ScreenCaptureKit can observe a compatible window move after Core Graphics does.
            try await Task.sleep(for: .milliseconds(50))
        } while ContinuousClock.now < deadline
        return nil
    }

    @available(macOS 14.2, *)
    static func configuration(geometry: PictureGeometry, pixelScale: CGFloat) -> SCStreamConfiguration? {
        let rect = geometry.sourceRect
        guard pixelScale.isFinite, pixelScale > 0, rect.width.isFinite, rect.height.isFinite else { return nil }
        let scale = min(pixelScale, 2, 1920 / max(rect.width, rect.height))
        let width = Int(rect.width * scale)
        let height = Int(rect.height * scale)
        guard width > 0, height > 0 else { return nil }
        let configuration = SCStreamConfiguration()
        configuration.includeChildWindows = false
        configuration.sourceRect = rect
        configuration.width = width
        configuration.height = height
        configuration.preservesAspectRatio = false
        configuration.showsCursor = false
        configuration.capturesAudio = false
        return configuration
    }

    @MainActor
    static func take(
        displayID: CGDirectDisplayID,
        windowID: CGWindowID,
        ownerPID: pid_t,
        quartzWindowFrame: CGRect,
        geometry: PictureGeometry,
        mayCapture: () -> Bool
    ) async throws -> CapturedPicture? {
        guard #available(macOS 14.2, *),
              let filter = try await filter(displayID: displayID, windowID: windowID,
                                            ownerPID: ownerPID, quartzWindowFrame: quartzWindowFrame,
                                            geometry: geometry, mayCapture: mayCapture),
              let configuration = configuration(geometry: geometry, pixelScale: CGFloat(filter.pointPixelScale)),
              mayCapture()
        else { return nil }

        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
        guard mayCapture(), image.width == configuration.width, image.height == configuration.height
        else { return nil }
        return CapturedPicture(image: image, geometry: geometry)
    }
}
