import Darwin
import Foundation

final class WorkerPipe {
    enum Failure: Error { case unavailable }

    private let process = Process()
    private let input = Pipe()
    private let output = Pipe()

    private static var paths: (String, String)? {
        let env = ProcessInfo.processInfo.environment
        guard let node = env["QWEN_SKYDIVE_WORKER_NODE"], node.hasPrefix("/"),
              let entry = env["QWEN_SKYDIVE_WORKER_ENTRY"], entry.hasPrefix("/")
        else { return nil }
        return (node, entry)
    }

    static var available: Bool { paths != nil }

    init(argument: String) throws {
        guard let (node, entry) = Self.paths else { throw Failure.unavailable }
        process.executableURL = URL(fileURLWithPath: node)
        process.arguments = [entry, argument]
        let home = ProcessInfo.processInfo.environment["HOME"]
        process.currentDirectoryURL = home.map { URL(fileURLWithPath: $0, isDirectory: true) }
            ?? FileManager.default.homeDirectoryForCurrentUser
        var environment = ["QWEN_CODE_DESKTOP": "1"]
        environment["QWEN_HOME"] = ProcessInfo.processInfo.environment["QWEN_HOME"]
        environment["HOME"] = home
        process.environment = environment
        process.standardInput = input
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        guard fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1) != -1 else {
            throw Failure.unavailable
        }
        try process.run()
    }

    func cancel() {
        if process.isRunning { process.terminate() }
    }

    func send<Message: Encodable>(_ message: Message) async throws {
        var bytes = try JSONEncoder().encode(message)
        bytes.append(10)
        let handle = input.fileHandleForWriting
        let frame = bytes
        try await Task.detached(priority: .userInitiated) { try handle.write(contentsOf: frame) }.value
    }

    func receive<Message: Decodable>(_ type: Message.Type) async throws -> Message {
        let handle = output.fileHandleForReading
        return try await Task.detached(priority: .userInitiated) {
            var bytes = Data()
            var block = [UInt8](repeating: 0, count: 4096)
            while true {
                let count = block.withUnsafeMutableBytes {
                    Darwin.read(handle.fileDescriptor, $0.baseAddress, $0.count)
                }
                if count < 0 && errno == EINTR { continue }
                guard count > 0 else { break }
                bytes.append(contentsOf: block.prefix(count))
                guard bytes.count <= 384 * 1024 else { break }
                if bytes.last == 10 {
                    return try JSONDecoder().decode(Message.self, from: Data(bytes.dropLast()))
                }
            }
            throw Failure.unavailable
        }.value
    }
}
