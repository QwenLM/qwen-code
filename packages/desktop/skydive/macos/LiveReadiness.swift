import Foundation

enum CaptureAdmission {
    case pending, allowed, closed

    mutating func allow() {
        if self == .pending { self = .allowed }
    }

    func admits(capturedAt: Int64, now: Int64) -> Bool {
        self == .allowed && capturedAt > 0 && now >= capturedAt && now - capturedAt <= 500_000_000
    }
}

struct LiveReadiness {
    enum Step: Equatable {
        case configure(channel: Int)
        case attach
        case stop
    }

    private var connected = false
    private var channel: Int?
    private var session: String?
    private var opened: Set<Int> = []
    private var awaitingConfirmation = false
    private(set) var mediaAllowed = false
    private var stopped = false
    private let modalities: Set<String>

    init(modalities: [String] = ["text"]) {
        self.modalities = Set(modalities)
    }

    mutating func connect() -> Step? {
        guard !stopped else { return nil }
        connected = true
        return configureIfReady()
    }

    mutating func opened(_ id: Int) -> Step? {
        guard !stopped else { return nil }
        opened.insert(id)
        return configureIfReady()
    }

    mutating func created(_ id: String, channel candidate: Int) -> Step? {
        guard !stopped else { return nil }
        guard !id.isEmpty, id.utf8.count <= 128 else { return stop() }
        if let session, let channel {
            return session == id && channel == candidate ? nil : stop()
        }
        session = id
        channel = candidate
        return configureIfReady()
    }

    mutating func confirmed(_ id: String, channel candidate: Int, modalities: [String],
                            turnDetection: String, policyMatches: Bool) -> Step? {
        guard !stopped, candidate == channel, awaitingConfirmation || mediaAllowed else { return nil }
        guard policyMatches, id == session, modalities.count == self.modalities.count,
              Set(modalities) == self.modalities, turnDetection == "server_vad",
              connected, opened.contains(candidate)
        else { return stop() }
        guard !mediaAllowed else { return nil }
        awaitingConfirmation = false
        mediaAllowed = true
        return .attach
    }

    mutating func closed(_ candidate: Int) -> Step? {
        opened.remove(candidate)
        return candidate == channel ? stop() : nil
    }

    @discardableResult
    mutating func stop() -> Step? {
        guard !stopped else { return nil }
        stopped = true
        connected = false
        awaitingConfirmation = false
        mediaAllowed = false
        return .stop
    }

    func acceptsData(channel candidate: Int) -> Bool {
        mediaAllowed && candidate == channel
    }

    func acceptsError(channel candidate: Int) -> Bool {
        !stopped && (channel == nil || channel == candidate)
    }

    private mutating func configureIfReady() -> Step? {
        guard connected, let channel, opened.contains(channel), !awaitingConfirmation, !mediaAllowed
        else { return nil }
        awaitingConfirmation = true
        return .configure(channel: channel)
    }
}
