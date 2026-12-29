import CoreVideo
import CoreGraphics
import Foundation

struct CaptureRaster {
    private struct Failure: LocalizedError {
        let errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }

    let width: Int
    let height: Int
    let format: OSType
    let bytes: [UInt8]
    let meanLuma: Int

    init(_ buffer: CVPixelBuffer) throws {
        width = CVPixelBufferGetWidth(buffer)
        height = CVPixelBufferGetHeight(buffer)
        format = CVPixelBufferGetPixelFormatType(buffer)
        guard CVPixelBufferLockBaseAddress(buffer, .readOnly) == kCVReturnSuccess
        else { throw Failure("Could not read captured pixels.") }
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        func rows(_ base: UnsafeMutableRawPointer?, stride: Int, width: Int, height: Int) throws -> [UInt8] {
            guard let base, width > 0, height > 0, stride >= width
            else { throw Failure("Invalid captured plane.") }
            return (0..<height).flatMap { row in
                UnsafeRawBufferPointer(start: base.advanced(by: row * stride), count: width)
            }
        }
        switch format {
        case LiveWindowCrop.pixelFormat:
            guard CVPixelBufferGetPlaneCount(buffer) == 2, width.isMultiple(of: 2), height.isMultiple(of: 2),
                  CVPixelBufferGetWidthOfPlane(buffer, 0) == width, CVPixelBufferGetHeightOfPlane(buffer, 0) == height,
                  CVPixelBufferGetWidthOfPlane(buffer, 1) == width / 2, CVPixelBufferGetHeightOfPlane(buffer, 1) == height / 2
            else { throw Failure("Invalid NV12 plane geometry.") }
            let luma = try rows(CVPixelBufferGetBaseAddressOfPlane(buffer, 0),
                                stride: CVPixelBufferGetBytesPerRowOfPlane(buffer, 0),
                                width: width, height: height)
            let chroma = try rows(CVPixelBufferGetBaseAddressOfPlane(buffer, 1),
                                  stride: CVPixelBufferGetBytesPerRowOfPlane(buffer, 1),
                                  width: width, height: height / 2)
            bytes = luma + chroma
            meanLuma = luma.reduce(0) { $0 + Int($1) } / luma.count
        case kCVPixelFormatType_32BGRA:
            bytes = try rows(CVPixelBufferGetBaseAddress(buffer), stride: CVPixelBufferGetBytesPerRow(buffer),
                             width: 4 * CVPixelBufferGetWidth(buffer), height: CVPixelBufferGetHeight(buffer))
            meanLuma = 0
        default:
            throw Failure("Unexpected frame format during pixel readback.")
        }
    }

    func luma(x: Double, y: Double) -> Int {
        precondition(format == LiveWindowCrop.pixelFormat && (0..<1).contains(x) && (0..<1).contains(y))
        return Int(bytes[Int(y * Double(height)) * width + Int(x * Double(width))])
    }

    func changedBytes(from other: CaptureRaster, tolerance: Int, in region: CGRect? = nil) throws -> Int {
        guard width == other.width, height == other.height, format == other.format,
              bytes.count == other.bytes.count
        else { throw Failure("The compared frames have different layouts.") }
        func countChanges(_ range: Range<Int>) -> Int {
            zip(bytes[range], other.bytes[range]).reduce(0) { count, pair in
                count + (abs(Int(pair.0) - Int(pair.1)) > tolerance ? 1 : 0)
            }
        }
        guard let region else { return countChanges(0..<bytes.count) }
        guard !region.isEmpty, CGRect(x: 0, y: 0, width: 1, height: 1).contains(region)
        else { throw Failure("The Ink region is outside the compared crop.") }
        let channels = format == kCVPixelFormatType_32BGRA ? 4 : 1
        let left = Int(floor(region.minX * CGFloat(width))) * channels
        let right = Int(ceil(region.maxX * CGFloat(width))) * channels
        let top = Int(floor(region.minY * CGFloat(height)))
        let bottom = Int(ceil(region.maxY * CGFloat(height)))
        return (top..<bottom).reduce(0) { count, row in
            let offset = row * width * channels
            return count + countChanges((offset + left)..<(offset + right))
        }
    }
}
