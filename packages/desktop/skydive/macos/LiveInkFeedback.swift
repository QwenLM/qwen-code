import Foundation

struct LiveInkFeedback {
    private static let output = #"{"status":"preview_only","desktop_rendered":false}"#
    private struct Receipt {
        let id: String
        let callId: String
        let deadline: TimeInterval
    }

    private enum Phase {
        case idle
        case queued(Receipt)
        case awaitingAck(Receipt)
        case ready(Receipt)
        case starting(Receipt, deadline: TimeInterval)
        case following(Receipt, id: String, deadline: TimeInterval)
        case disabled
        case stop
    }

    private var phase = Phase.idle
    private var seenResponses: Set<String> = []
    private var sentCalls: Set<String> = []
    private var speaking = false

    var continuationInFlight: Bool {
        switch phase {
        case .starting, .following, .stop: return true
        default: return false
        }
    }

    var stopped: Bool {
        if case .stop = phase { return true }
        return false
    }

    mutating func disable() { phase = .disabled }

    mutating func stage(callId: String, now: TimeInterval) {
        guard !speaking, case .idle = phase else { return }
        guard sentCalls.count < 512 else { disable(); return }
        guard sentCalls.insert(callId).inserted else { return }
        phase = .queued(Receipt(id: "item_\(UUID().uuidString)", callId: callId, deadline: now + 3))
    }

    mutating func interrupt() {
        switch phase {
        case .queued, .awaitingAck, .ready: phase = .disabled
        case .starting, .following: phase = .stop
        default: break
        }
    }

    private mutating func expire(now: TimeInterval) {
        switch phase {
        case .queued(let receipt), .awaitingAck(let receipt), .ready(let receipt):
            if now >= receipt.deadline { disable() }
        case .starting(_, let deadline), .following(_, _, let deadline):
            if now >= deadline { phase = .stop }
        default: break
        }
    }

    /// Returns false when the event must not enter the ordinary Ink tracker.
    mutating func receive(_ event: [String: Any], now: TimeInterval) -> Bool {
        expire(now: now)
        let kind = event["type"] as? String
        let item = event["item"] as? [String: Any]
        let userItem = kind == "conversation.item.created" && item?["type"] as? String == "message"
            && item?["role"] as? String == "user"
        if ["input_audio_buffer.speech_started", "input_audio_buffer.committed",
            "input_audio_buffer.speech_stopped"].contains(kind ?? "") || userItem {
            if kind == "input_audio_buffer.speech_started" { speaking = true }
            if kind == "input_audio_buffer.speech_stopped" { speaking = false }
            interrupt()
            return true
        }
        let response = event["response"] as? [String: Any]
        if kind == "response.created" {
            guard let id = response?["id"] as? String, (1...128).contains(id.utf8.count) else {
                interrupt()
                return false
            }
            guard !seenResponses.contains(id) else { return false }
            guard seenResponses.count < 512 else {
                interrupt()
                if !stopped { disable() }
                return false
            }
            seenResponses.insert(id)
            switch phase {
            case .starting(let receipt, _):
                phase = .following(receipt, id: id, deadline: now + 15)
                return false
            case .following:
                interrupt()
                return false
            case .queued, .awaitingAck, .ready: disable()
            default: break
            }
            return true
        }

        if kind == "conversation.item.created" {
            switch phase {
            case .awaitingAck(let receipt), .ready(let receipt), .starting(let receipt, _), .following(let receipt, _, _):
                if let item, item["id"] as? String == receipt.id {
                    if item["type"] as? String == "function_call_output", item["call_id"] as? String == receipt.callId,
                       item["status"] == nil || item["status"] as? String == "completed",
                       item["output"] == nil || item["output"] as? String == Self.output {
                        if case .awaitingAck = phase { phase = .ready(receipt) }
                    } else {
                        interrupt()
                    }
                }
                return false
            default: break
            }
        }
        switch phase {
        case .following(_, let id, _):
            guard kind == "response.done", response?["id"] as? String == id else { return false }
            let output = response?["output"] as? [[String: Any]]
            let complete = response?["status"] as? String == "completed"
                && output?.allSatisfy { $0["type"] as? String == "message" } == true
            phase = complete ? .idle : .stop
            return complete
        case .starting, .stop: return false
        default: return true
        }
    }

    mutating func next(now: TimeInterval) -> [String: Any]? {
        expire(now: now)
        switch phase {
        case .queued(let receipt):
            phase = .awaitingAck(receipt)
            return ["type": "conversation.item.create", "event_id": "event_\(receipt.id)",
                    "item": ["id": receipt.id, "type": "function_call_output", "call_id": receipt.callId,
                             "output": Self.output]]
        case .ready(let receipt):
            phase = .starting(receipt, deadline: now + 4)
            return ["type": "response.create", "event_id": "event_\(receipt.id)_follow_up"]
        default: return nil
        }
    }
}
