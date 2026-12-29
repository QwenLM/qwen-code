import CoreFoundation
import CoreGraphics
import Foundation

struct LiveLineInk {
    static let instructions = """
        Preview Ink only. Output skydive-lines/1 followed by LF on the first line.         Every later line must end in LF. Use only LABEL x y "text", ARROW x y x y,         BOX x y x y, PEN id, POINT id x y pressure time, and END id.         Coordinates are integers from 0 to 10000 from the upper left. Pressure is 0 to 1000;         time is elapsed milliseconds starting at 0. Use at most one of each primitive.         Use a valid JSON string for the label. No code fences, other text, or input commands.
        """

    struct Snapshot: Equatable {
        let response: String
        let drawing: InkDrawing
        let completed: Bool
        let expiresAt: TimeInterval
    }

    enum Update: Equatable {
        case clear
        case snapshot(Snapshot)
    }

    private struct Turn {
        let id: String
        let expiresAt: TimeInterval
        var item: String?
        var bytes = Data()
        var offset = 0
        var lines = 0
        var events: [String: String] = [:]
        var drawing = InkDrawing()
        var strokeID: String?
        var sawTextDone = false

        mutating func append(_ delta: String) -> Bool {
            guard !sawTextDone, !delta.isEmpty, bytes.count + delta.utf8.count <= 8_192 else { return false }
            bytes.append(contentsOf: delta.utf8)
            while let newline = bytes[offset...].firstIndex(of: 10) {
                guard newline - offset <= 512, lines < 97,
                      let line = String(data: bytes[offset..<newline], encoding: .utf8),
                      (lines == 0 ? line == "skydive-lines/1" : parse(line))
                else { return false }
                lines += 1
                offset = newline + 1
            }
            return bytes.count - offset <= 512
        }

        var complete: Bool {
            lines > 0 && offset == bytes.count && strokeID == nil
        }

        mutating func parse(_ line: String) -> Bool {
            let fields = line.split(separator: " ", maxSplits: line.hasPrefix("LABEL ") ? 3 : 6,
                                    omittingEmptySubsequences: false)
            func integer(_ index: Int, max: Int) -> Int? {
                let field = fields[index]
                guard !field.isEmpty, field.utf8.allSatisfy({ (48...57).contains($0) }),
                      let value = Int(field), value <= max else { return nil }
                return value
            }
            func point(_ index: Int) -> CGPoint? {
                guard let x = integer(index, max: 10_000), let y = integer(index + 1, max: 10_000) else { return nil }
                return CGPoint(x: Double(x) / 10_000, y: Double(y) / 10_000)
            }
            switch fields.first {
            case "LABEL" where fields.count == 4:
                guard strokeID == nil, drawing.label == nil, let at = point(1),
                      fields[3].first == "\"", fields[3].last == "\"",
                      let label = try? JSONDecoder().decode(String.self, from: Data(fields[3].utf8)),
                      !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                      label.utf8.count <= 256, label.utf16.count <= 100,
                      label.unicodeScalars.allSatisfy({
                          !CharacterSet.controlCharacters.contains($0) && $0.properties.generalCategory != .format
                              && $0.value != 0x2028 && $0.value != 0x2029
                      }) else { return false }
                drawing.label = .init(at: at, text: label)
            case "ARROW" where fields.count == 5:
                guard strokeID == nil, drawing.arrow == nil, let start = point(1), let end = point(3),
                      start != end else { return false }
                drawing.arrow = .init(start: start, end: end)
            case "BOX" where fields.count == 5:
                guard strokeID == nil, drawing.box == nil, let start = point(1), let end = point(3),
                      start.x < end.x, start.y < end.y else { return false }
                drawing.box = CGRect(x: start.x, y: start.y, width: end.x - start.x, height: end.y - start.y)
            case "PEN" where fields.count == 2:
                guard strokeID == nil, drawing.stroke == nil,
                      let id = LiveLineInk.identifier(String(fields[1])), id.utf8.count <= 32 else { return false }
                strokeID = id
                drawing.stroke = []
            case "POINT" where fields.count == 6:
                guard strokeID == String(fields[1]), let count = drawing.stroke?.count, count < 64,
                      let at = point(2), let pressure = integer(4, max: 1000), let time = integer(5, max: 5000)
                else { return false }
                if let previous = drawing.stroke?.last {
                    guard time >= previous.time, at != previous.at else { return false }
                } else if time != 0 { return false }
                drawing.stroke?.append(.init(at: at, pressure: Double(pressure) / 1000, time: time))
            case "END" where fields.count == 2:
                guard strokeID == String(fields[1]), (drawing.stroke?.count ?? 0) >= 2 else { return false }
                strokeID = nil
            default: return false
            }
            return true
        }

        func snapshot(completed: Bool) -> Update? {
            guard !drawing.points.isEmpty else { return nil }
            return .snapshot(.init(response: id, drawing: drawing, completed: completed, expiresAt: expiresAt))
        }
    }

    private var available = false
    private var seen = Set<String>()
    private var turn: Turn?

    mutating func setAvailable(_ value: Bool) {
        available = value
        if !value { turn = nil }
    }

    mutating func receive(_ event: [String: Any], now: TimeInterval) -> Update? {
        guard let kind = event["type"] as? String else { return nil }
        let response = event["response"] as? [String: Any]
        if kind == "response.created" {
            guard let id = Self.identifier(response?["id"]), seen.count < 512 else {
                setAvailable(false)
                return .clear
            }
            if seen.contains(id) {
                guard available else { return nil }
                if turn?.id == id { return nil }
                return clear()
            }
            seen.insert(id)
            let busy = turn.map { now < $0.expiresAt } ?? false
            turn = available && !busy ? Turn(id: id, expiresAt: now + 15) : nil
            return available ? .clear : nil
        }
        guard available else { return nil }
        if ["input_audio_buffer.speech_started", "input_audio_buffer.speech_stopped",
            "input_audio_buffer.committed"].contains(kind) {
            return clear()
        }
        if kind == "conversation.item.created", let item = event["item"] as? [String: Any],
           item["type"] as? String == "message", item["role"] as? String == "user" {
            return clear()
        }
        guard var current = turn else { return nil }
        guard now < current.expiresAt else { return clear() }
        switch kind {
        case "response.text.delta", "response.text.done":
            guard Self.identifier(event["response_id"]) == current.id else {
                if let id = Self.identifier(event["response_id"]), seen.contains(id) { return nil }
                return clear()
            }
            guard let item = Self.identifier(event["item_id"]), current.item == nil || current.item == item,
                  Self.isZero(event["output_index"]), Self.isZero(event["content_index"])
            else { return clear() }
            current.item = item
            if kind == "response.text.done" {
                guard current.complete, let text = event["text"] as? String, Data(text.utf8) == current.bytes
                else { return clear() }
                current.sawTextDone = true
                turn = current
                return nil
            }
            guard let eventID = Self.identifier(event["event_id"]), let delta = event["delta"] as? String else { return clear() }
            if let prior = current.events[eventID] { return prior.utf8.elementsEqual(delta.utf8) ? nil : clear() }
            let before = current.drawing
            guard current.events.count < 512, current.append(delta) else { return clear() }
            current.events[eventID] = delta
            turn = current
            return current.drawing == before ? nil : current.snapshot(completed: false)
        case "response.done":
            guard Self.identifier(response?["id"]) == current.id else {
                if let id = Self.identifier(response?["id"]), seen.contains(id) { return nil }
                return clear()
            }
            turn = nil
            guard current.sawTextDone, response?["status"] as? String == "completed",
                  let output = response?["output"] as? [[String: Any]], output.count == 1,
                  let item = output.first, Self.identifier(item["id"]) == current.item,
                  item["type"] as? String == "message", item["role"] as? String == "assistant",
                  let parts = item["content"] as? [[String: Any]], parts.count == 1,
                  parts[0]["type"] as? String == "text", let text = parts[0]["text"] as? String,
                  Data(text.utf8) == current.bytes else { return .clear }
            return current.snapshot(completed: true) ?? .clear
        default: return nil
        }
    }

    private mutating func clear() -> Update { turn = nil; return .clear }

    private static func isZero(_ value: Any?) -> Bool {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return false }
        return number.doubleValue == 0
    }

    private static func identifier(_ value: Any?) -> String? {
        guard let id = value as? String, (1...128).contains(id.utf8.count),
              id.utf8.allSatisfy({
                  (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95
              }) else { return nil }
        return id
    }
}
