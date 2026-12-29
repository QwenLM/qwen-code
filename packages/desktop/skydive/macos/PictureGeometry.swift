import CoreGraphics
import CoreVideo

struct PictureGeometry: Equatable {
    let display: CGRect
    let window: CGRect
    let region: CGRect

    init?(display: CGRect, workArea: CGRect, window: CGRect) {
        let region = display.intersection(workArea).intersection(window).insetBy(dx: 8, dy: 8)
        guard !region.isNull, region.width >= 64, region.height >= 48 else { return nil }
        self.display = display
        self.window = window
        self.region = region
    }

    var sourceRect: CGRect {
        CGRect(x: region.minX - display.minX, y: display.maxY - region.maxY,
               width: region.width, height: region.height)
    }

    func isTranslation(of original: Self) -> Bool {
        guard display == original.display, window.size == original.window.size else { return false }
        return region == original.region.offsetBy(dx: window.minX - original.window.minX,
                                                  dy: window.minY - original.window.minY)
    }

    func windowPoint(_ point: CGPoint, width: Int, height: Int) -> CGPoint? {
        guard width > 0, height > 0, (0..<1).contains(point.x), (0..<1).contains(point.y)
        else { return nil }
        let pixelX = floor(point.x * CGFloat(width)) + 0.5
        let pixelY = floor(point.y * CGFloat(height)) + 0.5
        let x = region.minX + pixelX * region.width / CGFloat(width)
        let y = region.maxY - pixelY * region.height / CGFloat(height)
        guard region.contains(CGPoint(x: x, y: y)) else { return nil }
        return CGPoint(x: (x - window.minX) / window.width, y: (y - window.minY) / window.height)
    }
}

struct LiveWindowCrop: Equatable {
    static let pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange

    private let geometry: PictureGeometry
    let sourceRect: CGRect
    let width: Int
    let height: Int

    init?(geometry: PictureGeometry, maximumHeight: CGFloat) {
        guard maximumHeight.isFinite, maximumHeight > 0 else { return nil }
        let region = geometry.region
        guard region.width.isFinite, region.height.isFinite else { return nil }
        let scale = min(2, 1600 / max(region.width, region.height), maximumHeight / region.height)
        let width = Int(region.width * scale) / 2 * 2
        let height = Int(region.height * scale) / 2 * 2
        guard width >= 2, height >= 2 else { return nil }
        self.geometry = geometry
        sourceRect = geometry.sourceRect
        self.width = width
        self.height = height
    }

    func accepts(_ pixels: CVPixelBuffer) -> Bool {
        CVPixelBufferGetWidth(pixels) == width && CVPixelBufferGetHeight(pixels) == height
            && CVPixelBufferGetPixelFormatType(pixels) == Self.pixelFormat
    }

    func region(in window: CGRect) -> CGRect? {
        guard window.size == geometry.window.size, window.minX.isFinite, window.minY.isFinite
        else { return nil }
        return geometry.region.offsetBy(dx: window.minX - geometry.window.minX,
                                        dy: window.minY - geometry.window.minY)
    }

    // The caller verifies the observation and target identity. A size change can reflow the UI.
    func project(_ drawing: InkDrawing, in window: CGRect) -> InkDrawing? {
        guard let region = region(in: window),
              drawing.points.allSatisfy({ (0...1).contains($0.x) && (0...1).contains($0.y) })
        else { return nil }
        return drawing.mapped {
            CGPoint(x: region.minX + $0.x * region.width, y: region.maxY - $0.y * region.height)
        }
    }
}
