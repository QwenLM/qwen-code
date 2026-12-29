import CoreMedia
import CoreVideo
import Foundation
import VideoToolbox

enum CanvasCodecCheck {
    private final class Output<Value>: @unchecked Sendable {
        private let lock = NSLock()
        private var value: Value?

        func accept(_ value: Value?) { lock.withLock { self.value = value } }
        func read() -> Value? { lock.withLock { value } }
    }

    static func roundTrip(_ input: CVPixelBuffer) -> CVPixelBuffer {
        var compression: VTCompressionSession?
        let width = Int32(CVPixelBufferGetWidth(input))
        let height = Int32(CVPixelBufferGetHeight(input))
        let spec = [kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder: true] as CFDictionary
        precondition(VTCompressionSessionCreate(allocator: nil, width: width, height: height,
                    codecType: kCMVideoCodecType_H264, encoderSpecification: spec, imageBufferAttributes: nil,
                    compressedDataAllocator: nil, outputCallback: nil, refcon: nil,
                    compressionSessionOut: &compression) == noErr)
        let encoder = compression!
        defer { VTCompressionSessionInvalidate(encoder) }
        precondition(VTSessionSetProperty(encoder, key: kVTCompressionPropertyKey_AllowFrameReordering,
                                         value: kCFBooleanFalse) == noErr)
        let encoded = Output<CMSampleBuffer>()
        precondition(VTCompressionSessionEncodeFrame(encoder, imageBuffer: input, presentationTimeStamp: .zero,
                    duration: CMTime(value: 1, timescale: 15), frameProperties: nil, infoFlagsOut: nil) { status, _, buffer in
            if status == noErr { encoded.accept(buffer) }
        } == noErr)
        precondition(VTCompressionSessionCompleteFrames(encoder, untilPresentationTimeStamp: .invalid) == noErr)
        let bitstream = encoded.read()!
        let format = bitstream.formatDescription!
        precondition(CMFormatDescriptionGetMediaSubType(format) == kCMVideoCodecType_H264)
        precondition(CMSampleBufferGetTotalSampleSize(bitstream) > 0)

        var decoder: VTDecompressionSession?
        let pixels = [kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA] as CFDictionary
        precondition(VTDecompressionSessionCreate(allocator: nil, formatDescription: format, decoderSpecification: nil,
                    imageBufferAttributes: pixels, outputCallback: nil, decompressionSessionOut: &decoder) == noErr)
        let session = decoder!
        defer { VTDecompressionSessionInvalidate(session) }
        let decoded = Output<CVPixelBuffer>()
        precondition(VTDecompressionSessionDecodeFrame(session, sampleBuffer: bitstream, flags: [], infoFlagsOut: nil) { status, _, buffer, _, _ in
            if status == noErr { decoded.accept(buffer) }
        } == noErr)
        precondition(VTDecompressionSessionWaitForAsynchronousFrames(session) == noErr)
        let image = decoded.read()!
        precondition(CVPixelBufferGetWidth(image) == width && CVPixelBufferGetHeight(image) == height)
        var accelerated: CFTypeRef?
        let queried = withUnsafeMutablePointer(to: &accelerated) {
            VTSessionCopyProperty(encoder, key: kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder,
                                  allocator: nil, valueOut: UnsafeMutableRawPointer($0))
        }
        let backend: String
        if queried == noErr, let isHardware = accelerated as? Bool {
            backend = isHardware ? "hardware encoder" : "software encoder"
        } else {
            backend = "encoder acceleration unavailable"
        }
        print("VideoToolbox encoded and decoded the \(width)×\(height) H.264 canvas (\(backend)).")
        return image
    }
}
