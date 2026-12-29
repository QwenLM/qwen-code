import AppKit
import CryptoKit
import Darwin
import Foundation
import SQLite3

@main
enum ActionBatchTests {
    private static let first = LocalAction(id: UUID(uuidString: "7984F3E5-5682-48A9-AC61-1807D5C4C733")!,
                                          sequence: 1, text: "会议纪要 — 第一段")
    private static let second = LocalAction(id: UUID(uuidString: "4B842813-B5DA-4503-B7F5-D2A3E1FC71D8")!,
                                           sequence: 2, text: "Privately staged 18FD21")

    @MainActor
    static func main() async throws {
        let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        if CommandLine.arguments.last == "--crash" {
            try await leaveInterruptedIntent(root)
        }
        let task = try await verifyEditorAndTakeover(root)
        let receipts = try await store(root, "editor").actionReceipts(task)
        precondition(receipts == [
            ActionReceipt(id: first.id, sequence: 1, state: .observed),
            ActionReceipt(id: second.id, sequence: 2, state: .skipped),
        ])
        try await verifyIsolation(root, task: task)
        try await verifyPreDispatchRecheck(root)
        try await verifyInFlightTakeover(root, cancelWaiter: false, delivery: .uncertain)
        try await verifyInFlightTakeover(root, cancelWaiter: true, delivery: .observed)
        try await verifyReentrantTakeover(root)
        try await verifyCancellationAfterCompletion(root)
        try await verifyFinishBoundary(root)
        try await verifyLostReceiptWrite(root)
        try await verifyVersionOneMigration(root)
        try await verifyCrash(root)
        if CommandLine.arguments.last == "--receipts-json" {
            let values: [[String: Any]] = receipts.map {
                ["commandId": $0.id.uuidString.lowercased(), "seq": $0.sequence, "disposition": $0.state.rawValue]
            }
            let data = try JSONSerialization.data(withJSONObject: values, options: [.sortedKeys])
            print(String(decoding: data, as: UTF8.self))
        } else {
            print("Local action fixture: editor readback, takeover, duplicate rejection, receipt recovery, and v1 migration passed.")
        }
    }

    @MainActor
    private static func verifyInFlightTakeover(_ root: URL, cancelWaiter: Bool,
                                               delivery: LocalActionBatch.Delivery) async throws {
        let name = cancelWaiter ? "cancelled-waiter" : "async-takeover"
        let task = try await runInFlightTakeover(in: store(root, name), cancelWaiter: cancelWaiter,
                                                delivery: delivery)
        let reread = try await store(root, name).actionReceipts(task)
        precondition(reread == [ActionReceipt(id: first.id, sequence: first.sequence, state: delivery.state)])
    }

    @MainActor
    private static func runInFlightTakeover(in db: SkydiveTaskStore, cancelWaiter: Bool,
                                            delivery: LocalActionBatch.Delivery) async throws -> SkydiveTask {
        let task = try await db.begin(.live)
        let batch = LocalActionBatch(store: db, task: task)
        let queued = try await batch.enqueue(first)
        precondition(queued)
        let (submissions, submitted) = AsyncStream<String>.makeStream()
        var settle: CheckedContinuation<LocalActionBatch.Delivery, Never>?
        var cancelRequests = 0
        let editor = NSTextView()
        let dispatch = Task {
            try await batch.dispatch(isCurrent: { true }, submit: { text in
                .init(complete: {
                    await withCheckedContinuation { completion in
                        settle = completion
                        submitted.yield(text)
                    }
                }, cancel: { cancelRequests += 1 })
            })
        }
        var iterator = submissions.makeAsyncIterator()
        let started = await iterator.next()
        precondition(started == first.text)
        if case .observed = delivery {
            editor.insertText(first.text, replacementRange: editor.selectedRange())
        }
        if cancelWaiter {
            dispatch.cancel()
            let deadline = ContinuousClock.now + .seconds(1)
            while cancelRequests == 0 && ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(5))
            }
        } else {
            precondition(batch.revoke() == 1)
        }
        precondition(cancelRequests == 1, "The active dispatch must receive cancellation before settlement")
        precondition(batch.revoke() == 1 && cancelRequests == 1)
        let inFlight = try await db.actionReceipts(task)
        precondition(inFlight.map(\.state) == [.dispatching])
        let late = try await batch.enqueue(second)
        precondition(!late)
        if case .observed = delivery { precondition(editor.string == first.text) }
        settle?.resume(returning: delivery)
        settle = nil
        submitted.finish()
        let receipt = try await dispatch.value
        precondition(receipt?.state == delivery.state)
        try await batch.finish(as: .interrupted)
        precondition(cancelRequests == 1)
        return task
    }

    @MainActor
    private static func verifyReentrantTakeover(_ root: URL) async throws {
        let db = store(root, "reentrant-takeover")
        let task = try await db.begin(.live)
        let batch = LocalActionBatch(store: db, task: task)
        let queued = try await batch.enqueue(first)
        precondition(queued)
        var cancelRequests = 0
        let receipt = try await batch.dispatch(isCurrent: { true }, submit: { _ in
            precondition(batch.revoke() == 1)
            return .init(complete: {
                precondition(cancelRequests == 1)
                return .uncertain
            }, cancel: { cancelRequests += 1 })
        })
        precondition(receipt?.state == .uncertain && cancelRequests == 1)
        try await batch.finish(as: .interrupted)
    }

    @MainActor
    private static func verifyCancellationAfterCompletion(_ root: URL) async throws {
        let db = store(root, "settled-cancel")
        let task = try await db.begin(.live)
        let batch = LocalActionBatch(store: db, task: task)
        let queued = try await batch.enqueue(first)
        precondition(queued)
        let editor = NSTextView()
        let dispatch = Task {
            try await batch.dispatch(isCurrent: { true }, submit: { text in
                .init(complete: {
                    editor.insertText(text, replacementRange: editor.selectedRange())
                    let settled = editor.string == text
                    withUnsafeCurrentTask { $0?.cancel() }
                    return settled ? .observed : .uncertain
                }, cancel: { fatalError("Cancellation signaled after the operation settled") })
            })
        }
        let receipt = try await dispatch.value
        precondition(receipt?.state == .observed)
        let next = try await batch.enqueue(second)
        precondition(!next)
        try await batch.finish(as: .interrupted)
    }

    private static func store(_ root: URL, _ name: String, workspace: String = "editor") -> SkydiveTaskStore {
        SkydiveTaskStore(workspace: workspace, label: "Test editor",
                         directory: root.appendingPathComponent(name),
                         testKey: SymmetricKey(data: Data(repeating: 7, count: 32)))
    }

    @MainActor
    private static func verifyEditorAndTakeover(_ root: URL) async throws -> SkydiveTask {
        let db = store(root, "editor")
        let task = try await db.begin(.live)
        let batch = LocalActionBatch(store: db, task: task)
        let editor = NSTextView()
        editor.string = "Draft: "
        editor.setSelectedRange(NSRange(location: editor.string.utf16.count, length: 0))
        var submissions = 0
        let insert: (String) -> LocalActionBatch.Delivery = { text in
            submissions += 1
            let expected = editor.string + text
            editor.insertText(text, replacementRange: editor.selectedRange())
            return editor.string == expected ? .observed : .uncertain
        }

        let queuedFirst = try await batch.enqueue(first)
        precondition(queuedFirst)
        let output = try await batch.dispatch(isCurrent: { editor.selectedRange().length == 0 }, apply: insert)
        precondition(output?.state == .observed && submissions == 1 && editor.string == "Draft: " + first.text)
        let duplicate = try await batch.enqueue(first)
        precondition(!duplicate)
        let queuedSecond = try await batch.enqueue(second)
        precondition(queuedSecond)
        precondition(batch.revoke() == 2)
        let skipped = try await batch.dispatch(isCurrent: { true }, apply: insert)
        precondition(skipped?.state == .skipped && submissions == 1 && editor.string == "Draft: " + first.text)
        let late = try await batch.enqueue(LocalAction(id: UUID(), sequence: 3, text: "Late command"))
        precondition(!late)
        try await batch.finish(as: .interrupted)
        return task
    }

    @MainActor
    private static func verifyPreDispatchRecheck(_ root: URL) async throws {
        let db = store(root, "recheck")
        let task = try await db.begin(.live)
        let batch = LocalActionBatch(store: db, task: task)
        let queued = try await batch.enqueue(first)
        precondition(queued)
        let skipped = try await batch.dispatch(isCurrent: {
            batch.revoke()
            return true
        }, apply: { _ in fatalError("Edit ran after the last pre-dispatch check was revoked") })
        precondition(skipped?.state == .skipped)
        try await batch.finish(as: .interrupted)

        let newTask = try await db.begin(.live)
        let resumed = LocalActionBatch(store: db, task: newTask)
        let newCandidate = try await resumed.enqueue(first)
        precondition(newCandidate)
        let staleFocus = try await resumed.dispatch(isCurrent: { false }, apply: { _ in
            fatalError("An invalid editor was edited")
        })
        precondition(staleFocus?.state == .rejected)
        try await resumed.finish(as: .interrupted)
    }

    @MainActor
    private static func verifyFinishBoundary(_ root: URL) async throws {
        let db = store(root, "finish")
        let task = try await db.begin(.live)
        try await db.queueAction(task, id: first.id, sequence: 1)
        do {
            try await db.queueAction(task, id: first.id, sequence: 2)
            fatalError("An existing command ID was admitted again")
        } catch TaskStoreError.invalidTask {}
        try await db.moveAction(task, id: first.id, from: .queued, to: .dispatching)
        do {
            try await db.finish(task, as: .interrupted)
            fatalError("Task closed across an active dispatch boundary")
        } catch TaskStoreError.invalidTask {}
        try await db.moveAction(task, id: first.id, from: .dispatching, to: .uncertain)
        try await db.finish(task, as: .interrupted)

        let nextTask = try await db.begin(.live)
        let next = LocalActionBatch(store: db, task: nextTask)
        let queued = try await next.enqueue(first)
        precondition(queued)
        try await next.finish(as: .interrupted)
        let late = try await next.dispatch(isCurrent: { true }, apply: { _ in fatalError("Late edit") })
        precondition(late == nil)
        let finalReceipts = try await db.actionReceipts(nextTask)
        precondition(finalReceipts.map(\.state) == [.skipped])
    }

    private static func verifyIsolation(_ root: URL, task: SkydiveTask) async throws {
        let other = store(root, "editor", workspace: "another workspace")
        let otherReceipts = try await other.actionReceipts(task)
        precondition(otherReceipts.isEmpty)
        do {
            try await other.queueAction(task, id: first.id, sequence: 1)
            fatalError("Other workspace queued an action")
        } catch TaskStoreError.invalidTask {}
    }

    @MainActor
    private static func verifyLostReceiptWrite(_ root: URL) async throws {
        let directory = root.appendingPathComponent("failed-write")
        let db = store(root, directory.lastPathComponent)
        let task = try await db.begin(.live)
        let batch = LocalActionBatch(store: db, task: task)
        execFixtureSQL(directory, """
            CREATE TRIGGER refuse_observed BEFORE UPDATE OF state ON action_receipts
            WHEN NEW.state = 'observed' BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END;
            """)
        let editor = NSTextView()
        let queued = try await batch.enqueue(first)
        precondition(queued)
        do {
            _ = try await batch.dispatch(isCurrent: { true }, apply: { text in
                editor.insertText(text, replacementRange: editor.selectedRange())
                return editor.string == text ? .observed : .uncertain
            })
            fatalError("The receipt write was supposed to fail")
        } catch TaskStoreError.database {}
        precondition(editor.string == first.text)
        try await batch.finish(as: .interrupted)
        let recovered = try await db.actionReceipts(task)
        precondition(recovered.map(\.state) == [.uncertain] && editor.string == first.text)
        let next = try await db.begin(.live)
        try await db.finish(next, as: .interrupted)
    }

    private static func leaveInterruptedIntent(_ root: URL) async throws -> Never {
        let db = store(root, "crash")
        let task = try await db.begin(.live)
        try await db.queueAction(task, id: first.id, sequence: 1)
        try await db.moveAction(task, id: first.id, from: .queued, to: .dispatching)
        try await db.queueAction(task, id: second.id, sequence: 2)
        try Data(task.id.utf8).write(to: root.appendingPathComponent("crashed-task"))
        _exit(0)
    }

    private static func verifyCrash(_ root: URL) async throws {
        let child = Process()
        child.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
        child.arguments = [root.path, "--crash"]
        try child.run()
        child.waitUntilExit()
        precondition(child.terminationStatus == 0 && child.terminationReason == .exit)
        let directory = root.appendingPathComponent("crash")
        precondition(FileManager.default.fileExists(atPath: directory.appendingPathComponent("tasks.sqlite-wal").path))
        let id = try String(contentsOf: root.appendingPathComponent("crashed-task"), encoding: .utf8)
        let task = SkydiveTask(id: id, revision: 1, kind: .live, phase: .running, question: nil)
        let db = store(root, "crash")
        let receipts = try await db.actionReceipts(task)
        precondition(receipts == [
            ActionReceipt(id: first.id, sequence: 1, state: .uncertain),
            ActionReceipt(id: second.id, sequence: 2, state: .skipped),
        ])
        do {
            try await db.queueAction(task, id: UUID(), sequence: 3)
            fatalError("Previous task revision accepted another action")
        } catch TaskStoreError.invalidTask {}
        for name in ["crash", "editor"] {
            let files = try FileManager.default.contentsOfDirectory(at: root.appendingPathComponent(name),
                                                                    includingPropertiesForKeys: nil)
            for file in files {
                let bytes = try Data(contentsOf: file)
                precondition(bytes.range(of: Data(first.text.utf8)) == nil)
                precondition(bytes.range(of: Data(second.text.utf8)) == nil)
            }
        }
    }

    private static func verifyVersionOneMigration(_ root: URL) async throws {
        let directory = root.appendingPathComponent("migration")
        let question = "A question saved by the original task schema"
        let taskID = try await createVersionOneStore(directory, question: question)
        let task = SkydiveTask(id: taskID, revision: 1, kind: .live, phase: .running, question: nil)
        let db = store(root, "migration")
        let picture = try await db.recentPicture()
        precondition(picture?.question == question && picture?.phase == .completed)
        let receipts = try await db.actionReceipts(task)
        precondition(receipts.isEmpty)
        do {
            try await db.queueAction(task, id: UUID(), sequence: 1)
            fatalError("Migrating an active v1 task must retire its original revision")
        } catch TaskStoreError.invalidTask {}
        let fresh = try await db.begin(.live)
        try await db.queueAction(fresh, id: first.id, sequence: 1)
        let queued = try await db.actionReceipts(fresh)
        precondition(queued.map(\.state) == [.queued])
        try await db.finish(fresh, as: .interrupted)
        let skipped = try await db.actionReceipts(fresh)
        precondition(skipped.map(\.state) == [.skipped])
    }

    private static func createVersionOneStore(_ directory: URL, question: String) async throws -> String {
        let db = store(directory.deletingLastPathComponent(), directory.lastPathComponent)
        let picture = try await db.begin(.picture, question: question)
        try await db.finish(picture, as: .completed)
        let task = try await db.begin(.live)
        execFixtureSQL(directory, """
            DROP TRIGGER settle_live_actions;
            DROP TABLE action_receipts;
            DROP TABLE live_notes;
            PRAGMA user_version=1;
            """)
        return task.id
    }

    private static func execFixtureSQL(_ directory: URL, _ sql: String) {
        var db: OpaquePointer?
        precondition(sqlite3_open(directory.appendingPathComponent("tasks.sqlite").path, &db) == SQLITE_OK)
        defer { sqlite3_close(db) }
        precondition(sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK)
    }
}
