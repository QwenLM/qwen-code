import ApplicationServices
import Carbon
import Foundation

enum WindowControls {
    struct Control: Sendable {
        let role: String
        let frame: CGRect
    }

    final class ReadScope {
        let deadline: TimeInterval
        private let authorized: () -> Bool
        private var revoked = false

        init(deadline: TimeInterval, authorized: @escaping () -> Bool) {
            self.deadline = deadline
            self.authorized = authorized
        }

        var active: Bool {
            if !revoked {
                revoked = Task.isCancelled || ProcessInfo.processInfo.systemUptime >= deadline || !authorized()
            }
            return !revoked
        }

        func request<T>(_ call: () -> T?) -> T? {
            guard active else { return nil }
            let result = call()
            return active ? result : nil
        }
    }

    static var authorized: Bool {
        !IsSecureEventInputEnabled() && AXIsProcessTrusted() && CGPreflightScreenCaptureAccess()
    }

    static func read(pid: pid_t, window: CGRect, region: CGRect) -> [Control]? {
        let scope = ReadScope(deadline: ProcessInfo.processInfo.systemUptime + 0.35) { authorized }
        guard scope.active else { return nil }
        let app = AXUIElementCreateApplication(pid)
        guard let windows = elements(app, kAXWindowsAttribute, limit: 17, scope: scope),
              windows.count <= 16 else { return nil }
        var root: AXUIElement?
        for element in windows {
            guard isOwned(element, by: pid, scope: scope) else { return nil }
            if attribute(element, kAXMinimizedAttribute, scope: scope) as? Bool == true { continue }
            guard attribute(element, kAXRoleAttribute, scope: scope) as? String == kAXWindowRole,
                  let frame = bounds(element, scope: scope) else { return nil }
            guard approximatelyEqual(frame, window) else { continue }
            guard root == nil else { return nil }
            root = element
        }
        guard let root,
              let children = elements(root, kAXChildrenAttribute, limit: 32, scope: scope) else { return nil }
        var pending = children.reversed().map { ($0, 1) }
        var controls: [Control] = []
        var visited: Set<AXUIElement> = []
        let controlRoles: Set<String> = [
            kAXButtonRole, kAXCheckBoxRole, kAXRadioButtonRole, kAXMenuButtonRole,
            kAXPopUpButtonRole, kAXDisclosureTriangleRole, kAXSliderRole,
        ]
        while let (element, depth) = pending.popLast() {
            guard scope.active else { return nil }
            if visited.count >= 64 || controls.count >= 24 { break }
            guard visited.insert(element).inserted,
                  isOwned(element, by: pid, scope: scope),
                  let role = attribute(element, kAXRoleAttribute, scope: scope) as? String
            else { continue }
            if role == kAXTextFieldRole || role == kAXTextAreaRole || role == kAXComboBoxRole { continue }
            if controlRoles.contains(role), let frame = bounds(element, scope: scope),
               region.contains(frame) {
                controls.append(Control(role: role, frame: frame))
            }
            if depth < 5, let children = elements(element, kAXChildrenAttribute, limit: 32, scope: scope) {
                pending.append(contentsOf: children.reversed().map { ($0, depth + 1) })
            }
        }
        return scope.active ? controls : nil
    }

    static func approximatelyEqual(_ left: CGRect, _ right: CGRect) -> Bool {
        abs(left.minX - right.minX) <= 1 && abs(left.minY - right.minY) <= 1
            && abs(left.maxX - right.maxX) <= 1 && abs(left.maxY - right.maxY) <= 1
    }

    static func imageRect(_ frame: CGRect, region: CGRect, image: CGRect) -> CGRect? {
        guard region.contains(frame), region.width > 0, region.height > 0 else { return nil }
        let x = image.width / region.width
        let y = image.height / region.height
        return CGRect(x: image.minX + (frame.minX - region.minX) * x,
                      y: image.maxY - (frame.maxY - region.minY) * y,
                      width: frame.width * x, height: frame.height * y)
    }

    private static func setTimeout(_ element: AXUIElement, deadline: TimeInterval) -> Bool {
        let remaining = deadline - ProcessInfo.processInfo.systemUptime
        return remaining > 0 && AXUIElementSetMessagingTimeout(element, Float(min(remaining, 0.05))) == .success
    }

    private static func isOwned(_ element: AXUIElement, by pid: pid_t, scope: ReadScope) -> Bool {
        var owner: pid_t = 0
        return scope.request { AXUIElementGetPid(element, &owner) } == .success && owner == pid
    }

    private static func attribute(_ element: AXUIElement, _ key: String, scope: ReadScope) -> CFTypeRef? {
        scope.request {
            guard setTimeout(element, deadline: scope.deadline), scope.active else { return nil }
            var value: CFTypeRef?
            return AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success ? value : nil
        }
    }

    private static func elements(_ element: AXUIElement, _ key: String, limit: Int,
                                 scope: ReadScope) -> [AXUIElement]? {
        scope.request {
            guard setTimeout(element, deadline: scope.deadline), scope.active else { return nil }
            var values: CFArray?
            guard AXUIElementCopyAttributeValues(element, key as CFString, 0, limit, &values) == .success else { return nil }
            return values as? [AXUIElement]
        }
    }

    private static func bounds(_ element: AXUIElement, scope: ReadScope) -> CGRect? {
        guard let position = attribute(element, kAXPositionAttribute, scope: scope),
              let size = attribute(element, kAXSizeAttribute, scope: scope),
              CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID()
        else { return nil }
        var point = CGPoint.zero
        var extent = CGSize.zero
        guard AXValueGetValue(position as! AXValue, .cgPoint, &point),
              AXValueGetValue(size as! AXValue, .cgSize, &extent),
              point.x.isFinite, point.y.isFinite, extent.width.isFinite, extent.height.isFinite,
              extent.width > 0, extent.height > 0 else { return nil }
        return CGRect(origin: point, size: extent)
    }
}
