import Carbon
import CoreGraphics
import Foundation

@MainActor
final class LocalInputMonitor {
    enum Reason: Equatable {
        case input
        case unavailable
        case stopped
    }

    private let inputCount: () -> UInt32
    private let initialCount: UInt32
    private var onRevoke: ((Reason) -> Void)?
    private var tap: CFMachPort?
    private var source: CFRunLoopSource?

    convenience init?(onRevoke: @escaping (Reason) -> Void) {
        self.init(pid: nil, inputCount: {
            // Swift does not import the C macro kCGAnyInputEventType.
            CGEventSource.counterForEventType(.hidSystemState, eventType: CGEventType(rawValue: UInt32.max)!)
        }, onRevoke: onRevoke)
    }

    private init?(pid: pid_t?, inputCount: @escaping () -> UInt32, onRevoke: @escaping (Reason) -> Void) {
        guard CGPreflightListenEventAccess(), !IsSecureEventInputEnabled() else { return nil }
        self.inputCount = inputCount
        initialCount = inputCount()
        self.onRevoke = onRevoke
        let events: [CGEventType] = [
            .keyDown, .keyUp, .flagsChanged, .mouseMoved, .scrollWheel,
            .leftMouseDown, .leftMouseUp, .leftMouseDragged,
            .rightMouseDown, .rightMouseUp, .rightMouseDragged,
            .otherMouseDown, .otherMouseUp, .otherMouseDragged,
            .tabletPointer, .tabletProximity,
        ]
        let mask = events.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
        let handler: CGEventTapCallBack = { _, type, _, context in
            if let context {
                MainActor.assumeIsolated {
                    let monitor = Unmanaged<LocalInputMonitor>.fromOpaque(context).takeUnretainedValue()
                    let lost = type == .tapDisabledByTimeout || type == .tapDisabledByUserInput
                    monitor.revoke(lost ? .unavailable : .input)
                }
            }
            return nil
        }
        let context = Unmanaged.passUnretained(self).toOpaque()
        let port: CFMachPort?
        if let pid {
            port = CGEvent.tapCreateForPid(pid: pid, place: .headInsertEventTap, options: .listenOnly,
                                           eventsOfInterest: mask, callback: handler, userInfo: context)
        } else {
            port = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly,
                                     eventsOfInterest: mask, callback: handler, userInfo: context)
        }
        guard let port else { return nil }
        tap = port
        guard let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, port, 0)
        else { return nil }
        self.source = source
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        guard CGEvent.tapIsEnabled(tap: port) else { return nil }
    }

    deinit {
        if let source { CFRunLoopSourceInvalidate(source) }
        if let tap { CFMachPortInvalidate(tap) }
    }

    func permitsDispatch() -> Bool {
        guard onRevoke != nil else { return false }
        guard let tap, CFMachPortIsValid(tap), CGEvent.tapIsEnabled(tap: tap),
              CGPreflightListenEventAccess(), !IsSecureEventInputEnabled()
        else {
            revoke(.unavailable)
            return false
        }
        guard inputCount() == initialCount else {
            revoke(.input)
            return false
        }
        return true
    }

    func close() { revoke(.stopped) }

    private func revoke(_ reason: Reason) {
        guard let notify = onRevoke else { return }
        onRevoke = nil
        notify(reason)
        if let source { CFRunLoopSourceInvalidate(source) }
        if let tap { CFMachPortInvalidate(tap) }
        source = nil
        tap = nil
    }

    #if SKYDIVE_TEST
    convenience init?(fixtureInputCount: @escaping () -> UInt32, onRevoke: @escaping (Reason) -> Void) {
        self.init(pid: getpid(), inputCount: fixtureInputCount, onRevoke: onRevoke)
    }

    func disableFixtureTap() {
        if let tap { CGEvent.tapEnable(tap: tap, enable: false) }
    }

    func postFixtureRelease() -> Bool {
        guard permitsDispatch(), CGPreflightPostEventAccess(),
              let source = CGEventSource(stateID: .privateState),
              let up = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(kVK_F20), keyDown: false)
        else { return false }
        up.flags = []
        up.postToPid(getpid())
        return true
    }
    #endif
}
