import CryptoKit
import Darwin
import Foundation
import Security
import SQLite3

struct SkydiveTask: Equatable, Sendable {
    enum Kind: String, Sendable { case picture, live }
    enum Phase: String, Sendable { case running, completed, failed, interrupted }

    let id: String
    let revision: Int64
    let kind: Kind
    let phase: Phase
    let question: String?
}

enum TaskStoreError: Error {
    case unsafeLocation, busy, invalidTask, missingKey, database
}

actor SkydiveTaskStore {
    nonisolated let label: String
    private let workspace: String
    private let directory: URL
    private let testKey: SymmetricKey?
    private var database: TaskDatabase?

    init(workspace: String, label: String, directory: URL, testKey: SymmetricKey? = nil) {
        self.workspace = workspace
        self.label = label
        self.directory = directory
        self.testKey = testKey
    }

    static func desktop() -> SkydiveTaskStore? {
        let environment = ProcessInfo.processInfo.environment
        guard let id = environment["QWEN_SKYDIVE_WORKSPACE_ID"], validWorkspace(id),
              let label = environment["QWEN_SKYDIVE_WORKSPACE_LABEL"],
              let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
        else { return nil }
        return SkydiveTaskStore(workspace: id, label: label,
                                directory: support.appendingPathComponent("Qwen Skydive Preview", isDirectory: true))
    }

    private static func validWorkspace(_ id: String) -> Bool {
        !id.isEmpty && id.utf8.count <= 256 && !id.unicodeScalars.contains { CharacterSet.controlCharacters.contains($0) }
    }

    private func connection() throws -> TaskDatabase {
        if let database { return database }
        guard Self.validWorkspace(workspace) else { throw TaskStoreError.invalidTask }
        let db = try TaskDatabase(directory: directory, testKey: testKey)
        database = db
        return db
    }

    func recentPicture() throws -> SkydiveTask? {
        let db = try connection()
        return try db.statement("""
            SELECT id, revision, phase, context FROM tasks
            WHERE workspace = ? AND kind = 'picture' AND phase <> 'running'
            ORDER BY updated_at DESC, rowid DESC LIMIT 1
            """) { statement in
            try db.bind(workspace, to: 1, in: statement)
            guard try db.row(statement) else { return nil }
            let id = db.string(statement, 0)
            guard let phase = SkydiveTask.Phase(rawValue: db.string(statement, 2)),
                  let blob = sqlite3_column_blob(statement, 3) else { throw TaskStoreError.database }
            let sealed = Data(bytes: blob, count: Int(sqlite3_column_bytes(statement, 3)))
            let clear = try AES.GCM.open(AES.GCM.SealedBox(combined: sealed), using: db.key,
                                         authenticating: associatedData(id))
            guard let question = String(data: clear, encoding: .utf8) else { throw TaskStoreError.database }
            return SkydiveTask(id: id, revision: sqlite3_column_int64(statement, 1),
                               kind: .picture, phase: phase, question: question)
        }
    }

    func liveNote() throws -> String? {
        let db = try connection()
        return try db.statement("SELECT context FROM live_notes WHERE workspace = ?") { statement in
            try db.bind(workspace, to: 1, in: statement)
            guard try db.row(statement) else { return nil }
            guard let blob = sqlite3_column_blob(statement, 0) else { throw TaskStoreError.database }
            let sealed = Data(bytes: blob, count: Int(sqlite3_column_bytes(statement, 0)))
            let clear = try AES.GCM.open(AES.GCM.SealedBox(combined: sealed), using: db.key,
                                         authenticating: liveNoteAssociatedData)
            guard let note = String(data: clear, encoding: .utf8) else { throw TaskStoreError.database }
            return note
        }
    }

    func beginLive(note: String) throws -> SkydiveTask {
        guard note.utf16.count <= 1000 else { throw TaskStoreError.invalidTask }
        let db = try connection()
        try db.statement("BEGIN IMMEDIATE", db.done)
        do {
            let task = try begin(.live)
            if note.isEmpty {
                try forgetLiveNote()
            } else {
                let sealed = try AES.GCM.seal(Data(note.utf8), using: db.key, authenticating: liveNoteAssociatedData)
                guard let bytes = sealed.combined else { throw TaskStoreError.database }
                try db.statement("""
                    INSERT INTO live_notes (workspace, context) VALUES (?, ?)
                    ON CONFLICT(workspace) DO UPDATE SET context = excluded.context
                    """) { statement in
                    try db.bind(workspace, to: 1, in: statement)
                    try db.bind(bytes, to: 2, in: statement)
                    try db.change(statement)
                }
            }
            try db.statement("COMMIT", db.done)
            return task
        } catch {
            try db.statement("ROLLBACK", db.done)
            throw error
        }
    }

    func forgetLiveNote() throws {
        let db = try connection()
        try db.statement("DELETE FROM live_notes WHERE workspace = ?") { statement in
            try db.bind(workspace, to: 1, in: statement)
            try db.done(statement)
        }
    }

    // An explicit retry reopens the interrupted task under a new revision.
    func begin(_ kind: SkydiveTask.Kind, question: String? = nil, retry: SkydiveTask? = nil) throws -> SkydiveTask {
        switch kind {
        case .picture:
            guard let question, !question.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  question.utf16.count <= 1000 else { throw TaskStoreError.invalidTask }
        case .live:
            guard question == nil, retry == nil else { throw TaskStoreError.invalidTask }
        }
        let db = try connection()
        let id = retry?.id ?? UUID().uuidString
        let revision = (retry?.revision ?? 0) + 1
        if let retry {
            guard retry.kind == .picture, retry.phase == .interrupted, retry.question == question else {
                throw TaskStoreError.invalidTask
            }
            try db.statement("""
                UPDATE tasks SET phase = 'running', revision = revision + 1, updated_at = ?
                WHERE workspace = ? AND id = ? AND revision = ? AND kind = 'picture' AND phase = 'interrupted'
                """) { statement in
                try db.bind(Int64(Date().timeIntervalSince1970 * 1000), to: 1, in: statement)
                try db.bind(workspace, to: 2, in: statement)
                try db.bind(id, to: 3, in: statement)
                try db.bind(retry.revision, to: 4, in: statement)
                try db.change(statement)
            }
        } else {
            let context = try question.map {
                let sealed = try AES.GCM.seal(Data($0.utf8), using: db.key, authenticating: associatedData(id))
                guard let bytes = sealed.combined else { throw TaskStoreError.database }
                return bytes
            }
            try db.statement("""
                INSERT INTO tasks (workspace, id, kind, phase, revision, updated_at, context)
                VALUES (?, ?, ?, 'running', 1, ?, ?)
                """) { statement in
                try db.bind(workspace, to: 1, in: statement)
                try db.bind(id, to: 2, in: statement)
                try db.bind(kind.rawValue, to: 3, in: statement)
                try db.bind(Int64(Date().timeIntervalSince1970 * 1000), to: 4, in: statement)
                try db.bind(context, to: 5, in: statement)
                try db.change(statement)
            }
        }
        return SkydiveTask(id: id, revision: revision, kind: kind, phase: .running, question: nil)
    }

    func finish(_ task: SkydiveTask, as phase: SkydiveTask.Phase) throws {
        guard phase != .running, task.phase == .running else { throw TaskStoreError.invalidTask }
        let db = try connection()
        try db.statement("""
            UPDATE tasks SET phase = ?, revision = revision + 1, updated_at = ?
            WHERE workspace = ? AND id = ? AND revision = ? AND phase = 'running'
              AND NOT EXISTS (SELECT 1 FROM action_receipts
                WHERE workspace = tasks.workspace AND task_id = tasks.id AND revision = tasks.revision
                  AND state = 'dispatching')
            """) { statement in
            try db.bind(phase.rawValue, to: 1, in: statement)
            try db.bind(Int64(Date().timeIntervalSince1970 * 1000), to: 2, in: statement)
            try db.bind(workspace, to: 3, in: statement)
            try db.bind(task.id, to: 4, in: statement)
            try db.bind(task.revision, to: 5, in: statement)
            try db.change(statement)
        }
    }

    func queueAction(_ task: SkydiveTask, id: UUID, sequence: Int64) throws {
        guard task.kind == .live, task.phase == .running else { throw TaskStoreError.invalidTask }
        let db = try connection()
        try db.statement("""
            INSERT INTO action_receipts (workspace, task_id, revision, command_id, sequence, state)
            SELECT workspace, id, revision, ?1, ?2, 'queued' FROM tasks
            WHERE workspace = ?3 AND id = ?4 AND revision = ?5 AND kind = 'live' AND phase = 'running'
            ON CONFLICT DO NOTHING
            """) { statement in
            try db.bind(id.uuidString, to: 1, in: statement)
            try db.bind(sequence, to: 2, in: statement)
            try db.bind(workspace, to: 3, in: statement)
            try db.bind(task.id, to: 4, in: statement)
            try db.bind(task.revision, to: 5, in: statement)
            try db.change(statement)
        }
    }

    func moveAction(_ task: SkydiveTask, id: UUID, from: ActionReceipt.State, to: ActionReceipt.State) throws {
        guard task.kind == .live, task.phase == .running else { throw TaskStoreError.invalidTask }
        switch (from, to) {
        case (.queued, .dispatching), (.queued, .skipped),
             (.dispatching, .skipped), (.dispatching, .rejected), (.dispatching, .observed),
             (.dispatching, .dispatched), (.dispatching, .partial), (.dispatching, .uncertain): break
        default: throw TaskStoreError.invalidTask
        }
        let db = try connection()
        try db.statement("""
            UPDATE action_receipts SET state = ?1
            WHERE workspace = ?2 AND task_id = ?3 AND revision = ?4 AND command_id = ?5 AND state = ?6
            """) { statement in
            try db.bind(to.rawValue, to: 1, in: statement)
            try db.bind(workspace, to: 2, in: statement)
            try db.bind(task.id, to: 3, in: statement)
            try db.bind(task.revision, to: 4, in: statement)
            try db.bind(id.uuidString, to: 5, in: statement)
            try db.bind(from.rawValue, to: 6, in: statement)
            try db.change(statement)
        }
    }

    func actionReceipts(_ task: SkydiveTask) throws -> [ActionReceipt] {
        let db = try connection()
        return try db.statement("""
            SELECT command_id, sequence, state FROM action_receipts
            WHERE workspace = ? AND task_id = ? AND revision = ? ORDER BY sequence
            """) { statement in
            try db.bind(workspace, to: 1, in: statement)
            try db.bind(task.id, to: 2, in: statement)
            try db.bind(task.revision, to: 3, in: statement)
            var receipts: [ActionReceipt] = []
            while try db.row(statement) {
                guard let id = UUID(uuidString: db.string(statement, 0)),
                      let state = ActionReceipt.State(rawValue: db.string(statement, 2))
                else { throw TaskStoreError.database }
                receipts.append(ActionReceipt(id: id, sequence: sqlite3_column_int64(statement, 1), state: state))
            }
            return receipts
        }
    }

    func forgetPictures() throws {
        let db = try connection()
        try db.statement("DELETE FROM tasks WHERE workspace = ? AND kind = 'picture' AND phase <> 'running'") { statement in
            try db.bind(workspace, to: 1, in: statement)
            try db.done(statement)
        }
    }

    private func associatedData(_ id: String) -> Data {
        Data("qwen-skydive-picture-v1\0\(workspace)\0\(id)".utf8)
    }

    private var liveNoteAssociatedData: Data {
        Data("qwen-skydive-live-note-v1\0\(workspace)".utf8)
    }
}

// The store actor is the only owner. The OS lock spans connections from separate previews.
private final class TaskDatabase {
    let key: SymmetricKey
    private let db: OpaquePointer
    private let lock: Int32
    private let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

    init(directory: URL, testKey: SymmetricKey?) throws {
        let requestedPath = directory.path
        if mkdir(requestedPath, 0o700) != 0, errno != EEXIST { throw TaskStoreError.unsafeLocation }
        var metadata = stat()
        guard lstat(requestedPath, &metadata) == 0, Self.isPrivate(metadata, type: S_IFDIR),
              let canonical = realpath(requestedPath, nil) else {
            throw TaskStoreError.unsafeLocation
        }
        defer { free(canonical) }
        let path = String(cString: canonical)
        let lease = try Self.openPrivateFile(path + "/tasks.lock")
        var opened: OpaquePointer?
        var transferred = false
        defer {
            if !transferred {
                if let opened { sqlite3_close(opened) }
                close(lease)
            }
        }
        guard flock(lease, LOCK_EX | LOCK_NB) == 0 else { throw TaskStoreError.busy }
        let filename = path + "/tasks.sqlite"
        close(try Self.openPrivateFile(filename))
        for suffix in ["-wal", "-shm"] {
            if lstat(filename + suffix, &metadata) == 0 {
                guard Self.isPrivate(metadata, type: S_IFREG) else { throw TaskStoreError.unsafeLocation }
            } else if errno != ENOENT {
                throw TaskStoreError.unsafeLocation
            }
        }
        guard sqlite3_open_v2(filename, &opened, SQLITE_OPEN_READWRITE | SQLITE_OPEN_NOFOLLOW, nil) == SQLITE_OK,
              let opened else { throw TaskStoreError.database }
        try Self.check(sqlite3_busy_timeout(opened, 500))
        try Self.execute("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;", db: opened)
        guard try Self.scalar("PRAGMA journal_mode=WAL", db: opened) == "wal",
              try Self.scalar("PRAGMA synchronous", db: opened) == "2" else { throw TaskStoreError.database }
        let version = try Self.scalar("PRAGMA user_version", db: opened)
        switch version {
        case "0":
            try Self.execute("""
                BEGIN IMMEDIATE;
                CREATE TABLE tasks (
                  workspace TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('picture', 'live')),
                  phase TEXT NOT NULL CHECK(phase IN ('running', 'completed', 'failed', 'interrupted')),
                  revision INTEGER NOT NULL CHECK(revision > 0), updated_at INTEGER NOT NULL, context BLOB,
                  CHECK((kind = 'picture' AND typeof(context) = 'blob') OR (kind = 'live' AND context IS NULL)),
                  PRIMARY KEY(workspace, id)
                );
                CREATE UNIQUE INDEX active_task ON tasks(phase) WHERE phase = 'running';
                CREATE INDEX recent_tasks ON tasks(workspace, kind, updated_at DESC);
                PRAGMA user_version=1;
                COMMIT;
                """, db: opened)
        case "1", "2", "3": break
        default: throw TaskStoreError.database
        }
        if version == "0" || version == "1" {
            try Self.execute("""
                BEGIN IMMEDIATE;
                CREATE TABLE action_receipts (
                  workspace TEXT NOT NULL, task_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision > 0),
                  command_id TEXT NOT NULL, sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 96),
                  state TEXT NOT NULL CHECK(state IN (
                    'queued', 'dispatching', 'skipped', 'rejected', 'observed', 'dispatched', 'partial', 'uncertain'
                  )),
                  PRIMARY KEY (workspace, task_id, revision, command_id),
                  UNIQUE (workspace, task_id, revision, sequence)
                );
                CREATE TRIGGER settle_live_actions AFTER UPDATE OF phase ON tasks
                WHEN OLD.kind = 'live' AND OLD.phase = 'running' AND NEW.phase <> 'running'
                BEGIN
                  UPDATE action_receipts SET state = CASE state WHEN 'queued' THEN 'skipped' ELSE 'uncertain' END
                  WHERE workspace = OLD.workspace AND task_id = OLD.id AND revision = OLD.revision
                    AND state IN ('queued', 'dispatching');
                END;
                PRAGMA user_version=2;
                COMMIT;
                """, db: opened)
        }
        if version != "3" {
            try Self.execute("""
                BEGIN IMMEDIATE;
                CREATE TABLE live_notes (
                  workspace TEXT PRIMARY KEY NOT NULL,
                  context BLOB NOT NULL CHECK(typeof(context) = 'blob')
                );
                PRAGMA user_version=3;
                COMMIT;
                """, db: opened)
        }
        if let testKey {
            key = testKey
        } else {
            let hasContext = try Self.scalar("""
                SELECT EXISTS(SELECT 1 FROM tasks WHERE kind = 'picture') OR EXISTS(SELECT 1 FROM live_notes)
                """, db: opened) == "1"
            key = try Self.keychainKey(mayCreate: !hasContext)
        }
        try Self.execute("UPDATE tasks SET phase = 'interrupted', revision = revision + 1 WHERE phase = 'running'", db: opened)
        db = opened
        lock = lease
        transferred = true
    }

    deinit {
        sqlite3_close(db)
        close(lock)
    }

    func statement<T>(_ sql: String, _ body: (OpaquePointer) throws -> T) throws -> T {
        try Self.statement(sql, db: db, body)
    }

    private static func statement<T>(_ sql: String, db: OpaquePointer,
                                     _ body: (OpaquePointer) throws -> T) throws -> T {
        var statement: OpaquePointer?
        try check(sqlite3_prepare_v2(db, sql, -1, &statement, nil))
        guard let statement else { throw TaskStoreError.database }
        defer { sqlite3_finalize(statement) }
        return try body(statement)
    }

    private static func scalar(_ sql: String, db: OpaquePointer) throws -> String {
        try statement(sql, db: db) { statement in
            guard sqlite3_step(statement) == SQLITE_ROW, let value = sqlite3_column_text(statement, 0) else {
                throw TaskStoreError.database
            }
            return String(cString: value)
        }
    }

    private static func execute(_ sql: String, db: OpaquePointer) throws {
        try check(sqlite3_exec(db, sql, nil, nil, nil))
    }

    private static func check(_ code: Int32) throws {
        guard code == SQLITE_OK else { throw TaskStoreError.database }
    }

    func string(_ statement: OpaquePointer, _ index: Int32) -> String {
        sqlite3_column_text(statement, index).map { String(cString: $0) } ?? ""
    }

    func bind(_ value: String, to index: Int32, in statement: OpaquePointer) throws {
        try Self.check(sqlite3_bind_text(statement, index, value, -1, transient))
    }

    func bind(_ value: Int64, to index: Int32, in statement: OpaquePointer) throws {
        try Self.check(sqlite3_bind_int64(statement, index, value))
    }

    func bind(_ value: Data?, to index: Int32, in statement: OpaquePointer) throws {
        guard let value else { try Self.check(sqlite3_bind_null(statement, index)); return }
        try value.withUnsafeBytes {
            try Self.check(sqlite3_bind_blob(statement, index, $0.baseAddress, Int32($0.count), transient))
        }
    }

    func row(_ statement: OpaquePointer) throws -> Bool {
        switch sqlite3_step(statement) {
        case SQLITE_ROW: return true
        case SQLITE_DONE: return false
        default: throw TaskStoreError.database
        }
    }

    func done(_ statement: OpaquePointer) throws {
        guard sqlite3_step(statement) == SQLITE_DONE else { throw TaskStoreError.database }
    }

    func change(_ statement: OpaquePointer) throws {
        try done(statement)
        guard sqlite3_changes(db) == 1 else { throw TaskStoreError.invalidTask }
    }

    private static func isPrivate(_ metadata: stat, type: mode_t) -> Bool {
        metadata.st_mode & S_IFMT == type && metadata.st_uid == geteuid() && metadata.st_mode & 0o077 == 0
            && (type != S_IFREG || metadata.st_nlink == 1)
    }

    private static func openPrivateFile(_ path: String) throws -> Int32 {
        let descriptor = open(path, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK, mode_t(0o600))
        var metadata = stat()
        guard descriptor >= 0 else { throw TaskStoreError.unsafeLocation }
        guard fstat(descriptor, &metadata) == 0, isPrivate(metadata, type: S_IFREG) else {
            close(descriptor)
            throw TaskStoreError.unsafeLocation
        }
        return descriptor
    }

    private static func keychainKey(mayCreate: Bool) throws -> SymmetricKey {
        let identity: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "com.alibaba.qwen-code.skydive.preview.tasks",
            kSecAttrAccount as String: "sqlite-v1",
        ]
        var query = identity
        query[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecSuccess, let bytes = result as? Data, bytes.count == 32 {
            return SymmetricKey(data: bytes)
        }
        guard status == errSecItemNotFound, mayCreate else { throw TaskStoreError.missingKey }
        let key = SymmetricKey(size: .bits256)
        var item = identity
        item[kSecValueData as String] = key.withUnsafeBytes { Data($0) }
        guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw TaskStoreError.missingKey }
        return key
    }
}
