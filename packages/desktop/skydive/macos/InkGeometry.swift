import CoreGraphics
import Foundation
import simd

struct InkDrawing: Equatable {
    struct Arrow: Equatable {
        let start: CGPoint
        let end: CGPoint
    }

    struct Label: Equatable {
        let at: CGPoint
        let text: String
    }

    struct StrokePoint: Equatable {
        let at: CGPoint
        let pressure: CGFloat
        let time: Int
    }

    var arrow: Arrow?
    var label: Label?
    var box: CGRect?
    var stroke: [StrokePoint]?

    var points: [CGPoint] {
        var result = [CGPoint]()
        if let arrow { result += [arrow.start, arrow.end] }
        if let label { result.append(label.at) }
        if let box {
            result += [box.origin, CGPoint(x: box.maxX, y: box.maxY)]
        }
        if let stroke { result += stroke.map(\.at) }
        return result
    }

    func mapped(_ transform: (CGPoint) -> CGPoint) -> Self {
        InkDrawing(
            arrow: arrow.map { Arrow(start: transform($0.start), end: transform($0.end)) },
            label: label.map { Label(at: transform($0.at), text: $0.text) },
            box: box.map {
                let a = transform($0.origin)
                let b = transform(CGPoint(x: $0.maxX, y: $0.maxY))
                return CGRect(x: a.x, y: a.y, width: b.x - a.x, height: b.y - a.y).standardized
            },
            stroke: stroke?.map { StrokePoint(at: transform($0.at), pressure: $0.pressure, time: $0.time) }
        )
    }
}

struct InkAnchor: Hashable {
    let window: UInt32
    let pid: Int32
    let processStartedAt: Date
}

struct InkAnnotation {
    let anchor: InkAnchor
    let drawing: InkDrawing

    init?(window: UInt32, pid: Int32, processStartedAt: Date, start: CGPoint, end: CGPoint, text: String) {
        self.init(anchor: InkAnchor(window: window, pid: pid, processStartedAt: processStartedAt),
                  drawing: InkDrawing(arrow: .init(start: start, end: end), label: .init(at: end, text: text)))
    }

    init?(anchor: InkAnchor, drawing: InkDrawing) {
        let points = drawing.points
        guard anchor.window != 0, anchor.pid > 0, !points.isEmpty,
              points.allSatisfy({ (0...1).contains($0.x) && (0...1).contains($0.y) })
        else { return nil }
        if let arrow = drawing.arrow, arrow.start == arrow.end { return nil }
        if let label = drawing.label, label.text.isEmpty || label.text.utf8.count > 256 { return nil }
        if let box = drawing.box, box.width <= 0 || box.height <= 0 { return nil }
        if let stroke = drawing.stroke {
            guard (2...64).contains(stroke.count), stroke.first?.time == 0,
                  stroke.allSatisfy({ (0...1).contains($0.pressure) && (0...5000).contains($0.time) }),
                  zip(stroke, stroke.dropFirst()).allSatisfy({ $0.time <= $1.time && $0.at != $1.at })
            else { return nil }
        }
        self.anchor = anchor
        self.drawing = drawing
    }

    func isOwned(by processStartedAt: Date?) -> Bool { anchor.processStartedAt == processStartedAt }

    func point(_ normalized: CGPoint, in frame: CGRect) -> CGPoint {
        CGPoint(x: frame.minX + normalized.x * frame.width, y: frame.minY + normalized.y * frame.height)
    }
}

enum InkSurface: String, Decodable {
    case overlay
    case canvas
}

struct InkDocument {
    enum Slot: Hashable {
        case overlay
        case canvas(InkAnchor)
    }

    static let maximumCanvases = 32
    private(set) var entries: [Slot: InkAnnotation] = [:]

    mutating func commit(_ annotation: InkAnnotation, on surface: InkSurface) -> Bool {
        let slot: Slot = surface == .overlay ? .overlay : .canvas(annotation.anchor)
        if surface == .canvas, entries[slot] == nil,
           entries.count - (entries[.overlay] == nil ? 0 : 1) >= Self.maximumCanvases {
            return false
        }
        entries[slot] = annotation
        return true
    }

    mutating func remove(_ slot: Slot) { entries[slot] = nil }
    mutating func clear() { entries.removeAll() }
}

enum InkMesh {
    static func vertices(for drawing: InkDrawing) -> [SIMD2<Float>] {
        typealias V = SIMD2<Float>
        func vector(_ point: CGPoint) -> V { V(Float(point.x), Float(point.y)) }
        var output: [V] = []

        func segment(_ a: V, _ b: V, widthA: Float, widthB: Float) {
            let length = simd_length(b - a)
            guard length > 0 else { return }
            let direction = (b - a) / length
            let normal = V(-direction.y, direction.x)
            let a1 = a + normal * widthA / 2
            let a2 = a - normal * widthA / 2
            let b1 = b + normal * widthB / 2
            let b2 = b - normal * widthB / 2
            output += [a1, a2, b1, b1, a2, b2]
        }
        func disc(_ center: V, width: Float) {
            let radius = width / 2
            let step = Float.pi / 4
            for index in 0..<8 {
                let a = Float(index) * step
                let b = Float(index + 1) * step
                output += [center, center + V(cos(a), sin(a)) * radius, center + V(cos(b), sin(b)) * radius]
            }
        }

        if let arrow = drawing.arrow {
            let start = vector(arrow.start)
            let end = vector(arrow.end)
            let length = simd_length(end - start)
            if length > 0 {
                let direction = (end - start) / length
                let normal = V(-direction.y, direction.x)
                let head = end - direction * min(18, length)
                segment(start, head, widthA: 4, widthB: 4)
                output += [head + normal * 7, end, head - normal * 7]
            }
        }
        if let box = drawing.box {
            let ring = [V(Float(box.minX), Float(box.minY)), V(Float(box.maxX), Float(box.minY)),
                        V(Float(box.maxX), Float(box.maxY)), V(Float(box.minX), Float(box.maxY))]
            for (a, b) in zip(ring, ring.dropFirst() + [ring[0]]) { segment(a, b, widthA: 3, widthB: 3) }
            for corner in ring { disc(corner, width: 3) }
        }
        if let stroke = drawing.stroke {
            let points = stroke.map { (vector($0.at), 1 + 5 * Float($0.pressure)) }
            for (a, b) in zip(points, points.dropFirst()) { segment(a.0, b.0, widthA: a.1, widthB: b.1) }
            for (at, width) in points { disc(at, width: width) }
        }
        return output
    }
}
