import Foundation
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

struct PictureRoute: Codable {
    let model: String
    let endpoint: String
}

struct PictureProposal: Decodable {
    struct Arrow: Decodable {
        let from: [CGFloat]
        let to: [CGFloat]
    }

    struct Label: Decodable {
        let at: [CGFloat]
        let value: String
    }
    struct Box: Decodable {
        let from: [CGFloat]
        let to: [CGFloat]
    }

    struct StrokePoint: Decodable {
        let x: CGFloat
        let y: CGFloat
        let pressure: CGFloat
        let t: Int
    }

    let kind: String
    let answer: String?
    let surface: InkSurface?
    let arrow: Arrow?
    let text: Label?
    let box: Box?
    let stroke: [StrokePoint]?

    var answerText: String? {
        guard kind == "answer", let answer, !answer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              answer.utf16.count <= 600, surface == nil, arrow == nil, text == nil, box == nil, stroke == nil,
              answer.unicodeScalars.allSatisfy({
                  $0 == "\n" || ($0.properties.generalCategory != .control && $0.properties.generalCategory != .format)
              }) else { return nil }
        return answer
    }

    func annotation(anchor: InkAnchor, map: (CGPoint) -> CGPoint?) -> InkAnnotation? {
        guard kind == "ink" else { return nil }
        func convert(_ point: [CGFloat]) -> CGPoint? {
            guard point.count == 2 else { return nil }
            return map(CGPoint(x: point[0], y: point[1]))
        }
        var drawing = InkDrawing()
        if let arrow {
            guard let start = convert(arrow.from), let end = convert(arrow.to) else { return nil }
            drawing.arrow = .init(start: start, end: end)
        }
        if let text {
            guard let at = convert(text.at), !text.value.unicodeScalars.contains(where: {
                $0.properties.generalCategory == .control || $0.properties.generalCategory == .format
            }) else { return nil }
            drawing.label = .init(at: at, text: text.value)
        }
        if let box {
            // Picture coordinates start at the top; window coordinates start at the bottom.
            guard let topLeft = convert(box.from), let bottomRight = convert(box.to),
                  topLeft.x < bottomRight.x, bottomRight.y < topLeft.y else { return nil }
            drawing.box = CGRect(x: topLeft.x, y: bottomRight.y, width: bottomRight.x - topLeft.x,
                                 height: topLeft.y - bottomRight.y)
        }
        if let stroke {
            let points = stroke.compactMap { point -> InkDrawing.StrokePoint? in
                guard let at = map(CGPoint(x: point.x, y: point.y)) else { return nil }
                return InkDrawing.StrokePoint(at: at, pressure: point.pressure, time: point.t)
            }
            guard points.count == stroke.count else { return nil }
            drawing.stroke = points
        }
        return InkAnnotation(anchor: anchor, drawing: drawing)
    }
}

final class PicturePlanner {
    private struct Message: Decodable {
        let kind: String
        let routes: [PictureRoute]?
        let proposal: PictureProposal?
    }

    private struct Request: Encodable {
        let kind = "inspect"
        let model: String
        let endpoint: String
        let question: String
        let allowInk: Bool
        let jpeg: String
    }

    private let worker: WorkerPipe

    static var available: Bool {
        WorkerPipe.available && ProcessInfo.processInfo.environment["QWEN_SKYDIVE_PICTURE_ENABLED"] == "1"
    }

    init() throws {
        worker = try WorkerPipe(argument: "--skydive-picture-worker")
    }

    func cancel() { worker.cancel() }

    func routes() async throws -> [PictureRoute] {
        let message = try await worker.receive(Message.self)
        guard message.kind == "routes", let routes = message.routes else { throw WorkerPipe.Failure.unavailable }
        return routes
    }

    func inspect(_ jpeg: Data, route: PictureRoute, question: String, allowInk: Bool) async throws -> PictureProposal {
        let request = Request(model: route.model, endpoint: route.endpoint, question: question,
                              allowInk: allowInk, jpeg: jpeg.base64EncodedString())
        try await worker.send(request)
        let message = try await worker.receive(Message.self)
        guard message.kind == "result", let proposal = message.proposal, proposal.kind != "ink" || allowInk
        else { throw WorkerPipe.Failure.unavailable }
        return proposal
    }

    static func jpeg(_ image: CGImage) -> Data? {
        let data = NSMutableData()
        guard let output = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil)
        else { return nil }
        CGImageDestinationAddImage(output, image, [kCGImageDestinationLossyCompressionQuality: 0.82] as CFDictionary)
        guard CGImageDestinationFinalize(output), data.length <= 3 * 1024 * 1024 else { return nil }
        return data as Data
    }
}
