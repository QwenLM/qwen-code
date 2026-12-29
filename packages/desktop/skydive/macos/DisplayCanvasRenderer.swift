import CoreImage
import CoreVideo
import Metal

// Core Image supports sharing an immutable CIContext across render tasks.
final class DisplayCanvasRenderer: @unchecked Sendable {
    // The render task hands off the finished buffer before any consumer can read it.
    struct Rendered: @unchecked Sendable {
        let pixels: CVPixelBuffer
    }

    private let context: CIContext
    private let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!

    init?() {
        guard let device = MTLCreateSystemDefaultDevice() else { return nil }
        context = CIContext(mtlDevice: device, options: [.cacheIntermediates: false])
    }

    func render(_ canvas: DisplayCanvas, frames: [DisplayFrameSet.Frame]) -> Rendered? {
        guard frames.count == canvas.tiles.count else { return nil }
        let bounds = CGRect(origin: .zero, size: canvas.size)
        var image = CIImage(color: CIColor(red: 0.05, green: 0.06, blue: 0.075)).cropped(to: bounds)
        for (tile, frame) in zip(canvas.tiles, frames) {
            let destination = CGRect(x: tile.pixels.minX, y: canvas.size.height - tile.pixels.maxY,
                                     width: tile.pixels.width, height: tile.pixels.height)
            let source = CIImage(cvPixelBuffer: frame.pixels)
            let transform = CGAffineTransform(scaleX: destination.width / source.extent.width,
                                              y: destination.height / source.extent.height)
                .concatenating(CGAffineTransform(translationX: destination.minX, y: destination.minY))
            image = source.transformed(by: transform).cropped(to: destination).composited(over: image)
        }
        var pixels: CVPixelBuffer?
        let attributes = [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary
        guard CVPixelBufferCreate(kCFAllocatorDefault, Int(canvas.size.width), Int(canvas.size.height),
                                  kCVPixelFormatType_32BGRA, attributes, &pixels) == kCVReturnSuccess,
              let pixels
        else { return nil }
        context.render(image, to: pixels, bounds: bounds, colorSpace: colorSpace)
        return Rendered(pixels: pixels)
    }

    func image(_ pixels: CVPixelBuffer) -> CGImage? {
        let source = CIImage(cvPixelBuffer: pixels)
        return context.createCGImage(source, from: source.extent)
    }
}
