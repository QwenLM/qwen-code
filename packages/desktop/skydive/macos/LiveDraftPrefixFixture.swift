import CoreFoundation
import Foundation

struct LiveDraftPrefixFixture {
    enum Invalid: Error { case event }

    private struct Seal: Equatable {
        let sequence: Int64
        let line: Data
    }

    let responseID: String
    let itemID: String
    let observation: String
    private var confirmed = false
    private var deadline: TimeInterval?
    private var closed = false
    private var headerRead = false
    private var bytes = Data()
    private var byteCount = 0
    private var deltas: [UUID: Data] = [:]
    private var committed: [UUID: Seal] = [:]

    init(responseID: String, itemID: String, observation: String) {
        self.responseID = responseID
        self.itemID = itemID
        self.observation = observation
    }

    mutating func revoke() { closed = true }

    func isCurrent(at now: TimeInterval) -> Bool {
        !closed && deadline.map { now < $0 } == true
    }

    mutating func receive(_ event: [String: Any], now: TimeInterval) throws -> LocalAction? {
        guard !closed else { return nil }
        let kind = event["type"] as? String
        switch kind {
        case "skydive.fixture.draft.ready":
            guard !confirmed, event["protocol"] as? String == "skydive-lines/1",
                  event["response_id"] as? String == responseID, event["item_id"] as? String == itemID,
                  event["observation_ref"] as? String == observation else { throw Invalid.event }
            confirmed = true
        case "response.created":
            let response = event["response"] as? [String: Any]
            guard confirmed, deadline == nil, response?["id"] as? String == responseID else { throw Invalid.event }
            deadline = now + 15
        case "response.text.delta", "skydive.fixture.segment.committed":
            guard isCurrent(at: now), event["response_id"] as? String == responseID,
                  event["item_id"] as? String == itemID else { throw Invalid.event }
            if kind == "response.text.delta" { try append(event) }
            else { return try seal(event) }
        case "response.done", "input_audio_buffer.speech_started", "input_audio_buffer.committed":
            revoke()
        default: break
        }
        return nil
    }

    private mutating func append(_ event: [String: Any]) throws {
        let indexes = [event["output_index"], event["content_index"]]
        guard indexes.allSatisfy({ value in
            guard let index = value as? NSNumber else { return false }
            return CFGetTypeID(index) != CFBooleanGetTypeID() && index.doubleValue == 0
        }), let id = (event["event_id"] as? String).flatMap(UUID.init(uuidString:)),
              let delta = event["delta"] as? String, !delta.isEmpty else { throw Invalid.event }
        let data = Data(delta.utf8)
        if let prior = deltas[id] {
            guard prior == data else { throw Invalid.event }
            return
        }
        guard deltas.count < 512, byteCount + data.count <= 8_192 else { throw Invalid.event }
        byteCount += data.count
        deltas[id] = data
        bytes.append(data)
        guard bytes.split(separator: 10).allSatisfy({ $0.count <= 512 }) else { throw Invalid.event }
        if !headerRead, let end = bytes.firstIndex(of: 10) {
            guard bytes.prefix(upTo: end) == Data("skydive-lines/1".utf8) else { throw Invalid.event }
            headerRead = true
            bytes.removeFirst(end - bytes.startIndex + 1)
        }
    }

    private mutating func seal(_ event: [String: Any]) throws -> LocalAction? {
        guard event["observation_ref"] as? String == observation, let line = event["line"] as? String,
              let id = (event["command_id"] as? String).flatMap(UUID.init(uuidString:)),
              let ordinal = event["sequence"] as? NSNumber, CFGetTypeID(ordinal) != CFBooleanGetTypeID(),
              (1...96).contains(ordinal.int64Value), ordinal.doubleValue == Double(ordinal.int64Value)
        else { throw Invalid.event }
        let seal = Seal(sequence: ordinal.int64Value, line: Data(line.utf8))
        if let prior = committed[id] {
            guard prior == seal else { throw Invalid.event }
            return nil
        }
        let operation = "TYPE e12 "
        guard headerRead, seal.sequence == Int64(committed.count) + 1,
              let end = bytes.firstIndex(of: 10), bytes.prefix(upTo: end) == seal.line,
              line.hasPrefix(operation) else { throw Invalid.event }
        let encoded = line.dropFirst(operation.count)
        guard encoded.first == "\"", encoded.last == "\"",
              let text = try? JSONDecoder().decode(String.self, from: Data(encoded.utf8)),
              (1...64).contains(text.count), text.unicodeScalars.allSatisfy({
                  !CharacterSet.controlCharacters.contains($0) && $0.properties.generalCategory != .format
                      && $0.value != 0x2028 && $0.value != 0x2029
              }) else { throw Invalid.event }
        bytes.removeFirst(end - bytes.startIndex + 1)
        committed[id] = seal
        return LocalAction(id: id, sequence: seal.sequence, text: text)
    }
}
