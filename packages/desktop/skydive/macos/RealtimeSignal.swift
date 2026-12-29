#if canImport(LiveKitWebRTC)
import Foundation

final class RealtimeSignal {
    enum Rejection: String, Decodable, LocalizedError {
        case accessDenied = "access_denied"
        case rateOrQuotaLimit = "rate_or_quota_limit"
        case sdpExchangeFailed = "sdp_exchange_failed"

        var errorDescription: String? {
            switch self {
            case .accessDenied: "Live access denied · Check key and region"
            case .rateOrQuotaLimit: "Live rate or quota limit reached"
            case .sdpExchangeFailed: "Live model SDP exchange failed"
            }
        }
    }

    struct Reply: Decodable {
        let kind: String
        let routes: [PictureRoute]?
        let sdp: String?
        let reason: Rejection?

        func answer() throws -> String {
            if kind == "rejected", let reason { throw reason }
            guard kind == "answer", let sdp else { throw WorkerPipe.Failure.unavailable }
            return sdp
        }
    }

    private struct Offer: Encodable {
        let kind = "offer"
        let model: String
        let endpoint: String
        let sdp: String
    }

    private let worker: WorkerPipe

    static var roomSelected: Bool {
        ProcessInfo.processInfo.environment["QWEN_SKYDIVE_ROOM_ENTRY"] != nil
    }

    static var available: Bool {
        guard ProcessInfo.processInfo.environment["QWEN_SKYDIVE_REALTIME_ENABLED"] == "1" else { return false }
        return roomSelected ? RoomLivePeer.Config() != nil : WorkerPipe.available
    }

    static var voiceAvailable: Bool {
        available && ProcessInfo.processInfo.environment["QWEN_SKYDIVE_REALTIME_VOICE_ENABLED"] == "1"
    }

    static var playbackAvailable: Bool {
        available && ProcessInfo.processInfo.environment["QWEN_SKYDIVE_REALTIME_PLAYBACK_ENABLED"] == "1"
    }

    static var displaysAvailable: Bool {
        available && ProcessInfo.processInfo.environment["QWEN_SKYDIVE_REALTIME_DISPLAYS_ENABLED"] == "1"
    }

    static var inkAvailable: Bool {
        available && !roomSelected && ProcessInfo.processInfo.environment["QWEN_SKYDIVE_REALTIME_INK_ENABLED"] == "1"
    }

    static var inkFeedbackAvailable: Bool {
        inkAvailable && ProcessInfo.processInfo.environment["QWEN_SKYDIVE_REALTIME_INK_FEEDBACK_ENABLED"] == "1"
    }

    static var lineInkAvailable: Bool {
        available && ProcessInfo.processInfo.environment["QWEN_SKYDIVE_REALTIME_INK_ENABLED"] == "1"
            && ProcessInfo.processInfo.environment["QWEN_SKYDIVE_REALTIME_INK_LINES_ENABLED"] == "1"
    }

    init() throws { worker = try WorkerPipe(argument: "--skydive-realtime-worker") }

    func routes() async throws -> [PictureRoute] {
        let message = try await worker.receive(Reply.self)
        guard message.kind == "routes", let routes = message.routes else { throw WorkerPipe.Failure.unavailable }
        return routes
    }

    func exchange(_ sdp: String, with route: PictureRoute) async throws -> String {
        try await worker.send(Offer(model: route.model, endpoint: route.endpoint, sdp: sdp))
        return try await worker.receive(Reply.self).answer()
    }

    func close() { worker.cancel() }

    #if SKYDIVE_DESKTOP_TEST
    static func verifyRejectionReplies() -> Bool {
        let expected: [Rejection] = [.accessDenied, .rateOrQuotaLimit, .sdpExchangeFailed]
        for reason in expected {
            let body = Data("""
                {"kind":"rejected","reason":"\(reason.rawValue)","message":"synthetic-private-body"}
                """.utf8)
            do {
                let reply = try JSONDecoder().decode(Reply.self, from: body)
                _ = try reply.answer()
                return false
            } catch let rejection as Rejection {
                guard rejection == reason,
                      !rejection.localizedDescription.contains("synthetic-private-body") else { return false }
            } catch {
                return false
            }
        }
        return true
    }
    #endif
}
#endif
