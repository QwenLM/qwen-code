import Foundation

@MainActor
final class CuaSdkOperation {
    struct Reply: Sendable {
        let status: CuaDriverStatus
        let result: Data?
    }

    enum Failure: Error {
        case start(CuaDriverStatus)
        case missingToken
    }

    typealias Start = (CuaDriverCompletionV1, UnsafeMutableRawPointer, UnsafeMutablePointer<OpaquePointer?>) -> CuaDriverStatus

    private final class CallbackContext: Sendable {
        let output: AsyncStream<Reply>.Continuation

        init(_ output: AsyncStream<Reply>.Continuation) {
            self.output = output
        }
    }

    private final class Token {
        private var handle: OpaquePointer?
        private var cancelled = false
        private let request: (OpaquePointer?) -> Void
        private let release: (UnsafeMutablePointer<OpaquePointer?>) -> Void

        init(_ handle: OpaquePointer, request: @escaping (OpaquePointer?) -> Void,
             release: @escaping (UnsafeMutablePointer<OpaquePointer?>) -> Void) {
            self.handle = handle
            self.request = request
            self.release = release
        }

        func cancel() {
            guard let handle, !cancelled else { return }
            cancelled = true
            request(handle)
        }

        func finish() {
            guard handle != nil else { return }
            release(&handle)
            handle = nil
        }

        deinit {
            cancel()
            finish()
        }
    }

    private let token: Token
    private let delivery: Task<Reply, Never>

    static func start(
        cancel: @escaping (OpaquePointer?) -> Void = cua_driver_operation_cancel_v1,
        release: @escaping (UnsafeMutablePointer<OpaquePointer?>) -> Void = cua_driver_operation_release_v1,
        _ invoke: Start
    ) throws -> CuaSdkOperation {
        let (stream, output) = AsyncStream<Reply>.makeStream(bufferingPolicy: .bufferingNewest(1))
        let context = Unmanaged.passRetained(CallbackContext(output))
        var handle: OpaquePointer?
        let status = invoke(completionCallback, context.toOpaque(), &handle)
        if status != CUA_DRIVER_STATUS_OK {
            context.release()
            throw Failure.start(status)
        }
        guard let handle else { throw Failure.missingToken }
        return CuaSdkOperation(token: Token(handle, request: cancel, release: release), stream: stream)
    }

    // The SDK calls on a worker thread. Only the copied reply crosses to the main actor.
    private nonisolated static var completionCallback: CuaDriverCompletionV1 {
        { pointer, status, resultBuffer, errorBuffer in
            var result = resultBuffer
            var error = errorBuffer
            let content: Data?
            if let bytes = result.data, (1...65_536).contains(result.len), result.len <= result.capacity {
                content = Data(bytes: bytes, count: result.len)
            } else {
                content = nil
            }
            cua_driver_buffer_free_v1(&result)
            cua_driver_buffer_free_v1(&error)
            guard let pointer else { return }
            let context = Unmanaged<CallbackContext>.fromOpaque(pointer).takeRetainedValue()
            context.output.yield(Reply(status: status, result: content))
            context.output.finish()
        }
    }

    private init(token: Token, stream: AsyncStream<Reply>) {
        self.token = token
        delivery = Task {
            var replies = stream.makeAsyncIterator()
            return await replies.next() ?? Reply(status: CUA_DRIVER_STATUS_INTERNAL, result: nil)
        }
    }

    func cancel() { token.cancel() }

    func complete() async -> Reply {
        let reply = await delivery.value
        token.finish()
        return reply
    }

    func draftSubmission(readback: @escaping (Data) async -> Bool) -> LocalActionBatch.Submission {
        LocalActionBatch.Submission(complete: {
            let reply = await self.complete()
            struct ToolResult: Decodable { let isError: Bool? }
            guard reply.status == CUA_DRIVER_STATUS_OK, let payload = reply.result,
                  let result = try? JSONDecoder().decode(ToolResult.self, from: payload), result.isError != true
            else { return .uncertain }
            return await readback(payload) ? .observed : .uncertain
        }, cancel: { self.cancel() })
    }
}
