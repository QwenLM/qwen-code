import AppKit
import CryptoKit
import Darwin
import Foundation

private final class DraftFixtureWindow: NSWindow {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

@main
enum CuaDraftFixture {
    private static let first = LocalAction(id: UUID(uuidString: "7984F3E5-5682-48A9-AC61-1807D5C4C733")!,
                                          sequence: 1, text: "会议纪要")
    private static let second = LocalAction(id: UUID(uuidString: "4B842813-B5DA-4503-B7F5-D2A3E1FC71D8")!,
                                           sequence: 2, text: " 第二段")
    private static let prefix = "Draft: "
    private static let siblingValue = "Untouched"

    @MainActor
    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let label = "Skydive draft \(UUID().uuidString)"
        let draft = NSTextField(string: prefix)
        draft.setAccessibilityLabel(label)
        let sibling = NSTextField(string: siblingValue)
        sibling.setAccessibilityLabel("Skydive sibling")
        sibling.isEditable = false
        let window = DraftFixtureWindow(contentRect: NSRect(x: 160, y: 160, width: 420, height: 90),
                                        styleMask: [.titled], backing: .buffered, defer: false)
        window.title = "Skydive CUA test fixture"
        window.isReleasedWhenClosed = false
        window.isRestorable = false
        window.isMovable = false
        window.ignoresMouseEvents = true
        draft.frame = NSRect(x: 16, y: 52, width: 380, height: 24)
        sibling.frame = NSRect(x: 16, y: 16, width: 380, height: 24)
        window.contentView?.addSubview(draft)
        window.contentView?.addSubview(sibling)
        window.orderFrontRegardless()
        Task {
            do {
                try await verify(window: window, draft: draft, sibling: sibling, label: label)
                window.orderOut(nil)
                exit(0)
            } catch {
                window.orderOut(nil)
                FileHandle.standardError.write(Data("Skydive fixture could not verify draft dispatch.\n".utf8))
                exit(1)
            }
        }
        app.run()
    }

    @MainActor
    private static func verify(window: NSWindow, draft: NSTextField, sibling: NSTextField, label: String) async throws {
        let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let task = try await runBatch(root: root, window: window, draft: draft, sibling: sibling, label: label)
        let receipts = try await store(root).actionReceipts(task)
        try require(receipts.count == 2 && receipts[0].id == first.id && receipts[0].state == .observed &&
                    receipts[1].id == second.id && receipts[1].state == .skipped)
        try emit([
            "type": "receipts",
            "receipts": receipts.map {
                ["commandId": $0.id.uuidString.lowercased(), "seq": Int($0.sequence), "disposition": $0.state.rawValue]
            },
        ])
    }

    @MainActor
    private static func runBatch(root: URL, window: NSWindow, draft: NSTextField, sibling: NSTextField,
                                 label: String) async throws -> SkydiveTask {
        let db = store(root)
        let task = try await db.begin(.live)
        let batch = LocalActionBatch(store: db, task: task)
        let windowId = window.windowNumber
        func matches(_ expected: String) -> Bool {
            window.windowNumber == windowId && window.isVisible &&
                draft.window === window && draft.stringValue == expected && sibling.stringValue == siblingValue
        }
        try emit(["type": "target", "windowId": windowId, "label": label, "expected": prefix])
        try require(try await batch.enqueue(first))
        try await prepare(first, before: prefix)
        let observed = try await batch.dispatch(isCurrent: { matches(prefix) }, submit: { text in
            do { try emit(["type": "commit", "commandId": first.id.uuidString.lowercased()]) }
            catch { return .init(complete: { .uncertain }) }
            return .init(complete: {
                do {
                    let reply = try await readReply()
                    return reply.type == "observed" && matches(prefix + text) ? .observed : .uncertain
                } catch {
                    return .uncertain
                }
            })
        })
        let unchanged = prefix + first.text
        try require(observed?.state == .observed && matches(unchanged))

        try require(try await batch.enqueue(second))
        try await prepare(second, before: unchanged)
        try require(batch.revoke() == 2)
        let skipped = try await batch.dispatch(isCurrent: { true }, apply: { _ in fatalError("Revoked draft write") })
        try require(skipped?.state == .skipped && matches(unchanged))
        try await batch.finish(as: .interrupted)
        return task
    }

    private static func store(_ root: URL) -> SkydiveTaskStore {
        SkydiveTaskStore(workspace: "cua-draft-fixture", label: "Test editor",
                         directory: root.appendingPathComponent("store"),
                         testKey: SymmetricKey(data: Data(repeating: 19, count: 32)))
    }

    private struct Reply: Decodable, Sendable { let type: String }

    private static func readReply() async throws -> Reply {
        try await Task.detached {
            guard let line = readLine(), line.utf8.count <= 128 else { throw FixtureError.invalid }
            return try JSONDecoder().decode(Reply.self, from: Data(line.utf8))
        }.value
    }

    private static func prepare(_ action: LocalAction, before: String) async throws {
        try emit([
            "type": "prepare",
            "commandId": action.id.uuidString.lowercased(),
            "before": before,
            "segment": action.text,
        ])
        let reply = try await readReply()
        try require(reply.type == "prepared")
    }

    private static func emit(_ message: [String: Any]) throws {
        var data = try JSONSerialization.data(withJSONObject: message)
        data.append(10)
        try FileHandle.standardOutput.write(contentsOf: data)
    }

    private enum FixtureError: Error { case invalid }

    private static func require(_ accepted: Bool) throws {
        if !accepted { throw FixtureError.invalid }
    }
}
