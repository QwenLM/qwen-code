import AppKit
import Metal
import MetalKit

@main
enum LiveWindowInkSmoke {
    @MainActor
    static func main() async throws {
        let app = NSApplication.shared
        _ = app.setActivationPolicy(.accessory)
        guard let screen = NSScreen.main, let device = MTLCreateSystemDefaultDevice(),
              let renderer = InkMetalRenderer(device: device)
        else { preconditionFailure("The overlay smoke needs an AppKit screen and Metal") }

        let workspace = screen.visibleFrame
        let requestedFrame = CGRect(x: workspace.midX - 150, y: workspace.midY - 110, width: 300, height: 220)
        let window = NSPanel(contentRect: requestedFrame, styleMask: [.borderless, .nonactivatingPanel],
                             backing: .buffered, defer: false)
        window.backgroundColor = .windowBackgroundColor
        window.isOpaque = true
        window.level = .floating
        window.sharingType = .none
        window.orderFrontRegardless()
        defer { window.close() }
        precondition(window.isVisible && !window.isKeyWindow)

        guard let anchor = ownedInkAnchor(for: window)
        else { preconditionFailure("Could not verify the test window's own process") }
        let frame = window.frame
        let onScreen = window.screen ?? screen
        let work = onScreen.visibleFrame
        let geometry = PictureGeometry(display: onScreen.frame, workArea: work, window: frame)!
        let crop = LiveWindowCrop(geometry: geometry, maximumHeight: 1600)!
        let observation = UUID()
        let oldObservation = UUID()
        let base = ProcessInfo.processInfo.systemUptime
        var lines = LiveLineInk()
        lines.setAvailable(true)
        _ = lines.receive(["type": "response.created", "response": ["id": "draw"]], now: base)
        func fragment(_ delta: String, at now: TimeInterval) -> LiveLineInk.Snapshot {
            guard case .snapshot(let snapshot)? = lines.receive(
                ["type": "response.text.delta", "response_id": "draw", "item_id": "ink",
                 "output_index": 0, "content_index": 0, "event_id": UUID().uuidString, "delta": delta], now: base + now
            ) else { preconditionFailure("Valid Live Ink fragment produced no snapshot") }
            return snapshot
        }
        let first = fragment("skydive-lines/1\nPEN s1\nPOINT s1 2500 2500 500 0\n", at: 1)
        let second = fragment("POINT s1 7500 6000 800 20\nEND s1\n", at: 2)
        let callout = fragment("LABEL 5000 4000 \"Skydive Ink\"\nARROW 3000 3000 6000 4500\n", at: 3)
        func approved(frame: CGRect? = nil, anchor otherOwner: InkAnchor? = nil,
                      scope: UUID? = nil, captureExcluded: Bool = true, avoiding: CGRect? = nil) -> LiveWindowInk.Target {
            .init(anchor: otherOwner ?? anchor, observation: scope ?? observation,
                  frame: frame ?? window.frame, approvedArea: work, captureExcluded: captureExcluded, avoiding: avoiding)
        }
        var avoiding: CGRect?
        var resolved = 0
        var targetAvailable = true
        func overlay(resolve: @escaping () -> LiveWindowInk.Target?) -> LiveWindowInk {
            LiveWindowInk(renderer: renderer, crop: crop, anchor: anchor, observation: observation,
                          snapshot: first, resolveTarget: resolve)
        }

        let stroke = overlay {
            resolved += 1
            return targetAvailable ? approved(avoiding: avoiding) : nil
        }
        defer { stroke.retire() }
        let native = stroke.nativePanelForTest
        let keyWindow = app.keyWindow
        precondition(stroke.update(first, from: observation),
                     "Could not show the first point in \(window.frame); overlay frame is \(native.frame)")
        precondition(native.isVisible && !native.isOpaque && native.ignoresMouseEvents && native.sharingType == .none)
        precondition(!native.isKeyWindow && app.keyWindow === keyWindow)
        let number = native.windowNumber
        let firstBounds = native.frame
        precondition(stroke.update(second, from: observation))
        let secondBounds = native.frame
        precondition(native.windowNumber == number && secondBounds.width > firstBounds.width
                     && secondBounds.height > firstBounds.height)
        let prior = resolved
        targetAvailable = false
        precondition(!stroke.update(nil, from: oldObservation))
        targetAvailable = true
        precondition(resolved == prior, "An old binding must not query the current target")
        precondition(native.isVisible && native.frame == secondBounds)
        let oldResponse = LiveLineInk.Snapshot(response: "retired", drawing: first.drawing,
                                               completed: false, expiresAt: first.expiresAt)
        precondition(!stroke.update(oldResponse, from: observation))
        precondition(native.isVisible && native.frame == secondBounds)
        avoiding = secondBounds
        try await waitFor("The panel did not yield to the floating bar during idle") { !native.isVisible }
        avoiding = nil
        try await waitFor("The panel did not recover after the floating bar moved away") { native.isVisible }

        window.setFrameOrigin(CGPoint(x: frame.minX + 18, y: frame.minY + 12))
        precondition(window.frame.origin != frame.origin)
        try await waitFor("The panel did not follow the target during idle") {
            native.windowNumber == number && native.isVisible &&
                native.frame == secondBounds.offsetBy(dx: window.frame.minX - frame.minX,
                                                      dy: window.frame.minY - frame.minY)
        }
        precondition(callout.drawing.arrow != nil && !callout.completed)
        precondition(stroke.update(callout, from: observation))
        guard let label = native.contentView?.subviews.compactMap({ $0 as? NSTextField }).first,
              label.stringValue == "Skydive Ink", !label.isHidden
        else { preconditionFailure("The label must be visible while testing hit-testing") }
        let labelFrame = native.convertToScreen(label.convert(label.bounds, to: nil))
        let hitPoint = CGPoint(x: labelFrame.midX, y: labelFrame.midY)
        precondition(window.frame.contains(hitPoint) && native.frame.contains(hitPoint))
        let probe = NSPanel(contentRect: CGRect(origin: window.frame.origin, size: CGSize(width: 4, height: 4)),
                            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        probe.level = native.level
        probe.ignoresMouseEvents = true
        probe.orderFrontRegardless()
        defer { probe.close() }
        // Query below a fixture-owned window so unrelated windows above the test do not participate.
        try await requireHit(window, at: hitPoint, below: native, phase: "underlay control")
        try await requireHit(window, at: hitPoint, below: probe, phase: "click-through")
        let control = NSPanel(contentRect: native.frame, styleMask: [.borderless, .nonactivatingPanel],
                              backing: .buffered, defer: false)
        control.backgroundColor = .systemBlue
        control.isOpaque = true
        control.level = native.level
        control.orderFrontRegardless()
        control.display()
        probe.orderFrontRegardless()
        try await requireHit(control, at: hitPoint, below: probe, phase: "interactive panel control")
        control.close()
        try await requireHit(window, at: hitPoint, below: probe, phase: "restored click-through")
        precondition(!stroke.update(nil, from: observation))
        precondition(!native.isVisible)
        precondition(!stroke.update(second, from: observation))
        precondition(!native.isVisible)

        let changedOwner = InkAnchor(window: anchor.window, pid: anchor.pid,
                                     processStartedAt: anchor.processStartedAt.addingTimeInterval(1))
        let revocations: [LiveWindowInk.Target?] = [
            nil, approved(anchor: changedOwner), approved(scope: oldObservation),
            approved(frame: window.frame.insetBy(dx: 2, dy: 0)),
            approved(frame: window.frame.offsetBy(dx: work.width, dy: 0)), approved(captureExcluded: false)
        ]
        for target in revocations {
            var current: LiveWindowInk.Target? = approved()
            let stroke = overlay { current }
            precondition(stroke.update(first, from: observation))
            current = target
            try await waitFor("The panel stayed visible after loss of its resolved target") {
                !stroke.nativePanelForTest.isVisible
            }
            current = approved()
            precondition(!stroke.update(second, from: observation))
        }

        let now = ProcessInfo.processInfo.systemUptime
        let short = LiveLineInk.Snapshot(response: first.response, drawing: first.drawing,
                                        completed: false, expiresAt: now + 0.5)
        let idle = LiveWindowInk(renderer: renderer, crop: crop, anchor: anchor,
                                 observation: observation, snapshot: short, resolveTarget: { approved() })
        defer { idle.retire() }
        precondition(idle.update(short, from: observation))
        precondition(idle.nativePanelForTest.isVisible)
        try await waitFor("The overlay must expire without an incoming event") { !idle.nativePanelForTest.isVisible }

        let crossing = LiveLineInk.Snapshot(response: first.response, drawing: first.drawing, completed: false,
                                            expiresAt: ProcessInfo.processInfo.systemUptime + 0.25)
        var enteredResolver = false
        let slow = LiveWindowInk(renderer: renderer, crop: crop, anchor: anchor, observation: observation,
                                 snapshot: crossing) {
            enteredResolver = true
            Thread.sleep(forTimeInterval: 0.30)
            return approved()
        }
        precondition(!slow.update(crossing, from: observation))
        precondition(enteredResolver && !slow.nativePanelForTest.isVisible,
                     "A sample that expires during target resolution must stay hidden")
        verifyPersistentReview(renderer: renderer, first: callout)
        print("Native Live Ink tracked and hid an idle overlay, passed WindowServer hit-testing, and rejected stale, revoked, and expired updates.")
    }

    @MainActor
    private static func waitFor(_ failure: String, condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(1)
        while !condition() && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
        precondition(condition(), failure)
    }

    @MainActor
    private static func verifyPersistentReview(renderer: InkMetalRenderer, first: LiveLineInk.Snapshot) {
        let review = LineInkReview(renderer: renderer)
        let panel = review.panel
        guard let canvas = panel.contentView?.subviews.compactMap({ $0 as? MTKView }).first,
              let label = canvas.subviews.compactMap({ $0 as? NSTextField }).first
        else { preconditionFailure("Review is missing its native canvas and label") }
        panel.orderFrontRegardless()
        defer { panel.close() }
        let number = panel.windowNumber
        precondition(panel.sharingType == .none && !panel.isKeyWindow && canvas.isHidden)
        review.show(first)
        precondition(!canvas.isHidden && !label.isHidden && label.stringValue == "Skydive Ink")
        review.show(nil)
        precondition(panel.isVisible && canvas.isHidden && label.isHidden && label.stringValue.isEmpty)
        var drawing = first.drawing
        drawing.label = .init(at: CGPoint(x: 0.5, y: 0.4), text: "Next response")
        review.show(.init(response: "next", drawing: drawing, completed: false, expiresAt: first.expiresAt + 1))
        precondition(panel.windowNumber == number && !canvas.isHidden && label.stringValue == "Next response")
        print("Native line Ink reused one authorized review canvas after clearing the previous response.")
    }

    @MainActor
    private static func requireHit(_ window: NSWindow, at point: CGPoint, below upper: NSWindow,
                                   phase: String) async throws {
        let deadline = ContinuousClock.now + .seconds(1)
        while ContinuousClock.now < deadline {
            if NSWindow.windowNumber(at: point, belowWindowWithWindowNumber: upper.windowNumber) == window.windowNumber {
                return
            }
            try await Task.sleep(for: .milliseconds(20))
        }
        preconditionFailure("\(phase) did not resolve to the expected fixture window")
    }
}
