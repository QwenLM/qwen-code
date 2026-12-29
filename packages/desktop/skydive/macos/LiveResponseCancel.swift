import Foundation

struct LiveResponseCancel {
    enum Decision { case pass, discard, cancelled, close }

    static let confirmationTimeout: TimeInterval = 2
    private var seen: Set<String> = []
    private var retired: Set<String> = []
    private var current: String?
    private var currentLayout: UInt64 = 0
    private var ambiguous = false
    private var inputOverlapped = false
    private var pending: (id: String, deadline: TimeInterval)?

    var target: String? { ambiguous || inputOverlapped || isPending ? nil : current }
    var isPending: Bool { pending != nil }

    mutating func begin(_ id: String, now: TimeInterval) -> Bool {
        guard target == id else { return false }
        pending = (id, now + Self.confirmationTimeout)
        current = nil
        currentLayout = 0
        return true
    }

    func expired(now: TimeInterval) -> Bool { pending.map { now >= $0.deadline } ?? false }

    func allowsPreview(_ id: String?, layout: UInt64) -> Bool {
        layout > 0 && layout == currentLayout && id != nil && id == current && !inputOverlapped && !isPending
    }

    mutating func receive(_ event: [String: Any], now: TimeInterval, layout: UInt64 = 0) -> Decision {
        let kind = event["type"] as? String
        let response = event["response"] as? [String: Any]
        let id = response?["id"] as? String
        let status = response?["status"] as? String
        let eventResponse = event["response_id"] as? String
        let retiredID = id.map { retired.contains($0) } == true
        if retiredID || eventResponse.map({ retired.contains($0) }) == true {
            if kind == "response.created" && retiredID {
                if isPending { return .close }
                ambiguous = true
            }
            return .discard
        }
        let item = event["item"] as? [String: Any]
        let userInput = kind == "input_audio_buffer.speech_started" || kind == "input_audio_buffer.committed"
            || (kind == "conversation.item.created" && item?["type"] as? String == "message" && item?["role"] as? String == "user")
        if let pending {
            guard !expired(now: now), !userInput else { return .close }
            if let eventResponse, eventResponse != pending.id {
                return .close
            }
            switch kind {
            case "response.created":
                return id == pending.id ? .discard : .close
            case "response.done":
                guard id == pending.id,
                      status == "cancelled" || status == "canceled"
                else { return .close }
                retired.insert(pending.id)
                self.pending = nil
                return .cancelled
            default: return .discard
            }
        }
        if userInput && current != nil { inputOverlapped = true }
        if kind == "response.created" {
            guard let id, (1...128).contains(id.utf8.count), seen.count < 512,
                  response?["status"] == nil || status == "in_progress"
            else {
                ambiguous = true
                return .pass
            }
            guard seen.insert(id).inserted else {
                if current != id { ambiguous = true }
                return .pass
            }
            if current != nil { ambiguous = true }
            current = id
            currentLayout = layout
            inputOverlapped = false
        } else if kind == "response.done" {
            let terminal = ["completed", "failed", "incomplete", "cancelled", "canceled"]
            if id == nil || !terminal.contains(status ?? "") { ambiguous = true }
            if id == current {
                current = nil
                currentLayout = 0
            }
            if id == nil, !retired.isEmpty { return .discard }
        }
        return .pass
    }
}
