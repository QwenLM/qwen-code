import CryptoKit
import Darwin
import Foundation
import SQLite3

@main
enum TaskStoreTests {
    static let key = SymmetricKey(data: Data(repeating: 41, count: 32))
    static let question = "Private question: 请指出导出菜单 09D7CE"
    static let note = "Local only: 继续核对会议纪要 87A6"

    static func main() async throws {
        let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let directory = root.appendingPathComponent("store", isDirectory: true)
        if CommandLine.arguments.last == "--contend" {
            do {
                _ = try await makeStore(directory).recentPicture()
                _exit(1)
            } catch TaskStoreError.busy {
                _exit(0)
            }
        }
        if CommandLine.arguments.count == 3 {
            let store = makeStore(directory)
            _ = try await store.begin(.picture, question: question)
            _exit(0)
        }

        try runChild(root, "--crash")
        precondition(FileManager.default.fileExists(atPath: directory.appendingPathComponent("tasks.sqlite-wal").path))
        try checkFiles(directory)
        let receipt = try await verifyRecovery(directory, root: root)
        try await verifyIsolation(directory, foreign: receipt)
        try await verifyWrongKey(directory)
        try await verifyForget(directory)
        try await verifyLiveNote(root.appendingPathComponent("live-notes", isDirectory: true))
        try await verifyUnsafePaths(root)
        print("Task store: crash recovery, revisions, private Live notes, workspace isolation, ciphertext, lease and path checks passed")
    }

    static func makeStore(_ directory: URL, workspace: String = "local-workspace-a",
                          key: SymmetricKey = Self.key) -> SkydiveTaskStore {
        SkydiveTaskStore(workspace: workspace, label: "Sandbox", directory: directory, testKey: key)
    }

    static func runChild(_ root: URL, _ mode: String) throws {
        let child = Process()
        child.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
        child.arguments = [root.path, mode]
        try child.run()
        child.waitUntilExit()
        precondition(child.terminationStatus == 0)
    }

    static func verifyRecovery(_ directory: URL, root: URL) async throws -> SkydiveTask {
        let store = makeStore(directory)
        guard let recovered = try await store.recentPicture() else { fatalError("Missing interrupted task") }
        precondition(recovered.question == question && recovered.phase == .interrupted && recovered.revision == 2)
        try runChild(root, "--contend")
        let previous = SkydiveTask(id: recovered.id, revision: 1, kind: .picture, phase: .running, question: nil)
        let retried = try await store.begin(.picture, question: question, retry: recovered)
        precondition(retried.id == recovered.id && retried.revision == 3)
        do {
            try await store.finish(previous, as: .completed)
            fatalError("Old revision changed the retry")
        } catch TaskStoreError.invalidTask {}
        try await store.finish(retried, as: .completed)
        do {
            _ = try await store.begin(.picture, question: question, retry: recovered)
            fatalError("A stale retry reused a completed task")
        } catch TaskStoreError.invalidTask {}
        let result = try await store.recentPicture()
        precondition(result?.phase == .completed && result?.revision == 4 && result?.question == question)
        let live = try await store.begin(.live)
        try await store.finish(live, as: .interrupted)
        let resumed = try await store.begin(.live)
        precondition(resumed.id != live.id && resumed.revision == 1)
        do {
            try await store.finish(live, as: .completed)
            fatalError("The previous Live task changed after resuming")
        } catch TaskStoreError.invalidTask {}
        try await store.finish(resumed, as: .completed)
        let afterLive = try await store.recentPicture()
        precondition(afterLive == result)
        try checkFiles(directory)
        let another = try await store.begin(.picture, question: question)
        try await store.finish(another, as: .interrupted)
        guard let interrupted = try await store.recentPicture() else { fatalError("Missing interrupted task") }
        precondition(interrupted.id == another.id)
        return interrupted
    }

    static func verifyIsolation(_ directory: URL, foreign: SkydiveTask) async throws {
        let other = makeStore(directory, workspace: "local-workspace-b")
        let recent = try await other.recentPicture()
        precondition(recent == nil)
        do {
            _ = try await other.begin(.picture, question: question, retry: foreign)
            fatalError("Task reopened in a different workspace")
        } catch TaskStoreError.invalidTask {}
        do {
            _ = try await other.begin(.picture, question: String(repeating: "a", count: 1001))
            fatalError("Oversized context accepted")
        } catch TaskStoreError.invalidTask {}
    }

    static func verifyWrongKey(_ directory: URL) async throws {
        let wrongKey = SymmetricKey(data: Data(repeating: 13, count: 32))
        do {
            _ = try await makeStore(directory, key: wrongKey).recentPicture()
            fatalError("Context decrypted with a different key")
        } catch CryptoKitError.authenticationFailure {}
    }

    static func verifyForget(_ directory: URL) async throws {
        try await makeStore(directory, workspace: "local-workspace-b").forgetPictures()
        let store = makeStore(directory)
        let before = try await store.recentPicture()
        precondition(before?.question == question)
        try await store.forgetPictures()
        let after = try await store.recentPicture()
        precondition(after == nil)
    }

    static func verifyLiveNote(_ directory: URL) async throws {
        let picture: SkydiveTask
        do {
            let store = makeStore(directory)
            picture = try await store.begin(.picture, question: question)
            try await store.finish(picture, as: .completed)
        }
        execFixtureSQL(directory, "DROP TABLE live_notes; PRAGMA user_version=2;")
        do {
            let store = makeStore(directory)
            let migrated = try await store.recentPicture()
            let empty = try await store.liveNote()
            precondition(migrated?.id == picture.id && migrated?.question == question && empty == nil)
            let started = try await store.beginLive(note: note)
            precondition(started.kind == .live && started.question == nil)
            try await store.finish(started, as: .interrupted)
            try checkFiles(directory)
        }
        let wrongKey = SymmetricKey(data: Data(repeating: 13, count: 32))
        do {
            _ = try await makeStore(directory, key: wrongKey).liveNote()
            fatalError("Live note decrypted with a different key")
        } catch CryptoKitError.authenticationFailure {}
        do {
            let foreign = makeStore(directory, workspace: "local-workspace-b")
            let unrelated = try await foreign.liveNote()
            precondition(unrelated == nil)
            let task = try await foreign.beginLive(note: "Another workspace")
            try await foreign.finish(task, as: .completed)
        }
        do {
            let store = makeStore(directory)
            let restored = try await store.liveNote()
            precondition(restored == note)
            do {
                _ = try await store.beginLive(note: String(repeating: "字", count: 1001))
                fatalError("Oversized Live note accepted")
            } catch TaskStoreError.invalidTask {}
            execFixtureSQL(directory, """
                CREATE TRIGGER abort_note BEFORE UPDATE ON live_notes
                BEGIN SELECT RAISE(ABORT, 'fixture refusal'); END;
                """)
            do {
                _ = try await store.beginLive(note: "Rejected replacement")
                fatalError("A rejected note update started a task")
            } catch TaskStoreError.database {}
            let unchanged = try await store.liveNote()
            precondition(unchanged == note)
            execFixtureSQL(directory, "DROP TRIGGER abort_note;")
            let next = try await store.beginLive(note: "")
            let cleared = try await store.liveNote()
            precondition(cleared == nil)
            try await store.finish(next, as: .completed)
            let again = try await store.beginLive(note: note)
            try await store.finish(again, as: .completed)
            try await store.forgetLiveNote()
            let forgotten = try await store.liveNote()
            let preserved = try await store.recentPicture()
            precondition(forgotten == nil && preserved?.id == picture.id)
        }
        let foreign = try await makeStore(directory, workspace: "local-workspace-b").liveNote()
        precondition(foreign == "Another workspace")
    }

    static func execFixtureSQL(_ directory: URL, _ sql: String) {
        var db: OpaquePointer?
        precondition(sqlite3_open(directory.appendingPathComponent("tasks.sqlite").path, &db) == SQLITE_OK)
        defer { sqlite3_close(db) }
        precondition(sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK)
    }

    static func verifyUnsafePaths(_ root: URL) async throws {
        let publicDirectory = root.appendingPathComponent("public")
        precondition(mkdir(publicDirectory.path, 0o755) == 0)
        do {
            _ = try await makeStore(publicDirectory).recentPicture()
            fatalError("Public store directory accepted")
        } catch TaskStoreError.unsafeLocation {}
        let linkDirectory = root.appendingPathComponent("link")
        precondition(mkdir(linkDirectory.path, 0o700) == 0)
        precondition(symlink(publicDirectory.path, linkDirectory.appendingPathComponent("tasks.sqlite").path) == 0)
        do {
            _ = try await makeStore(linkDirectory).recentPicture()
            fatalError("Symlink accepted")
        } catch TaskStoreError.unsafeLocation {}
    }

    static func checkFiles(_ directory: URL) throws {
        for file in try FileManager.default.contentsOfDirectory(atPath: directory.path) {
            let url = directory.appendingPathComponent(file)
            let bytes = try Data(contentsOf: url)
            precondition(bytes.range(of: Data(question.utf8)) == nil)
            precondition(bytes.range(of: Data(note.utf8)) == nil)
            let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
            precondition((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o600)
        }
    }
}
