import CryptoKit
import Foundation

private enum Failure: Error {
    case fixture
}

@MainActor
private final class HeldOperation {
    private let handle = OpaquePointer(bitPattern: 0xCAFE)!
    private var reply: (() -> Void)?
    private(set) var cancellations = 0
    private(set) var releases = 0

    func start(immediate: Bool = false) throws -> CuaSdkOperation {
        try CuaSdkOperation.start(cancel: { token in
            precondition(token == self.handle && self.releases == 0)
            self.cancellations += 1
        }, release: { token in
            precondition(token.pointee == self.handle)
            token.pointee = nil
            self.releases += 1
        }) { completion, context, token in
            token.pointee = self.handle
            self.reply = { completion(context, CUA_DRIVER_STATUS_CANCELLED, CuaDriverBuffer(), CuaDriverBuffer()) }
            if immediate { self.complete() }
            return CUA_DRIVER_STATUS_OK
        }
    }

    func complete() {
        let answer = reply
        reply = nil
        answer?()
    }
}

@main
enum CuaSdkOperationSmoke {
    @MainActor
    static func main() async throws {
        let timeout = DispatchWorkItem {
            fputs("The Skydive CUA SDK smoke exceeded its deadline.\n", stderr)
            exit(124)
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + 25, execute: timeout)
        defer { timeout.cancel() }
        let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        try await verifyCancellation(in: root.appendingPathComponent("cancel"))
        try await verifyNativeSession(in: root.appendingPathComponent("readback"))
    }

    @MainActor
    private static func verifyCancellation(in directory: URL) async throws {
        let early = HeldOperation()
        let earlyOperation = try early.start(immediate: true)
        let completed = await earlyOperation.complete()
        try require(completed.status == CUA_DRIVER_STATUS_CANCELLED && early.releases == 1 && early.cancellations == 0)
        let orphaned = HeldOperation()
        _ = try orphaned.start()
        try require(orphaned.cancellations == 1 && orphaned.releases == 1)
        orphaned.complete()
        do {
            _ = try CuaSdkOperation.start { _, _, _ in CUA_DRIVER_STATUS_INVALID_ARGUMENT }
            throw Failure.fixture
        } catch CuaSdkOperation.Failure.start(let status) {
            try require(status == CUA_DRIVER_STATUS_INVALID_ARGUMENT)
        }

        let action = LocalAction(id: UUID(), sequence: 1, text: "Draft segment")
        let task = try await runCancelledBatch(in: directory, action: action)
        let receipts = try await store(directory).actionReceipts(task)
        try require(receipts == [ActionReceipt(id: action.id, sequence: 1, state: .uncertain)])
        print("CUA SDK operation fixture cancelled once, released after callback, and preserved an uncertain SQLite receipt.")
    }

    @MainActor
    private static func runCancelledBatch(in directory: URL, action: LocalAction) async throws -> SkydiveTask {
        let vault = store(directory)
        let task = try await vault.begin(.live)
        let batch = LocalActionBatch(store: vault, task: task)
        let held = HeldOperation()
        try require(try await batch.enqueue(action))
        let (starts, started) = AsyncStream<Bool>.makeStream(bufferingPolicy: .bufferingNewest(1))
        let dispatch = Task {
            try await batch.dispatch(isCurrent: { true }, submit: { _ in
                guard let operation = try? held.start() else {
                    started.yield(false)
                    return .init(complete: { .uncertain })
                }
                started.yield(true)
                return operation.draftSubmission { _ in preconditionFailure("Cancelled call must not count as a write") }
            })
        }
        var pending = starts.makeAsyncIterator()
        let didStart = await pending.next()
        try require(didStart == true)
        try require(batch.revoke() == 1)
        try require(batch.revoke() == 1 && held.cancellations == 1 && held.releases == 0)
        try require(try await vault.actionReceipts(task).first?.state == .dispatching)
        held.complete()
        let receipt = try await dispatch.value
        try require(receipt?.state == .uncertain && held.releases == 1)
        try require(!(try await batch.enqueue(LocalAction(id: UUID(), sequence: 2, text: "Never sent"))))
        try await batch.finish(as: .interrupted)
        return task
    }

    @MainActor
    private static func verifyNativeSession(in directory: URL) async throws {
        var version = CuaDriverAbiVersion()
        try require(cua_driver_abi_version_v1(&version) == CUA_DRIVER_STATUS_OK)
        try require(cua_driver_abi_is_compatible_v1(1, 1))
        let options = Array("""
            {"authorization":{"allowed_modes":["standard"],"compatibility_mode":"standard",
            "unrestricted_acknowledged":false,"max_session_ttl_seconds":60,"max_idle_ttl_seconds":30}}
            """.utf8)
        var driver: OpaquePointer?
        var error = CuaDriverBuffer()
        let created = cua_driver_create_v1(options, options.count, &driver, &error)
        cua_driver_buffer_free_v1(&error)
        defer { cua_driver_destroy_v1(&driver) }
        try require(created == CUA_DRIVER_STATUS_OK && driver != nil)
        let policy = Array("""
            {"public_session":"skydive-sdk-smoke","mode":"standard","ttl_seconds":30,"idle_ttl_seconds":15}
            """.utf8)
        var session: OpaquePointer?
        let bound = cua_driver_session_create_v1(driver, policy, policy.count, &session, &error)
        cua_driver_buffer_free_v1(&error)
        defer { cua_driver_session_destroy_v1(&session) }
        try require(bound == CUA_DRIVER_STATUS_OK && session != nil)

        let name = Array("check_permissions".utf8)
        let arguments = Array(#"{"prompt":false,"probe_direct_capture":false}"#.utf8)
        @MainActor func startProbe() throws -> CuaSdkOperation {
            try CuaSdkOperation.start { completion, context, token in
                defer { cua_driver_buffer_free_v1(&error) }
                return cua_driver_session_invoke_v1(session, name, name.count, arguments, arguments.count,
                                                    completion, context, token, &error)
            }
        }
        let operation = try startProbe()
        let vault = store(directory)
        let task = try await vault.begin(.live)
        let batch = LocalActionBatch(store: vault, task: task)
        try require(try await batch.enqueue(LocalAction(id: UUID(), sequence: 1, text: "Proof required")))
        var receivedStatus = false
        let receipt = try await batch.dispatch(isCurrent: { true }, submit: { _ in
            operation.draftSubmission { payload in
                let result = try? JSONSerialization.jsonObject(with: payload) as? [String: Any]
                let status = result?["structuredContent"] as? [String: Any]
                receivedStatus = status?["accessibility"] is Bool && status?["screen_recording"] is Bool
                    && status?["direct_capture_status"] as? String == "not_checked"
                return false
            }
        })
        try require(receivedStatus && receipt?.state == .uncertain)
        try await batch.finish(as: .interrupted)

        let cancellation = try startProbe()
        cancellation.cancel()
        cancellation.cancel()
        let cancelled = await cancellation.complete()
        try require(cancelled.status == CUA_DRIVER_STATUS_CANCELLED || cancelled.status == CUA_DRIVER_STATUS_OK)
        cua_driver_session_destroy_v1(&session)
        let shutdown = try CuaSdkOperation.start { completion, context, token in
            defer { cua_driver_buffer_free_v1(&error) }
            return cua_driver_shutdown_v1(driver, completion, context, token, &error)
        }
        let closed = await shutdown.complete()
        try require(closed.status == CUA_DRIVER_STATUS_OK)
        print("Vendored CUA SDK completed a non-prompting session call, cancellation request and shutdown; success without edit readback remained uncertain.")
    }

    private static func store(_ directory: URL) -> SkydiveTaskStore {
        SkydiveTaskStore(workspace: "cua-sdk-operation-fixture", label: "SDK operation", directory: directory,
                         testKey: SymmetricKey(data: Data(repeating: 19, count: 32)))
    }

    private static func require(_ passed: Bool, line: UInt = #line) throws {
        guard passed else {
            fputs("Skydive CUA SDK fixture rejected a result at line \(line).\n", stderr)
            throw Failure.fixture
        }
    }
}
