import AppKit
import Carbon
import CryptoKit
import Foundation

@main
enum InputTakeoverSmoke {
    private enum Case: String { case delivery, disabled, activity }

    private struct Failure: LocalizedError {
        let errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }

    @MainActor
    static func main() async {
        guard CGPreflightListenEventAccess(), !IsSecureEventInputEnabled()
        else {
            fputs("The input smoke needs an unprotected session with existing Input Monitoring permission.\n", stderr)
            exit(77)
        }
        _ = NSApplication.shared.setActivationPolicy(.prohibited)
        let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        do {
            for test in [Case.disabled, .activity] { _ = try await verify(test, in: root) }
            guard CGPreflightPostEventAccess() else {
                fputs("Disabled tap and changed counter passed. The native callback requires existing posting permission.\n", stderr)
                exit(77)
            }
            let receipts = try await verify(.delivery, in: root)
            if CommandLine.arguments.last == "--receipts-json" {
                let values: [[String: Any]] = receipts.map {
                    ["commandId": $0.id.uuidString.lowercased(), "seq": $0.sequence, "disposition": $0.state.rawValue]
                }
                let json = try JSONSerialization.data(withJSONObject: values, options: [.sortedKeys])
                print(String(decoding: json, as: UTF8.self))
            } else {
                print("Native passive input, disabled tap, and counter change each revoked the draft before its next edit.")
            }
        } catch {
            fputs("\(error.localizedDescription)\n", stderr)
            exit(1)
        }
    }

    @MainActor
    private static func verify(_ test: Case, in root: URL) async throws -> [ActionReceipt] {
        func store() -> SkydiveTaskStore {
            SkydiveTaskStore(workspace: "input-smoke", label: "Test draft",
                             directory: root.appendingPathComponent(test.rawValue),
                             testKey: SymmetricKey(data: Data(repeating: 7, count: 32)))
        }
        let (task, expected) = try await runBatch(test, store: store())
        let receipts = try await store().actionReceipts(task)
        guard receipts == expected
        else { throw Failure("Reopened SQLite did not report observed and skipped (\(test.rawValue)).") }
        return receipts
    }

    @MainActor
    private static func runBatch(_ test: Case, store db: SkydiveTaskStore) async throws -> (SkydiveTask, [ActionReceipt]) {
        let task = try await db.begin(.live)
        let batch = LocalActionBatch(store: db, task: task)
        let editor = NSTextView()
        editor.string = "Draft: "
        editor.setSelectedRange(NSRange(location: editor.string.utf16.count, length: 0))
        let first = LocalAction(id: UUID(), sequence: 1, text: "first")
        let second = LocalAction(id: UUID(), sequence: 2, text: "second")
        var inputCount: UInt32 = 12
        var interruptions: [LocalInputMonitor.Reason] = []
        var cutoff: Int64?
        guard let monitor = LocalInputMonitor(fixtureInputCount: { inputCount }, onRevoke: { reason in
            interruptions.append(reason)
            cutoff = batch.revoke()
        }) else { throw Failure("Could not install the passive tap for the fixture PID.") }
        defer { monitor.close() }
        guard try await batch.enqueue(first),
              try await batch.dispatch(isCurrent: { monitor.permitsDispatch() }, apply: { text in
                  editor.insertText(text, replacementRange: editor.selectedRange())
                  return editor.string == "Draft: first" ? .observed : .uncertain
              })?.state == .observed,
              try await batch.enqueue(second),
              interruptions.isEmpty
        else { throw Failure("Could not observe the first edit and stage the second (\(test.rawValue)).") }

        switch test {
        case .delivery:
            guard monitor.postFixtureRelease() else { throw Failure("Could not post the release event to the fixture.") }
            let deadline = ContinuousClock.now + .seconds(2)
            while interruptions.isEmpty, ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(10))
            }
            guard interruptions == [.input] else { throw Failure("Native key-up never revoked the test batch.") }
        case .disabled:
            monitor.disableFixtureTap()
        case .activity:
            inputCount += 1
        }

        var dispatchedLate = false
        let skipped = try await batch.dispatch(isCurrent: { monitor.permitsDispatch() }, apply: { _ in
            dispatchedLate = true
            return .uncertain
        })
        monitor.close()
        let expected: LocalInputMonitor.Reason = test == .disabled ? .unavailable : .input
        guard skipped?.state == .skipped, !dispatchedLate, interruptions == [expected], cutoff == 2,
              !monitor.permitsDispatch(), editor.string == "Draft: first",
              try await !batch.enqueue(LocalAction(id: UUID(), sequence: 3, text: "late"))
        else { throw Failure("The closed gate allowed overlap or misreported takeover (\(test.rawValue)).") }

        try await batch.finish(as: .interrupted)
        return (task, [
            ActionReceipt(id: first.id, sequence: 1, state: .observed),
            ActionReceipt(id: second.id, sequence: 2, state: .skipped),
        ])
    }
}
