import CoreFoundation
import CoreGraphics
import Foundation

struct LiveInkSuggestion: Equatable {
    static let toolName = "propose_action"
    private static let coordinate: [String: Any] = ["type": "number", "minimum": 0, "exclusiveMaximum": 1]
    private static let point: [String: Any] = [
        "type": "array", "minItems": 2, "maxItems": 2, "items": coordinate,
    ]
    private static let parameters: [String: Any] = [
        "type": "object", "additionalProperties": false,
        "properties": [
            "from": point,
            "to": point,
            "label": ["type": "string", "minLength": 1, "maxLength": 100],
        ],
        "required": ["from", "to", "label"],
    ]
    static let tool: [String: Any] = [
        "type": "function",
        "function": [
            "name": toolName,
            "description": "Suggest an arrow and short label for the local review canvas when asked. Use the video frame's top-left origin and normalized coordinates. This only creates a suggestion.",
            "parameters": parameters,
        ],
    ]

    let from: CGPoint
    let to: CGPoint
    let label: String

    static func matchesTools(_ value: Any?) -> Bool {
        guard let tools = value as? [[String: Any]], tools.count == 1,
              tools[0]["type"] as? String == "function",
              let function = tools[0]["function"] as? [String: Any],
              function["name"] as? String == toolName,
              let echoed = function["parameters"] as? NSDictionary
        else { return false }
        return echoed.isEqual(parameters as NSDictionary)
    }

    private static let stringOrColon = try! NSRegularExpression(pattern: #""(?:[^"\\]|\\.)*"|:"#)

    init?(arguments: String) {
        guard arguments.utf8.count <= 1024,
              let values = try? JSONSerialization.jsonObject(with: Data(arguments.utf8)) as? [String: Any],
              Set(values.keys) == ["from", "to", "label"],
              let from = Self.normalized(values["from"]), let to = Self.normalized(values["to"]),
              from != to, let label = values["label"] as? String,
              !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              label.utf8.count <= 256, label.utf16.count <= 100,
              label.unicodeScalars.allSatisfy(Self.allowedLabelScalar)
        else { return nil }
        // Foundation collapses repeated object keys. Inspect the raw keys before accepting.
        let raw = arguments as NSString
        var previous: String?
        var keys: [String] = []
        for token in Self.stringOrColon.matches(in: arguments, range: NSRange(location: 0, length: raw.length)) {
            let text = raw.substring(with: token.range)
            if text == ":" {
                if let key = previous { keys.append(key) }
                previous = nil
            } else {
                previous = text
            }
        }
        guard keys.sorted() == [#""from""#, #""label""#, #""to""#] else { return nil }
        self.from = from
        self.to = to
        self.label = label
    }

    func draw(in rect: CGRect) -> (from: CGPoint, to: CGPoint) {
        func point(_ value: CGPoint) -> CGPoint {
            CGPoint(x: rect.minX + rect.width * value.x, y: rect.minY + rect.height * (1 - value.y))
        }
        return (point(from), point(to))
    }

    private static func normalized(_ value: Any?) -> CGPoint? {
        guard let values = value as? [NSNumber], values.count == 2,
              values.allSatisfy({ CFGetTypeID($0) != CFBooleanGetTypeID() && (0..<1).contains($0.doubleValue) })
        else { return nil }
        return CGPoint(x: values[0].doubleValue, y: values[1].doubleValue)
    }

    private static func allowedLabelScalar(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x061c, 0x200b...0x200f, 0x202a...0x202e, 0x2060...0x206f, 0xfeff: return false
        default: return !CharacterSet.controlCharacters.contains(scalar)
        }
    }
}

struct LiveInkTracker {
    enum Update: Equatable {
        case clear
        case preview(LiveInkSuggestion, callId: String)
    }

    private struct Call: Equatable {
        let item: String
        let id: String
        let index: Int
        let arguments: String

        init?(_ object: [String: Any], itemKey: String, index: Int) {
            guard object["name"] as? String == LiveInkSuggestion.toolName,
                  let item = LiveInkTracker.identifier(object[itemKey]),
                  let id = LiveInkTracker.identifier(object["call_id"]),
                  let arguments = object["arguments"] as? String, arguments.utf8.count <= 1024,
                  (0..<16).contains(index)
            else { return nil }
            self.item = item
            self.id = id
            self.index = index
            self.arguments = arguments
        }
    }

    private struct Response {
        let id: String
        let startedAt: TimeInterval
        var call: Call?
        var invalid = false
    }

    private var seen: Set<String> = []
    private var response: Response?
    private var available = false

    mutating func setAvailable(_ enabled: Bool) {
        available = enabled
        if !enabled { response = nil }
    }

    mutating func receive(_ event: [String: Any], now: TimeInterval) -> Update? {
        let terminal = event["response"] as? [String: Any]
        switch event["type"] as? String {
        case "response.created":
            guard let id = Self.identifier(terminal?["id"]) else { return nil }
            if seen.count >= 512 {
                setAvailable(false)
                return .clear
            }
            guard seen.insert(id).inserted else { return nil }
            let busy = response.map { now - $0.startedAt <= 15 } ?? false
            response = available && !busy ? Response(id: id, startedAt: now) : nil
            return .clear
        case "input_audio_buffer.speech_started", "input_audio_buffer.speech_stopped", "input_audio_buffer.committed":
            response = nil
            return .clear
        case "conversation.item.created":
            guard let item = event["item"] as? [String: Any],
                  item["type"] as? String == "message", item["role"] as? String == "user"
            else { return nil }
            response = nil
            return .clear
        case "response.function_call_arguments.done":
            guard let current = response, current.id == event["response_id"] as? String else { return nil }
            guard let index = event["output_index"] as? NSNumber, CFGetTypeID(index) != CFBooleanGetTypeID(),
                  let index = Int(exactly: index.doubleValue),
                  let call = Call(event, itemKey: "item_id", index: index),
                  current.call == nil || current.call == call
            else { response?.invalid = true; return nil }
            response?.call = call
            return nil
        case "response.done":
            guard let current = response, current.id == terminal?["id"] as? String else { return nil }
            response = nil
            guard available, (0...15).contains(now - current.startedAt), !current.invalid,
                  terminal?["status"] as? String == "completed", let saved = current.call,
                  let output = terminal?["output"] as? [[String: Any]], output.indices.contains(saved.index),
                  output.enumerated().allSatisfy({ index, item in
                      item["type"] as? String == (index == saved.index ? "function_call" : "message")
                  }),
                  output[saved.index]["status"] as? String == "completed",
                  Call(output[saved.index], itemKey: "id", index: saved.index) == saved,
                  let proposal = LiveInkSuggestion(arguments: saved.arguments)
            else { return nil }
            return .preview(proposal, callId: saved.id)
        default:
            return nil
        }
    }

    private static func identifier(_ value: Any?) -> String? {
        guard let id = value as? String, (1...128).contains(id.utf8.count),
              id.utf8.allSatisfy({ byte in
                  (48...57).contains(byte) || (65...90).contains(byte) || (97...122).contains(byte) || byte == 45 || byte == 95
              })
        else { return nil }
        return id
    }
}
