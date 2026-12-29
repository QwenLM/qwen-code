import AppKit
import Carbon
import Darwin

@MainActor
private final class Hotkeys {
    private static let signature: OSType = 0x51575344 // QWSD
    private let target = GetApplicationEventTarget()
    private var handler: EventHandlerRef?
    private var refs: [UInt32: EventHotKeyRef] = [:]
    private var held: Set<UInt32> = []

    func register() {
        var events = [
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed)),
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyReleased)),
        ]
        let status = InstallEventHandler(target, { _, event, context in
            guard let event, let context else { return OSStatus(eventNotHandledErr) }
            return MainActor.assumeIsolated {
                Unmanaged<Hotkeys>.fromOpaque(context).takeUnretainedValue().receive(event)
            }
        }, events.count, &events, Unmanaged.passUnretained(self).toOpaque(), &handler)
        if status != noErr {
            emit(0x21)
            emit(0x3f)
            return
        }
        register(key: UInt32(kVK_F9), id: 1, ready: 0x31, unavailable: 0x21)
        register(key: UInt32(kVK_F10), id: 2, ready: 0x32, unavailable: 0x3f)
    }

    func close() {
        for ref in refs.values { UnregisterEventHotKey(ref) }
        refs = [:]
        held = []
        if let handler { RemoveEventHandler(handler) }
        handler = nil
    }

    private func register(key: UInt32, id: UInt32, ready: UInt8, unavailable: UInt8) {
        var ref: EventHotKeyRef?
        let modifiers = UInt32(controlKey | optionKey | shiftKey)
        let status = RegisterEventHotKey(key, modifiers, EventHotKeyID(signature: Self.signature, id: id),
                                         target, OptionBits(kEventHotKeyExclusive), &ref)
        guard status == noErr, let ref else { emit(unavailable); return }
        refs[id] = ref
        emit(ready)
    }

    private func receive(_ event: EventRef) -> OSStatus {
        var id = EventHotKeyID()
        guard GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID),
                                nil, MemoryLayout<EventHotKeyID>.size, nil, &id) == noErr,
              id.signature == Self.signature, refs[id.id] != nil
        else { return OSStatus(eventNotHandledErr) }
        switch GetEventKind(event) {
        case UInt32(kEventHotKeyPressed):
            if held.insert(id.id).inserted { emit(id.id == 1 ? 0x65 : 0x73) }
        case UInt32(kEventHotKeyReleased):
            held.remove(id.id)
        default:
            return OSStatus(eventNotHandledErr)
        }
        return noErr
    }

    private func emit(_ byte: UInt8) {
        do { try FileHandle.standardOutput.write(contentsOf: Data([byte])) }
        catch { NSApp.terminate(nil) }
    }
}

@main enum SkydiveHotkeys {
    @MainActor
    static func main() {
        guard CommandLine.arguments.count == 1, isParentChannel(STDIN_FILENO), isParentChannel(STDOUT_FILENO) else { return }
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let hotkeys = Hotkeys()
        hotkeys.register()
        DispatchQueue.global(qos: .utility).async {
            var buffer = [UInt8](repeating: 0, count: 16)
            while read(STDIN_FILENO, &buffer, 16) > 0 {}
            DispatchQueue.main.async {
                hotkeys.close()
                app.terminate(nil)
            }
        }
        app.run()
        hotkeys.close()
    }

    private static func isParentChannel(_ fd: Int32) -> Bool {
        var info = stat()
        guard fstat(fd, &info) == 0 else { return false }
        let kind = info.st_mode & S_IFMT
        if kind == S_IFIFO { return true }
        guard kind == S_IFSOCK else { return false }
        var peer = sockaddr()
        var size = socklen_t(MemoryLayout<sockaddr>.size)
        return getpeername(fd, &peer, &size) == 0 && peer.sa_family == AF_UNIX
    }
}
