import AppKit
import ApplicationServices
import AVFoundation
import Carbon
import CoreGraphics

struct DesktopWindow: Equatable {
    let id: UInt32
    let pid: Int32
    let frame: CGRect
    let quartzFrame: CGRect

    static func visible() -> [Self] {
        let primaryTop = NSScreen.screens.first?.frame.maxY ?? 0
        let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
        let entries = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []
        let ownPID = ProcessInfo.processInfo.processIdentifier
        return entries.compactMap { entry in
            guard (entry[kCGWindowLayer as String] as? Int) == 0,
                  (entry[kCGWindowAlpha as String] as? Double ?? 0) > 0,
                  let id = entry[kCGWindowNumber as String] as? UInt32,
                  let pid = entry[kCGWindowOwnerPID as String] as? Int32, pid != ownPID,
                  let bounds = entry[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: bounds), rect.width > 20, rect.height > 20
            else { return nil }
            let frame = CGRect(x: rect.minX, y: primaryTop - rect.maxY, width: rect.width, height: rect.height)
            return Self(id: id, pid: pid, frame: frame, quartzFrame: rect)
        }
    }
}

struct PictureTarget {
    let window: DesktopWindow
    let display: UInt32
    let processStartedAt: Date
    let geometry: PictureGeometry
    let scale: CGFloat
}

private enum PictureDecision {
    case send(PictureRoute, String, allowInk: Bool)
    case forget
}

private enum ScreenRecordingDecision {
    case allowed
    case settings
    case close
    case invalidated
}

private enum LivePauseReason {
    case manual
    case leftSharedDisplays
}

#if canImport(LiveKitWebRTC)
private enum LiveDecision {
    case share(PictureRoute, LiveShareScope, playVoice: Bool, shareMic: Bool, note: String)
    case forgetNote
    case invalidNote
}
#endif

private extension NSScreen {
    var displayID: UInt32? {
        (deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value
    }
}

private final class PreviewPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

#if canImport(LiveKitWebRTC)
private final class CancelResponseButton: NSButton {
    typealias Request = (session: LiveSession, id: String)
    var response: Request?
    private var pressedResponse: Request?
    private var trackingPress = false
    var requestedResponse: Request? { trackingPress ? pressedResponse : response }

    override func mouseDown(with event: NSEvent) {
        pressedResponse = response
        trackingPress = true
        defer { trackingPress = false; pressedResponse = nil }
        super.mouseDown(with: event)
    }
}
#endif

private final class DragHandle: NSButton {
    var beginDrag: ((CGPoint) -> Void)?
    var moveDrag: ((CGPoint) -> Void)?
    var endDrag: ((CGPoint) -> Void)?
    var cancelDrag: (() -> Void)?

    private func screenPoint(_ event: NSEvent) -> CGPoint {
        if let point = event.cgEvent?.unflippedLocation { return point }
        return event.window?.convertPoint(toScreen: event.locationInWindow) ?? event.locationInWindow
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) { beginDrag?(screenPoint(event)) }
    override func mouseDragged(with event: NSEvent) { moveDrag?(screenPoint(event)) }
    override func mouseUp(with event: NSEvent) { endDrag?(screenPoint(event)) }
    override func cancelOperation(_ sender: Any?) { cancelDrag?() }
}

@MainActor
private final class Preview: NSObject, NSApplicationDelegate, NSWindowDelegate, NSTextFieldDelegate {
    private let panel = PreviewPanel(
        contentRect: NSRect(x: 0, y: 0, width: 465, height: 77),
        styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false
    )
    private let status = NSTextField(labelWithString: "Skydive Preview")
    private let positionPicker = NSPopUpButton()
    private let labelInput = NSTextField(string: "")
    private let drawButton = NSPopUpButton(frame: .zero, pullsDown: true)
    private let pictureButton = NSButton()
    private let screensButton = NSButton()
    private let clearButton = NSButton()
    private let microphoneStatus = NSButton()
    private var timer: Timer?
    private var approvedDisplays: [UInt32: String] = [:]
    private var position: DockPosition = .center
    private var tracker = TargetStability()
    private var currentWindow: DesktopWindow?
    private var placement: PanelPlacement?
    private var drag: HorizontalDrag?
    private var editing: Bool { labelInput.currentEditor() != nil }
    private var committedLabel = ""
    private var onboarding: UInt64?
    private var consentGeneration: UInt64 = 0
    private var requestedScreenRecording = false
    private var running = false
    private var terminating = false
    private var sessionInactive = false
    private var screensAsleep = false
    private var suspended: Bool { sessionInactive || screensAsleep || protectedInput }
    #if SKYDIVE_DESKTOP_TEST
    private var protectedInputOverride: Bool?
    #endif
    private var protectedInput: Bool {
        #if SKYDIVE_DESKTOP_TEST
        if let protectedInputOverride { return protectedInputOverride }
        #endif
        return IsSecureEventInputEnabled()
    }
    private var ink: InkBoard?
    private var screenCheck: TimeInterval = 0
    private var pictureRequest: UUID?
    private var pictureBusy = false
    private var pictureReviewOpen = false
    private var controlsReview: (target: PictureTarget, scan: Task<[WindowControls.Control]?, Never>)?
    private var pictureNotice: (String, until: TimeInterval)?
    private var picturePlanner: PicturePlanner?
    private var pictureAnswer: (panel: NSPanel, target: PictureTarget)?
    private let taskStore = SkydiveTaskStore.desktop()
    private var displayCapture: DisplayCapture?
    private var screenPreviewStopFailed = false
    private var canStartCapture: Bool {
        guard running, !suspended, !terminating, !pictureBusy, !pictureReviewOpen, !screenPreviewStopFailed else {
            return false
        }
        #if canImport(LiveKitWebRTC)
        return liveSession == nil && liveTeardown == nil && liveTeardownFailure == nil
        #else
        return true
        #endif
    }
    private var livePause: LivePauseReason?
    #if canImport(LiveKitWebRTC)
    private let liveButton = NSButton()
    private let cancelResponseButton = CancelResponseButton()
    private let muteVoiceButton = NSButton()
    private var liveSession: LiveSession?
    private var liveTeardown: UUID?
    private var liveTeardownFailure: String?
    private var liveBeginning: Task<SkydiveTask, Error>?
    private var liveEnding: Task<Void, Never>?
    private var liveInkWindow: NSPanel?
    private var liveLineInkReview: LineInkReview?
    private var shownSuggestion: LiveInkSuggestion?
    private var liveScope: LiveShareScope?
    private var liveDisplayCursor = LiveDisplayCursor()
    private var liveTask: SkydiveTask?
    private var pictureAfterLive: PictureTarget?
    #endif

    func applicationDidFinishLaunching(_ notification: Notification) {
        makePanel()
        let center = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.sessionDidResignActiveNotification, NSWorkspace.sessionDidBecomeActiveNotification,
                     NSWorkspace.screensDidSleepNotification, NSWorkspace.screensDidWakeNotification] {
            center.addObserver(self, selector: #selector(availabilityChanged(_:)), name: name, object: nil)
        }
        NotificationCenter.default.addObserver(
            self, selector: #selector(displaysChanged), name: NSApplication.didChangeScreenParametersNotification, object: nil
        )
        DispatchQueue.global(qos: .utility).async { [weak self] in
            while let command = readLine() {
                if command == "show" {
                    DispatchQueue.main.async { [weak self] in self?.show() }
                } else if let position = DockPosition(controlCommand: command) {
                    DispatchQueue.main.async { [weak self] in self?.applyPosition(position) }
                }
            }
            DispatchQueue.main.async { [weak self] in self?.close() }
        }
        show()
    }

    func applicationWillTerminate(_ notification: Notification) {
        #if canImport(LiveKitWebRTC)
        stopLive()
        #endif
        displayCapture?.cancel()
        timer?.invalidate()
        ink?.clear()
        panel.orderOut(nil)
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard !terminating else { return .terminateLater }
        terminating = true
        let screensEnding = displayCapture?.stopAndWait()
        pause()
        FileHandle.standardError.write(Data("\nskydive-revoked\n".utf8))
        #if canImport(LiveKitWebRTC)
        let liveExit = liveEnding
        #else
        let liveExit: Task<Void, Never>? = nil
        #endif
        guard screensEnding != nil || liveExit != nil else { return .terminateNow }
        var replied = false
        let finish = { @MainActor in
            guard !replied else { return }
            replied = true
            sender.reply(toApplicationShouldTerminate: true)
        }
        Task { @MainActor in
            _ = await screensEnding?.value
            await liveExit?.value
            finish()
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { finish() }
        return .terminateLater
    }

    private func makePanel() {
        panel.delegate = self
        panel.level = .statusBar
        panel.hasShadow = true
        panel.sharingType = .none
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.hidesOnDeactivate = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.isReleasedWhenClosed = false
        panel.isMovableByWindowBackground = false
        panel.setAccessibilityLabel("Skydive preview")

        let background = NSVisualEffectView()
        background.material = .popover
        background.state = .active
        background.blendingMode = .behindWindow
        background.wantsLayer = true
        background.layer?.cornerRadius = 12
        background.layer?.masksToBounds = true
        panel.contentView = background
        panel.isOpaque = false
        panel.backgroundColor = .clear

        let handle = DragHandle()
        handle.image = NSImage(systemSymbolName: "line.3.horizontal", accessibilityDescription: "Drag horizontally")
        handle.bezelStyle = .texturedRounded
        handle.beginDrag = { [weak self] point in self?.beginDrag(at: point) }
        handle.moveDrag = { [weak self] point in self?.moveDrag(at: point.x) }
        handle.endDrag = { [weak self] point in self?.endDrag(at: point.x) }
        handle.cancelDrag = { [weak self] in self?.cancelDrag() }

        status.font = .systemFont(ofSize: 11, weight: .medium)
        status.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        positionPicker.addItems(withTitles: ["Left", "Center", "Right"])
        positionPicker.selectItem(at: position.rawValue)
        positionPicker.target = self
        positionPicker.action = #selector(changePosition)
        positionPicker.setAccessibilityLabel("Skydive position")
        configure(microphoneStatus, title: "Mic off", action: #selector(micInfo))
        let closeButton = NSButton(title: "Close", target: self, action: #selector(close))
        closeButton.bezelStyle = .texturedRounded
        let header = NSStackView(views: [handle, status, positionPicker, microphoneStatus, closeButton])
        header.spacing = 6
        #if canImport(LiveKitWebRTC)
        if RealtimeSignal.playbackAvailable {
            configure(muteVoiceButton, title: "Mute voice", action: #selector(muteLiveVoice))
            muteVoiceButton.isHidden = true
            header.insertArrangedSubview(muteVoiceButton, at: 4)
        }
        #endif

        labelInput.placeholderString = "Preview annotation text"
        labelInput.setAccessibilityLabel("Preview annotation text")
        labelInput.delegate = self
        labelInput.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        drawButton.setAccessibilityLabel("Sample annotations")
        drawButton.addItem(withTitle: "Draw sample")
        for (title, action) in [("Draw on overlay", #selector(drawSample)),
                                ("Pin sample canvas", #selector(pinSample))] {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
            item.target = self
            drawButton.menu?.addItem(item)
        }
        configure(pictureButton, title: PicturePlanner.available ? "Picture" : "Inspect picture",
                  action: #selector(inspectPicture))
        configure(screensButton, title: "Inspect screens", action: #selector(inspectScreens))
        configure(clearButton, title: "Clear", action: #selector(clearAnnotations))
        let actions = NSStackView(views: [labelInput, pictureButton, screensButton, drawButton, clearButton])
        #if canImport(LiveKitWebRTC)
        if RealtimeSignal.available {
            configure(liveButton, title: "Live", action: #selector(startLive))
            actions.insertArrangedSubview(liveButton, at: 1)
            configure(cancelResponseButton, title: "Cancel response", action: #selector(cancelLiveResponse))
            cancelResponseButton.isHidden = true
            actions.addArrangedSubview(cancelResponseButton)
        }
        #endif
        actions.spacing = 6
        let body = NSStackView(views: [header, actions])
        body.orientation = .vertical
        body.alignment = .width
        body.spacing = 6
        body.translatesAutoresizingMaskIntoConstraints = false
        background.addSubview(body)
        NSLayoutConstraint.activate([
            body.leadingAnchor.constraint(equalTo: background.leadingAnchor, constant: 10),
            body.trailingAnchor.constraint(equalTo: background.trailingAnchor, constant: -10),
            body.centerYAnchor.constraint(equalTo: background.centerYAnchor),
        ])
    }

    private func configure(_ button: NSButton, title: String, action: Selector) {
        button.title = title
        button.target = self
        button.action = action
        button.bezelStyle = .texturedRounded
    }

    private func show() {
        guard !terminating else { return }
        guard !suspended else { pause(); return }
        if running, !approvedDisplays.isEmpty {
            tick()
            return
        }
        if onboarding != nil {
            if let window = NSApp.modalWindow {
                NSApp.activate(ignoringOtherApps: true)
                window.makeKeyAndOrderFront(nil)
            }
            return
        }
        pause()
        consentGeneration += 1
        onboarding = consentGeneration
        startTimer()
        authorizeScreen(consentGeneration)
    }

    private func consentIsCurrent(_ generation: UInt64) -> Bool {
        guard onboarding == generation else { return false }
        guard !suspended else { pause(); return false }
        return true
    }

    private func authorizeScreen(_ generation: UInt64) {
        let decision = screenRecordingDecision(generation) { retry in
            if retry {
                return alert("Screen Recording Required",
                             "Allow Qwen Skydive Preview in System Settings and check again. macOS may require a restart of the preview.",
                             "Retry", "Close", "Open System Settings")
            }
            return alert(
                "Screen Recording",
                "Skydive uses this permission to inspect approved windows. Before sending any screen content, it asks you to confirm the model destination and scope.",
                "Request Permission", "Close", "Open System Settings"
            )
        }
        switch decision {
        case .allowed: authorizeMicrophone(generation)
        case .settings: openPrivacySettings("ScreenCapture")
        case .close: close()
        case .invalidated: break
        }
    }

    private func screenRecordingDecision(
        _ generation: UInt64,
        hasAccess: () -> Bool = CGPreflightScreenCaptureAccess,
        requestAccess: () -> Bool = CGRequestScreenCaptureAccess,
        prompt: (_ retry: Bool) -> NSApplication.ModalResponse
    ) -> ScreenRecordingDecision {
        while consentIsCurrent(generation) {
            if hasAccess() { return .allowed }
            let response = prompt(requestedScreenRecording)
            guard consentIsCurrent(generation) else { return .invalidated }
            switch response {
            case .alertFirstButtonReturn:
                if !requestedScreenRecording {
                    requestedScreenRecording = true
                    _ = requestAccess()
                }
            case .alertThirdButtonReturn:
                onboarding = nil
                return .settings
            default:
                return .close
            }
        }
        return .invalidated
    }

    private func authorizeMicrophone(_ generation: UInt64) {
        guard consentIsCurrent(generation) else { return }
        #if canImport(LiveKitWebRTC)
        guard RealtimeSignal.voiceAvailable else {
            chooseDisplays(generation)
            return
        }
        guard AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined else {
            chooseDisplays(generation)
            return
        }
        let choice = alert(
            "Optional Microphone Permission",
            PicturePlanner.available
                ? "The microphone starts off. You can still type a question in Picture mode."
                : "The microphone starts off. You can turn it on during separately approved live model sharing.",
            "Request Permission", "Skip"
        )
        guard consentIsCurrent(generation) else { return }
        guard choice == .alertFirstButtonReturn else { chooseDisplays(generation); return }
        AVCaptureDevice.requestAccess(for: .audio) { [weak self] _ in
            DispatchQueue.main.async { [weak self] in self?.chooseDisplays(generation) }
        }
        #else
        chooseDisplays(generation)
        #endif
    }

    private func chooseDisplays(_ generation: UInt64) {
        guard consentIsCurrent(generation) else { return }
        guard CGPreflightScreenCaptureAccess() else { pause(); return }
        let choices = NSScreen.screens.compactMap { screen -> (id: UInt32, identity: String, button: NSButton)? in
            guard let id = screen.displayID, let identity = displayIdentity(id) else { return nil }
            let size = screen.frame.size
            let title = "\(screen.localizedName) · \(Int(size.width)) × \(Int(size.height)) · \(id)"
            let check = NSButton(checkboxWithTitle: title, target: nil, action: nil)
            return (id, identity, check)
        }
        let access = NSAlert()
        access.messageText = "Choose Screens for Local Preview"
        access.informativeText = "Selected displays allow local observations. Before sending media, Skydive shows the scope and model destination and asks you to confirm."
        let rows = NSStackView(views: choices.map(\.button))
        rows.orientation = .vertical
        rows.alignment = .leading
        rows.frame.size = rows.fittingSize
        access.accessoryView = rows
        access.addButton(withTitle: "Start Preview")
        access.addButton(withTitle: "Cancel")
        NSApp.activate(ignoringOtherApps: true)
        let response = runModal(access)
        guard consentIsCurrent(generation) else { return }
        guard response == .alertFirstButtonReturn else { close(); return }
        let selected = choices.filter { $0.button.state == .on && displayIdentity($0.id) == $0.identity }
        guard !selected.isEmpty, CGPreflightScreenCaptureAccess() else {
            _ = alert("Preview Paused", "Select at least one available display to continue.", "OK")
            if consentIsCurrent(generation) { onboarding = nil }
            return
        }
        approvedDisplays = Dictionary(selected.map { ($0.id, $0.identity) }, uniquingKeysWith: { first, _ in first })
        onboarding = nil
        running = true
        ink = InkBoard()
        tick()
    }

    private func startTimer() {
        let timer = Timer(timeInterval: 0.075, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.tick() }
        }
        RunLoop.main.add(timer, forMode: .common)
        RunLoop.main.add(timer, forMode: .modalPanel)
        self.timer = timer
    }

    private func alert(_ title: String, _ body: String, _ primary: String, _ secondary: String? = nil,
                       _ extra: String? = nil) -> NSApplication.ModalResponse {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = body
        alert.addButton(withTitle: primary)
        if let secondary { alert.addButton(withTitle: secondary) }
        if let extra { alert.addButton(withTitle: extra) }
        NSApp.activate(ignoringOtherApps: true)
        return runModal(alert)
    }

    private func runModal(_ alert: NSAlert) -> NSApplication.ModalResponse {
        ink?.hideAll()
        #if canImport(LiveKitWebRTC)
        closeLiveInkReview()
        #endif
        return alert.runModal()
    }

    private func openPrivacySettings(_ pane: String) {
        guard let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_\(pane)")
        else { return }
        NSWorkspace.shared.open(url)
    }

    private func tick() {
        guard running || onboarding != nil else {
            timer?.invalidate()
            timer = nil
            return
        }
        guard !suspended else { pause(); return }
        guard running else { return }
        let now = ProcessInfo.processInfo.systemUptime
        if drag?.lostRelease(buttonDown: NSEvent.pressedMouseButtons & 1 != 0, at: now) == true {
            cancelDrag()
            return
        }
        if now >= screenCheck {
            screenCheck = now + 0.3
            guard CGPreflightScreenCaptureAccess() else { pause(); return }
        }
        let pointer = NSEvent.mouseLocation
        let windows = DesktopWindow.visible()
        if let answer = pictureAnswer,
           !answer.panel.isVisible || !windowTargetIsCurrent(answer.target, windows: windows, requiresPointerTarget: false) {
            closePictureAnswer()
        }
        let overPanel = panel.isVisible && panel.frame.contains(pointer)
        let screens = NSScreen.screens
        if !overPanel, let screen = screens.first(where: { $0.frame.contains(pointer) }) ?? screens.first,
           let id = screen.displayID {
            let window = windows.first(where: { $0.frame.contains(pointer) })
            let latest = TargetIdentity(display: id, window: window?.id, pid: window?.pid)
            if tracker.accept(latest, at: now, canMove: drag == nil && !editing && !pictureReviewOpen) {
                currentWindow = window
                place(on: screen, target: window)
            }
        } else {
            _ = tracker.accept(nil, at: now, canMove: false)
            if overPanel, drag == nil, !editing, !pictureReviewOpen, let current = tracker.current,
               let screen = screens.first(where: { $0.displayID == current.display }) {
                currentWindow = windows.first(where: { $0.id == current.window && $0.pid == current.pid })
                place(on: screen, target: currentWindow)
            }
        }
        if let controlsReview,
           !WindowControls.authorized || !windowTargetIsCurrent(controlsReview.target, windows: windows) {
            invalidatePicture()
        }
        let selected = tracker.current.map { isApproved($0.display) } ?? false
        #if canImport(LiveKitWebRTC)
        if let target = pictureAfterLive, !windowTargetIsCurrent(target, windows: windows) {
            pictureAfterLive = nil
            showPictureNotice("Window changed · Choose Picture to retry")
        }
        if let scope = liveScope {
            let pointerScreen = screens.first(where: { $0.frame.contains(pointer) })?.displayID
            switch scope {
            case .window(let target):
                if let current = liveWindowTarget(target, windows: windows, pointerScreen: pointerScreen) {
                    liveSession?.updateWindowTarget(current)
                } else {
                    stopLiveForScopeLoss()
                }
            case .displays:
                if !liveScopeIsCurrent(scope, windows: windows, pointerScreen: pointerScreen) {
                    stopLiveForScopeLoss()
                } else if let focus = tracker.current?.display {
                    liveSession?.focusDisplay(focus)
                }
            }
        }
        if let live = liveSession {
            if live.sharing { livePause = nil }
            live.checkMicrophoneAuthorization()
            guard liveSession === live else { return }
            if let scope = liveScope {
                live.pollInkFeedback {
                    self.liveScopeIsCurrent(scope, windows: windows, pointerScreen: self.mouseDisplay())
                }
                guard liveSession === live else { return }
            }
            liveButton.title = "Stop live"
            liveButton.action = #selector(stopLiveControl)
            microphoneStatus.title = live.microphoneButton
            microphoneStatus.isEnabled = live.canToggleMicrophone
            status.stringValue = live.status
            let suggestion = live.inkSuggestion
            if let review = liveLineInkReview {
                if review.panel.isVisible, live.canReviewLineInk {
                    review.show(live.lineInkPreview)
                } else {
                    closeLiveInkReview()
                }
            } else if liveInkWindow != nil, suggestion != shownSuggestion {
                closeLiveInkReview()
            }
            pictureButton.title = live.offersInk ? "Review Ink" : "Inspect picture"
            pictureButton.isEnabled = (suggestion != nil || live.canReviewLineInk) && !live.cancellingResponse && ink != nil
            screensButton.title = "Pause Live"
            screensButton.action = #selector(pauseLive)
            screensButton.isEnabled = live.sharing && !pictureReviewOpen
            clearButton.title = "Type…"
            clearButton.action = #selector(pauseForPicture)
            clearButton.toolTip = "Pause Live and review a picture before typing a question"
            clearButton.isHidden = !PicturePlanner.available
            if #unavailable(macOS 14.2) { clearButton.isHidden = true }
            clearButton.isEnabled = live.sharing && selected && currentWindow != nil && !pictureReviewOpen
            labelInput.isHidden = true
            drawButton.isHidden = true
            cancelResponseButton.response = live.interruptibleResponse.map { (live, $0) }
            cancelResponseButton.isHidden = !live.sharing
            cancelResponseButton.isEnabled = cancelResponseButton.response != nil
            muteVoiceButton.isHidden = !live.playingVoice
            if RealtimeSignal.available { liveButton.isEnabled = true }
            renderInk(in: windows)
            return
        }
        labelInput.isHidden = false
        drawButton.isHidden = false
        cancelResponseButton.response = nil
        cancelResponseButton.isHidden = true
        muteVoiceButton.isHidden = true
        liveButton.title = livePause == nil ? "Live" : "Resume Live"
        liveButton.action = #selector(startLive)
        pictureButton.title = PicturePlanner.available ? "Picture" : "Inspect picture"
        screensButton.title = "Inspect screens"
        screensButton.action = #selector(inspectScreens)
        clearButton.title = "Clear"
        clearButton.action = #selector(clearAnnotations)
        clearButton.toolTip = nil
        clearButton.isHidden = false
        clearButton.isEnabled = liveTeardown == nil
        microphoneStatus.title = "Mic off"
        microphoneStatus.isEnabled = liveTeardown == nil
        liveButton.isEnabled = canStartCapture && selected && (currentWindow != nil || RealtimeSignal.displaysAvailable)
        if liveTeardown != nil || liveTeardownFailure != nil {
            status.stringValue = liveTeardownFailure ?? (livePause == nil ? "Stopping Live…" : "Pausing Live…")
            pictureButton.isEnabled = false
            screensButton.isEnabled = false
            drawButton.isEnabled = false
            return
        }
        #endif
        if screenPreviewStopFailed {
            status.stringValue = "Close Skydive · Screen capture could not be stopped"
        } else if !selected, livePause != .leftSharedDisplays {
            status.stringValue = livePause == nil ? "This screen is not shared" : "Live paused · This screen is not shared"
        } else if let notice = pictureNotice, notice.until > now {
            status.stringValue = notice.0
        } else if pictureBusy {
            status.stringValue = displayCapture == nil ? "Inspecting one picture" : "Inspecting authorized screens"
        } else if livePause == .leftSharedDisplays {
            status.stringValue = "Live paused · Pointer left the shared screens"
        } else {
            status.stringValue = livePause == .manual ? "Live paused · Mic off" : "Local preview · Mic off"
        }
        drawButton.isEnabled = selected && currentWindow != nil && ink != nil
        if #available(macOS 14.2, *) {
            pictureButton.isEnabled = canStartCapture && selected && currentWindow != nil
            screensButton.isEnabled = canStartCapture && selected
        } else {
            pictureButton.isEnabled = false
            screensButton.isEnabled = false
            pictureButton.toolTip = "Picture inspection requires macOS 14.2 or later."
            screensButton.toolTip = pictureButton.toolTip
        }
        renderInk(in: windows)
    }

    private func place(on screen: NSScreen, target: DesktopWindow?) {
        let workArea = screen.visibleFrame
        var frame = panel.frame
        frame.size.width = min(465, max(1, workArea.width - 16))
        let placement = PanelPlacement(workArea: workArea, window: target?.frame, panel: frame.size)
        self.placement = placement
        frame.origin = CGPoint(x: placement.x(at: position), y: placement.y)
        moveBar(to: frame)
        if !panel.isVisible {
            ink?.hide(overlapping: frame)
            panel.orderFrontRegardless()
        }
    }

    private func moveBar(to frame: CGRect) {
        guard panel.frame != frame else { return }
        ink?.hide(overlapping: frame)
        panel.setFrame(frame, display: true)
    }

    private func moveBar(to origin: CGPoint) {
        moveBar(to: CGRect(origin: origin, size: panel.frame.size))
    }

    private func beginDrag(at point: CGPoint) {
        guard !suspended else { pause(); return }
        if drag != nil {
            cancelDrag()
            guard panel.frame.contains(point) else { return }
        }
        guard running, let placement else { return }
        drag = HorizontalDrag(pointerX: point.x, origin: panel.frame.origin, placement: placement)
    }

    private func moveDrag(at x: CGFloat) {
        guard !suspended else { pause(); return }
        guard let drag else { return }
        moveBar(to: drag.preview(at: x))
        tick()
    }

    private func endDrag(at x: CGFloat) {
        guard !suspended else { pause(); return }
        guard let drag else { return }
        let placement = drag.placement
        position = placement.nearest(drag.preview(at: x).x, preserving: position)
        self.drag = nil
        positionPicker.selectItem(at: position.rawValue)
        moveBar(to: CGPoint(x: placement.x(at: position), y: placement.y))
        tick()
    }

    private func cancelDrag() {
        guard let drag else { return }
        self.drag = nil
        moveBar(to: drag.origin)
        tick()
    }

    @objc private func changePosition() {
        guard let newPosition = DockPosition(rawValue: positionPicker.indexOfSelectedItem) else { return }
        applyPosition(newPosition)
    }

    private func applyPosition(_ newPosition: DockPosition) {
        guard running, !suspended, !terminating, panel.isVisible, onboarding == nil,
              drag == nil, !editing, !pictureBusy, !pictureReviewOpen, NSApp.modalWindow == nil,
              let placement else {
            positionPicker.selectItem(at: position.rawValue)
            return
        }
        position = newPosition
        positionPicker.selectItem(at: position.rawValue)
        moveBar(to: CGPoint(x: placement.x(at: position), y: placement.y))
    }

    func controlTextDidEndEditing(_ notification: Notification) {
        committedLabel = labelInput.stringValue
        guard panel.isKeyWindow else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self, self.panel.isKeyWindow, !self.editing else { return }
            self.panel.resignKey()
        }
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        guard !textView.hasMarkedText() else { return false }
        switch selector {
        case #selector(NSResponder.insertNewline(_:)), #selector(NSResponder.insertTab(_:)),
             #selector(NSResponder.insertBacktab(_:)):
            if panel.makeFirstResponder(nil) {
                if panel.isKeyWindow { panel.resignKey() }
                if selector == #selector(NSResponder.insertNewline(_:)) { drawSample() }
            }
        case #selector(NSResponder.cancelOperation(_:)):
            discardLabelEdit()
        default:
            return false
        }
        return true
    }

    func windowDidResignKey(_ notification: Notification) {
        if editing { panel.makeFirstResponder(nil) }
    }

    private func discardLabelEdit() {
        guard labelInput.abortEditing() else { return }
        labelInput.stringValue = committedLabel
        if panel.isKeyWindow { panel.resignKey() }
    }

    private func displayIdentity(_ id: UInt32) -> String? {
        guard let uuid = CGDisplayCreateUUIDFromDisplayID(id)?.takeRetainedValue() else { return nil }
        return CFUUIDCreateString(nil, uuid) as String
    }

    private func isApproved(_ id: UInt32) -> Bool {
        guard let approved = approvedDisplays[id] else { return false }
        return displayIdentity(id) == approved
    }

    private func canvas(for display: UInt32) -> DisplayCanvas? {
        guard running, !suspended, CGPreflightScreenCaptureAccess() else { return nil }
        let screens = NSScreen.screens.compactMap { screen -> DisplayCanvas.Display? in
            guard let id = screen.displayID, isApproved(id) else { return nil }
            return DisplayCanvas.Display(id: id, frame: screen.frame, scale: screen.backingScaleFactor,
                                         rotation: CGDisplayRotation(id))
        }
        guard screens.count == approvedDisplays.count else { return nil }
        return DisplayCanvas(displays: screens, primary: display)
    }

    @objc private func inspectScreens() {
        guard #available(macOS 14.2, *), canStartCapture, let main = tracker.current?.display,
              let canvas = canvas(for: main)
        else { return }
        closePictureAnswer()
        let request = UUID()
        let capture = DisplayCapture(canvas: canvas)
        displayCapture = capture
        pictureRequest = request
        pictureBusy = true
        pictureNotice = nil
        tick()

        Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                self.displayCapture = nil
                self.pictureBusy = false
                self.pictureRequest = nil
                self.tick()
            }
            @MainActor func authorized() -> Bool {
                self.pictureRequest == request && self.canvas(for: main) == canvas
            }
            let captureResult: Result<DisplayCapture.Sample?, Error>
            do {
                captureResult = .success(try await capture.take(authorized: authorized))
            } catch {
                captureResult = .failure(error)
            }
            guard let sample = await self.finishScreenPreview(captureResult, stopped: capture.stopAndWait(),
                                                              authorized: authorized) else { return }
            let image = await Task.detached(priority: .userInitiated) {
                guard let renderer = DisplayCanvasRenderer(),
                      let output = renderer.render(canvas, frames: sample.frames)
                else { return nil as CGImage? }
                return renderer.image(output.pixels)
            }.value
            guard authorized() else { return }
            guard let image else { self.showPictureNotice("Screen composition unavailable"); return }
            self.reviewScreens(image, screens: canvas.tiles.count, skewMS: Int((sample.skew.seconds * 1000).rounded()))
        }
    }

    private func finishScreenPreview(_ result: Result<DisplayCapture.Sample?, Error>, stopped: Task<Bool, Never>,
                                     authorized: () -> Bool) async -> DisplayCapture.Sample? {
        guard await stopped.value else {
            screenPreviewStopFailed = true
            return nil
        }
        guard authorized() else { return nil }
        if case .success(let sample?) = result { return sample }
        if case .failure(let error as CaptureUnavailable) = result {
            showPictureNotice(error.localizedDescription)
        } else {
            showPictureNotice("Could not align the authorized screens")
        }
        return nil
    }

    private func reviewScreens(_ image: CGImage, screens: Int, skewMS: Int) {
        let alert = NSAlert()
        alert.messageText = "Local screen preview"
        let scale = min(720.0 / CGFloat(image.width), 405.0 / CGFloat(image.height))
        let size = CGSize(width: CGFloat(image.width) * scale, height: CGFloat(image.height) * scale)
        let view = NSImageView(frame: CGRect(origin: .zero, size: size))
        view.image = NSImage(cgImage: image, size: size)
        view.imageScaling = .scaleProportionallyUpOrDown
        alert.informativeText = "\(screens) approved screen(s), maximum timing difference \(skewMS) ms. This image stays on your device."
        alert.accessoryView = view
        alert.addButton(withTitle: "Close")
        pictureReviewOpen = true
        NSApp.activate(ignoringOtherApps: true)
        _ = runModal(alert)
        pictureReviewOpen = false
    }

    @objc private func inspectPicture() {
        #if canImport(LiveKitWebRTC)
        if let liveSession { reviewLiveInk(liveSession); return }
        #endif
        guard let target = currentTarget() else { return }
        beginPictureReview(target)
    }

    private func beginPictureReview(_ target: PictureTarget) {
        guard canStartCapture else { return }
        closePictureAnswer()
        let request = UUID()
        pictureRequest = request
        pictureBusy = true
        pictureNotice = nil
        let timeout = Task { @MainActor [weak self] in
            do { try await Task.sleep(for: .seconds(8)) }
            catch { return }
            guard let self, self.pictureRequest == request else { return }
            self.invalidatePicture()
            self.pictureNotice = ("Picture capture timed out. Reopen Skydive.", until: .infinity)
            self.tick()
        }
        panel.makeFirstResponder(nil)
        panel.resignKey()
        NSApp.activate(ignoringOtherApps: true)
        tick()
        Task { @MainActor [weak self] in
            guard let self else { return }
            let capture: Result<CapturedPicture?, Error>
            do { capture = .success(try await self.capturePicture(target, request: request)) }
            catch { capture = .failure(error) }
            timeout.cancel()
            self.pictureBusy = false
            guard self.pictureRequest == request else {
                if self.pictureNotice?.until == .infinity { self.pictureNotice = nil }
                self.tick()
                return
            }
            defer { self.pictureRequest = nil; self.tick() }
            if case .failure(let error as CaptureUnavailable) = capture,
               self.pictureTargetIsCurrent(target, request: request) {
                self.showPictureNotice(error.localizedDescription)
                return
            }
            guard let picture = try? capture.get(), self.pictureTargetIsCurrent(target, request: request) else {
                self.showPictureNotice("Picture unavailable for this window")
                return
            }
            await self.reviewPicture(picture, target: target, request: request)
        }
    }

    @MainActor private func capturePicture(_ target: PictureTarget, request: UUID) async throws -> CapturedPicture? {
        try await PictureCapture.take(displayID: target.display, windowID: target.window.id,
                                      ownerPID: target.window.pid, quartzWindowFrame: target.window.quartzFrame,
                                      geometry: target.geometry) {
            self.pictureTargetIsCurrent(target, request: request)
        }
    }

    private func pictureTargetIsCurrent(_ target: PictureTarget, request: UUID,
                                        requiresPointerTarget: Bool = true) -> Bool {
        pictureRequest == request && windowTargetIsCurrent(target, windows: DesktopWindow.visible(),
                                                            requiresPointerTarget: requiresPointerTarget)
    }

    private func currentTarget() -> PictureTarget? {
        guard running, !suspended, let window = currentWindow, let display = tracker.current?.display,
              let screen = NSScreen.screens.first(where: { $0.displayID == display }),
              let started = NSRunningApplication(processIdentifier: window.pid)?.launchDate,
              let geometry = PictureGeometry(display: screen.frame, workArea: screen.visibleFrame, window: window.frame)
        else { return nil }
        return PictureTarget(window: window, display: display, processStartedAt: started,
                             geometry: geometry, scale: screen.backingScaleFactor)
    }

    private func windowTargetIsCurrent(_ target: PictureTarget, windows: @autoclosure () -> [DesktopWindow],
                                       requiresPointerTarget: Bool = true) -> Bool {
        guard running, !suspended, CGPreflightScreenCaptureAccess(),
              isApproved(target.display),
              !requiresPointerTarget || tracker.current == TargetIdentity(display: target.display,
                                                                         window: target.window.id, pid: target.window.pid),
              let screen = NSScreen.screens.first(where: { $0.displayID == target.display }),
              target.geometry == PictureGeometry(display: screen.frame, workArea: screen.visibleFrame, window: target.window.frame),
              screen.backingScaleFactor == target.scale, CGDisplayRotation(target.display) == 0,
              NSRunningApplication(processIdentifier: target.window.pid)?.launchDate == target.processStartedAt
        else { return false }
        let visible = windows()
        guard let index = visible.firstIndex(of: target.window) else { return false }
        return !visible[..<index].contains { $0.frame.intersects(target.geometry.region) }
    }

    @MainActor private func reviewPicture(_ picture: CapturedPicture, target: PictureTarget, request: UUID) async {
        let review = NSAlert()
        review.messageText = "Picture preview"
        review.informativeText = PicturePlanner.available
            ? "This picture is local. Choose Ask model to review the destination before sending it."
            : "Only the selected window region is shown. This picture stays on your device."
        review.accessoryView = picturePreview(picture)
        review.addButton(withTitle: "Close")
        let markerButton = ink != nil ? review.addButton(withTitle: "Show sample marker") : nil
        let askButton = PicturePlanner.available ? review.addButton(withTitle: "Ask model…") : nil
        let inspectControls = review.addButton(withTitle: "Inspect controls")
        pictureReviewOpen = true
        NSApp.activate(ignoringOtherApps: true)
        let response = runModal(review)
        pictureReviewOpen = false
        if response.rawValue == inspectControls.tag {
            await reviewControls(in: picture, target: target, request: request)
            return
        }
        if response.rawValue == askButton?.tag {
            await askModel(picture, target: target, request: request)
            return
        }
        guard response.rawValue == markerButton?.tag else { return }
        guard pictureTargetIsCurrent(target, request: request),
              let start = picture.windowPoint(CGPoint(x: 0.23, y: 0.31)),
              let end = picture.windowPoint(CGPoint(x: 0.58, y: 0.55))
        else { showPictureNotice("The window changed. Inspect a new picture."); return }
        if let marker = InkAnnotation(window: target.window.id, pid: target.window.pid,
                                      processStartedAt: target.processStartedAt, start: start, end: end,
                                      text: "Picture marker") {
            putInk(marker, on: .overlay)
        }
    }

    @MainActor private func reviewControls(in picture: CapturedPicture, target: PictureTarget, request: UUID) async {
        guard pictureTargetIsCurrent(target, request: request) else { return }
        guard AXIsProcessTrusted() else {
            _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
            showPictureNotice("Grant Accessibility, then inspect controls again")
            return
        }
        guard let original = PicturePlanner.jpeg(picture.image), WindowControls.authorized,
              pictureTargetIsCurrent(target, request: request) else { return }
        pictureBusy = true
        defer {
            controlsReview = nil
            pictureBusy = false
        }
        let pid = target.window.pid
        let window = target.window.quartzFrame
        let displayBounds = CGDisplayBounds(target.display)
        let region = picture.geometry.sourceRect.offsetBy(dx: displayBounds.minX, dy: displayBounds.minY)
        let started = ProcessInfo.processInfo.systemUptime
        let scan = Task.detached(priority: .userInitiated) {
            WindowControls.read(pid: pid, window: window, region: region)
        }
        controlsReview = (target, scan)
        let controls = await scan.value
        guard !scan.isCancelled, WindowControls.authorized,
              pictureTargetIsCurrent(target, request: request) else { return }
        guard let controls else { showPictureNotice("Could not match controls to this window"); return }
        guard let fresh = try? await capturePicture(target, request: request),
              ProcessInfo.processInfo.systemUptime - started <= 0.75,
              PicturePlanner.jpeg(fresh.image) == original, pictureTargetIsCurrent(target, request: request),
              !scan.isCancelled, WindowControls.authorized else {
            if pictureRequest == request { showPictureNotice("The picture changed. Inspect a new picture.") }
            return
        }
        let image = picturePreview(fresh)
        for control in controls {
            guard let frame = WindowControls.imageRect(control.frame, region: region, image: image.bounds) else { continue }
            let box = NSView(frame: frame)
            box.wantsLayer = true
            box.layer?.borderColor = NSColor.systemYellow.cgColor
            box.layer?.borderWidth = 2
            box.setAccessibilityElement(true)
            box.setAccessibilityRole(.image)
            box.setAccessibilityLabel(control.role)
            image.addSubview(box)
        }
        let review = NSAlert()
        review.messageText = "Window controls"
        review.informativeText = controls.isEmpty
            ? "Skydive found no supported controls in this picture."
            : "\(controls.count) controls outlined from this window’s accessibility information."
        review.accessoryView = image
        review.addButton(withTitle: "Close")
        pictureReviewOpen = true
        _ = runModal(review)
        pictureReviewOpen = false
    }

    private func picturePreview(_ picture: CapturedPicture) -> NSImageView {
        let scale = min(600.0 / CGFloat(picture.image.width), 360.0 / CGFloat(picture.image.height), 1)
        let image = NSImageView(frame: CGRect(x: 0, y: 0, width: CGFloat(picture.image.width) * scale,
                                             height: CGFloat(picture.image.height) * scale))
        image.image = NSImage(cgImage: picture.image, size: .zero)
        image.imageScaling = .scaleProportionallyUpOrDown
        return image
    }

    @MainActor private func askModel(_ picture: CapturedPicture, target: PictureTarget, request: UUID) async {
        guard pictureTargetIsCurrent(target, request: request), let jpeg = PicturePlanner.jpeg(picture.image)
        else { showPictureNotice("The window changed. Inspect a new picture."); return }
        guard let taskStore else { showPictureNotice("Local workspace task storage is unavailable"); return }
        pictureBusy = true
        defer {
            pictureBusy = false
            picturePlanner?.cancel()
            picturePlanner = nil
        }
        let planner: PicturePlanner
        let routes: [PictureRoute]
        do {
            planner = try PicturePlanner()
            picturePlanner = planner
            routes = try await withPlannerDeadline(planner, seconds: 5) { try await planner.routes() }
        } catch {
            if pictureRequest == request { showPictureNotice("Picture model configuration unavailable") }
            return
        }
        guard pictureTargetIsCurrent(target, request: request) else { return }
        guard !routes.isEmpty else { showPictureNotice("Configure a picture model in Qwen Code first"); return }
        let recent: SkydiveTask?
        do { recent = try await taskStore.recentPicture() }
        catch {
            if pictureRequest == request { showPictureNotice("Local workspace task storage is unavailable") }
            return
        }
        guard pictureTargetIsCurrent(target, request: request),
              let decision = confirmModel(routes, workspace: taskStore.label, recent: recent),
              pictureRequest == request else { return }
        guard case .send(let route, let question, let allowInk) = decision else {
            do {
                try await taskStore.forgetPictures()
                if pictureRequest == request { showPictureNotice("Saved picture tasks cleared from this workspace") }
            } catch {
                if pictureRequest == request { showPictureNotice("Could not clear saved picture tasks") }
            }
            return
        }
        guard pictureTargetIsCurrent(target, request: request) else { return }
        let retry = recent?.phase == .interrupted && recent?.question == question ? recent : nil
        let task: SkydiveTask
        do { task = try await taskStore.begin(.picture, question: question, retry: retry) }
        catch {
            if pictureRequest == request { showPictureNotice("Could not save the picture task locally") }
            return
        }
        let result = await performPictureTask(planner, jpeg: jpeg, picture: picture, route: route,
                                              question: question, allowInk: allowInk, target: target, request: request)
        do { try await taskStore.finish(task, as: result.phase) }
        catch {
            if pictureRequest == request { showPictureNotice("Could not save the picture task outcome") }
            return
        }
        if let answer = result.answer, pictureTargetIsCurrent(target, request: request, requiresPointerTarget: false),
           !showPictureAnswer(answer, target: target, isCurrent: {
               self.pictureTargetIsCurrent(target, request: request, requiresPointerTarget: false)
           }) {
            showPictureNotice("The picture answer could not be displayed")
        }
    }

    @MainActor private func performPictureTask(_ planner: PicturePlanner, jpeg: Data, picture: CapturedPicture,
                                                route: PictureRoute, question: String, allowInk: Bool, target: PictureTarget,
                                                request: UUID) async -> (phase: SkydiveTask.Phase, answer: String?) {
        guard pictureTargetIsCurrent(target, request: request) else { return (.interrupted, nil) }
        do {
            let proposal = try await withPlannerDeadline(planner, seconds: 13) {
                try await planner.inspect(jpeg, route: route, question: question, allowInk: allowInk)
            }
            guard pictureTargetIsCurrent(target, request: request, requiresPointerTarget: proposal.kind != "answer")
            else { return (.interrupted, nil) }
            if proposal.kind == "answer" {
                guard let answer = proposal.answerText
                else { showPictureNotice("The picture model returned an invalid answer"); return (.failed, nil) }
                return (.completed, answer)
            }
            if proposal.kind == "none" {
                showPictureNotice("No matching target in the picture")
                return (.completed, nil)
            }
            let anchor = InkAnchor(window: target.window.id, pid: target.window.pid, processStartedAt: target.processStartedAt)
            guard let marker = proposal.annotation(anchor: anchor, map: picture.windowPoint) else {
                showPictureNotice("The model returned an invalid marker")
                return (.failed, nil)
            }

            let recheckDeadline = DispatchWorkItem { [weak self] in
                guard let self, self.pictureRequest == request else { return }
                self.pictureRequest = nil
                self.pictureNotice = ("Window recheck timed out. Reopen Skydive.", until: .infinity)
                self.tick()
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 8, execute: recheckDeadline)
            defer { recheckDeadline.cancel() }
            guard let fresh = try await capturePicture(target, request: request),
                  PicturePlanner.jpeg(fresh.image) == jpeg,
                  pictureTargetIsCurrent(target, request: request)
            else {
                if pictureRequest == request { showPictureNotice("The picture changed. Inspect a new picture.") }
                else if pictureNotice?.until == .infinity { pictureNotice = nil }
                return (.interrupted, nil)
            }
            putInk(marker, on: proposal.surface ?? .overlay)
            return (.completed, nil)
        } catch let unavailable as CaptureUnavailable {
            guard pictureTargetIsCurrent(target, request: request) else { return (.interrupted, nil) }
            showPictureNotice(unavailable.localizedDescription)
            return (.interrupted, nil)
        } catch {
            guard pictureTargetIsCurrent(target, request: request) else { return (.interrupted, nil) }
            showPictureNotice("The picture model could not respond")
            return (.failed, nil)
        }
    }

    @MainActor private func withPlannerDeadline<T>(_ planner: PicturePlanner, seconds: TimeInterval,
                                                   operation: () async throws -> T) async throws -> T {
        let cancel = DispatchWorkItem { planner.cancel() }
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: cancel)
        defer { cancel.cancel() }
        return try await operation()
    }

    private func confirmModel(_ routes: [PictureRoute], workspace: String, recent: SkydiveTask?) -> PictureDecision? {
        let confirmation = NSAlert()
        confirmation.messageText = "Send this picture?"
        var details = "The selected model receives the picture you just reviewed and the question below. Skydive stores the question encrypted on this device for \(workspace)."
        if recent != nil {
            details += "\nReview, replace, or clear the previous question before sending."
        }
        if recent?.phase == .interrupted {
            details += " Sending the same question retries the interrupted task with this new picture."
        }
        confirmation.informativeText = details
        let models = NSPopUpButton()
        models.addItems(withTitles: routes.map { "\($0.model) — \($0.endpoint)" })
        models.setAccessibilityLabel("Picture model and destination")
        let question = NSTextField(string: recent?.question ?? "")
        question.placeholderString = "Ask about this picture"
        question.setAccessibilityLabel("Question for picture model")
        let allowInk = NSButton(checkboxWithTitle: "Allow desktop annotations", target: nil, action: nil)
        allowInk.isEnabled = ink != nil
        let controls = NSStackView(views: [models, question, allowInk])
        controls.orientation = .vertical
        controls.alignment = .width
        controls.frame = CGRect(x: 0, y: 0, width: 500, height: 80)
        confirmation.accessoryView = controls
        confirmation.addButton(withTitle: "Send picture")
        confirmation.addButton(withTitle: "Cancel")
        if recent != nil { confirmation.addButton(withTitle: "Forget picture tasks…") }
        confirmation.window.initialFirstResponder = question
        pictureReviewOpen = true
        let choice = runModal(confirmation)
        if recent != nil, choice == .alertThirdButtonReturn {
            let forget = NSAlert()
            forget.messageText = "Forget saved picture tasks?"
            forget.informativeText = "This deletes the saved picture questions and their task status for \(workspace) on this device."
            forget.addButton(withTitle: "Cancel")
            forget.addButton(withTitle: "Forget").hasDestructiveAction = true
            let forgetChoice = runModal(forget)
            pictureReviewOpen = false
            return forgetChoice == .alertSecondButtonReturn ? .forget : nil
        }
        pictureReviewOpen = false
        let words = question.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard choice == .alertFirstButtonReturn, routes.indices.contains(models.indexOfSelectedItem),
              !words.isEmpty, words.utf16.count <= 1000
        else { return nil }
        return .send(routes[models.indexOfSelectedItem], words, allowInk: allowInk.state == .on)
    }

    private func putInk(_ annotation: InkAnnotation, on surface: InkSurface) {
        guard let ink else { showPictureNotice("Annotation renderer unavailable"); return }
        if !ink.commit(annotation, on: surface) {
            showPictureNotice("Clear an existing canvas to pin another")
        }
    }

    private func showPictureNotice(_ text: String) {
        pictureNotice = (text, until: ProcessInfo.processInfo.systemUptime + 4)
    }

    private func invalidatePicture() {
        closePictureAnswer()
        pictureRequest = nil
        controlsReview?.scan.cancel()
        controlsReview = nil
        pictureNotice = nil
        #if canImport(LiveKitWebRTC)
        pictureAfterLive = nil
        #endif
        displayCapture?.cancel()
        picturePlanner?.cancel()
        if pictureReviewOpen, NSApp.modalWindow != nil { NSApp.abortModal() }
    }

    private func showPictureAnswer(_ answer: String, target: PictureTarget, isCurrent: () -> Bool) -> Bool {
        guard let work = NSScreen.screens.first(where: { $0.displayID == target.display })?.visibleFrame
        else { return false }
        let frame = NSRect(x: 0, y: 0, width: min(500, work.width), height: min(220, work.height))
        let window = PreviewPanel(contentRect: frame, styleMask: [.titled, .closable, .nonactivatingPanel],
                                  backing: .buffered, defer: false)
        window.title = "Skydive answer · Reviewed picture"
        window.isReleasedWhenClosed = false
        window.hidesOnDeactivate = false
        window.becomesKeyOnlyIfNeeded = true
        window.sharingType = .none
        let scroll = NSTextView.scrollableTextView()
        guard let text = scroll.documentView as? NSTextView else { return false }
        text.string = answer
        text.font = .systemFont(ofSize: 13)
        text.textContainerInset = NSSize(width: 12, height: 12)
        text.isEditable = false
        text.isSelectable = true
        text.isRichText = false
        text.isAutomaticLinkDetectionEnabled = false
        text.setAccessibilityLabel("Answer based on the reviewed picture")
        window.contentView = scroll
        window.initialFirstResponder = text
        window.setFrameOrigin(CGPoint(x: work.midX - window.frame.width / 2,
                                      y: work.midY - window.frame.height / 2))
        guard isCurrent() else { return false }
        closePictureAnswer()
        pictureAnswer = (window, target)
        window.orderFrontRegardless()
        return true
    }

    private func closePictureAnswer() {
        pictureAnswer?.panel.close()
        pictureAnswer = nil
    }

    @objc private func drawSample() { showSample(on: .overlay) }
    @objc private func pinSample() { showSample(on: .canvas) }

    private func showSample(on surface: InkSurface) {
        #if canImport(LiveKitWebRTC)
        guard liveSession == nil else { return }
        #endif
        guard running, !suspended, !pictureBusy, !pictureReviewOpen, CGPreflightScreenCaptureAccess(),
              let target = currentWindow, let started = NSRunningApplication(processIdentifier: target.pid)?.launchDate,
              let display = tracker.current?.display, isApproved(display)
        else { return }
        let text = labelInput.stringValue.isEmpty ? "Skydive sample" : labelInput.stringValue
        let drawing = InkDrawing(
            arrow: .init(start: CGPoint(x: 0.22, y: 0.65), end: CGPoint(x: 0.48, y: 0.55)),
            label: .init(at: CGPoint(x: 0.48, y: 0.55), text: String(decoding: text.utf8.prefix(250), as: UTF8.self)),
            box: CGRect(x: 0.50, y: 0.51, width: 0.24, height: 0.16),
            stroke: [
                .init(at: CGPoint(x: 0.50, y: 0.37), pressure: 0.1, time: 0),
                .init(at: CGPoint(x: 0.61, y: 0.39), pressure: 0.8, time: 100),
                .init(at: CGPoint(x: 0.75, y: 0.36), pressure: 1, time: 200),
            ]
        )
        if let annotation = InkAnnotation(anchor: InkAnchor(window: target.id, pid: target.pid, processStartedAt: started),
                                          drawing: drawing) {
            putInk(annotation, on: surface)
        }
        panel.makeFirstResponder(nil)
        panel.resignKey()
        tick()
    }

    #if canImport(LiveKitWebRTC)
    @objc private func pauseLive() {
        guard liveSession?.sharing == true, !pictureReviewOpen else { return }
        livePause = .manual
        stopLive()
        tick()
    }

    @objc private func pauseForPicture() {
        guard #available(macOS 14.2, *), PicturePlanner.available,
              liveSession?.sharing == true, !pictureReviewOpen, let scope = liveScope,
              let target = currentTarget(), mouseDisplay() == target.display
        else { return }
        let windows = DesktopWindow.visible()
        guard liveScopeIsCurrent(scope, windows: windows, pointerScreen: target.display),
              windowTargetIsCurrent(target, windows: windows) else { return }
        pictureAfterLive = target
        pauseLive()
    }

    @objc private func cancelLiveResponse() {
        guard let live = liveSession, let scope = liveScope, let target = cancelResponseButton.requestedResponse,
              target.session === live
        else { return }
        live.cancelResponse(target.id) {
            self.liveSession === live && self.liveScopeIsCurrent(scope, windows: DesktopWindow.visible(),
                                                                  pointerScreen: self.mouseDisplay())
        }
        tick()
    }

    @objc private func stopLiveControl() {
        guard let liveSession else { return }
        livePause = nil
        stopLive(as: liveSession.sharing ? .completed : .interrupted)
        tick()
    }

    @objc private func muteLiveVoice() {
        liveSession?.muteVoice()
    }

    @objc private func startLive() {
        guard canStartCapture else { return }
        guard #available(macOS 14.2, *), RealtimeSignal.available,
              let primary = tracker.current?.display, isApproved(primary)
        else { showPictureNotice("Live video needs an authorized screen"); return }
        let lineInk = RealtimeSignal.lineInkAvailable
        guard !lineInk || ink != nil else {
            showPictureNotice("Live Ink preview is unavailable on this graphics device")
            return
        }
        guard let taskStore else { showPictureNotice("Local workspace task storage is unavailable"); return }
        var scopes: [LiveShareScope] = []
        if let window = currentTarget(), windowTargetIsCurrent(window, windows: DesktopWindow.visible()) {
            scopes.append(.window(window))
        }
        if RealtimeSignal.displaysAvailable, let displays = canvas(for: primary) {
            scopes.append(.displays(displays))
        }
        guard !scopes.isEmpty else { showPictureNotice("Choose a visible window to share"); return }
        invalidatePicture()
        clearInk()
        guard let session = try? LiveSession() else {
            showPictureNotice("Live model configuration unavailable")
            return
        }
        if editing {
            panel.makeFirstResponder(nil)
            if panel.isKeyWindow { panel.resignKey() }
        }
        liveSession = session
        session.stopped = { [weak self, weak session] reason in
            guard let self, let session, self.liveSession === session else { return }
            if self.liveDisplayCursor.leftSharedDisplays {
                self.stopLiveForScopeLoss()
            } else {
                let message = reason
                    ?? (session.reservePlayback ? "Live stopped · Retry with voice off" : "Live video stopped")
                self.stopLive(as: .failed, notice: message)
            }
            self.tick()
        }
        session.changed = { [weak self] in self?.tick() }
        tick()
        Task { @MainActor [weak self, weak session] in
            guard let self, let session else { return }
            do {
                let routes = try await session.routes()
                guard self.liveSession === session else { return }
                guard !self.suspended else { self.pause(); return }
                guard !routes.isEmpty else {
                    self.stopLive(notice: "Configure a Skydive live model in Qwen Code")
                    return
                }
                let storedNote: String?
                do { storedNote = try await taskStore.liveNote() }
                catch {
                    if self.liveSession === session {
                        self.stopLive(notice: "Could not read the local task note")
                    }
                    return
                }
                guard self.liveSession === session else { return }
                guard !self.suspended else { self.pause(); return }
                let voiceAvailable = RealtimeSignal.voiceAvailable &&
                    AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
                let roomInput = voiceAvailable && RealtimeSignal.roomSelected ? AVCaptureDevice.default(for: .audio) : nil
                let offersInk = RealtimeSignal.inkAvailable && self.ink != nil && !lineInk
                let inkFeedback = offersInk && RealtimeSignal.inkFeedbackAvailable
                let consent = self.confirmLive(routes, scopes: scopes, voiceAvailable: voiceAvailable,
                                               offersInk: offersInk, inkFeedback: inkFeedback, lineInk: lineInk,
                                               roomInput: roomInput, storedNote: storedNote)
                guard self.liveSession === session else { return }
                guard !self.suspended else { self.pause(); return }
                if case .forgetNote = consent {
                    let notice: String
                    do {
                        try await taskStore.forgetLiveNote()
                        notice = "Local task note cleared"
                    } catch { notice = "Could not clear the local task note" }
                    if self.liveSession === session { self.stopLive(notice: notice) }
                    return
                }
                guard case .share(let route, let scope, let playVoice, let shareMic, let note) = consent else {
                    let notice: String?
                    if case .invalidNote = consent { notice = "Use a shorter local task note to share video" }
                    else { notice = nil }
                    self.stopLive(notice: notice)
                    return
                }
                let beginning = Task { try await taskStore.beginLive(note: note) }
                self.liveBeginning = beginning
                let task: SkydiveTask
                do { task = try await beginning.value }
                catch {
                    if self.liveSession === session {
                        self.liveBeginning = nil
                        self.stopLive()
                        self.showPictureNotice("Could not save the live task locally")
                        self.tick()
                    }
                    return
                }
                guard self.liveSession === session else { return }
                self.liveBeginning = nil
                self.liveTask = task
                self.liveScope = scope
                await session.start(route: route, scope: scope, voiceAvailable: voiceAvailable, reservePlayback: playVoice,
                                    offersInk: offersInk, inkFeedback: inkFeedback, lineInk: lineInk,
                                    roomInput: shareMic ? roomInput : nil,
                                    resolveWindow: { [weak self, weak session] in
                    guard let self, let session, self.liveSession === session, case .window(let target) = scope
                    else { return nil }
                    return self.liveWindowTarget(target, windows: DesktopWindow.visible(), pointerScreen: self.mouseDisplay())
                }) { [weak self, weak session] in
                    guard let self, let session, self.liveSession === session else { return false }
                    return self.liveScopeIsCurrent(scope, windows: DesktopWindow.visible(), pointerScreen: self.mouseDisplay())
                }
            } catch {
                if self.liveSession === session {
                    self.stopLive()
                    self.showPictureNotice("Live model configuration unavailable")
                    self.tick()
                }
            }
        }
    }

    private func confirmLive(_ routes: [PictureRoute], scopes: [LiveShareScope],
                             voiceAvailable: Bool, offersInk: Bool, inkFeedback: Bool, lineInk: Bool,
                             roomInput: AVCaptureDevice?, storedNote: String?) -> LiveDecision? {
        guard !routes.isEmpty, let first = scopes.first else { return nil }
        let alert = NSAlert()
        alert.messageText = "Share live video?"
        let media = RealtimeSignal.roomSelected && roomInput != nil
            ? "You can allow this connection to use your microphone. It stays off until you press Mic."
            : voiceAvailable && !RealtimeSignal.roomSelected
            ? "The microphone starts off. Press Mic to send your voice to this destination."
            : "Skydive sends video only. The microphone stays off."
        let workspace = taskStore?.label ?? "this workspace"
        var information = "Choose the scope and model destination. \(media) Stop live closes this connection. Task history and the optional note are stored on this device for \(workspace). The model receives no note."
        if let room = RoomLivePeer.Config(), RealtimeSignal.roomSelected {
            information += "\nThe Skydive gateway is \(room.gateway). Video goes to \(room.liveKit) and is forwarded by the Skydive worker to the selected model."
            if roomInput != nil {
                information += "\nIf you turn the microphone on, its audio follows the same route."
            }
        }
        if RealtimeSignal.playbackAvailable && !lineInk {
            information += "\nYou can also choose to hear the model's replies for this connection."
        }
        if offersInk {
            information += "\nReview Ink can display model suggestions in a separate blank canvas."
        }
        if lineInk {
            information += "\nReview Ink displays incoming drawing commands in a separate, text-only preview. It cannot click or type."
        }
        if inkFeedback {
            information += "\nLive can return a preview-only receipt and request one follow-up per accepted preview suggestion."
        }
        let sourcePicker = NSPopUpButton(frame: CGRect(x: 0, y: 0, width: 540, height: 30))
        sourcePicker.setAccessibilityLabel("Live video scope")
        sourcePicker.addItems(withTitles: scopes.map { scope in
            switch scope {
            case .window(let target):
                let app = NSRunningApplication(processIdentifier: target.window.pid)?.localizedName ?? "Selected app"
                return "\(app) window on display \(target.display)"
            case .displays(let canvas):
                let labels = canvas.displays.map { display in
                    let name = NSScreen.screens.first(where: { $0.displayID == display.id })?.localizedName ?? "Display"
                    return "\(name) (\(display.id))"
                }
                information += "\nFull screens show all visible content on \(labels.joined(separator: ", ")). Use test content."
                return "Full screens (\(labels.count) selected)"
            }
        })
        alert.informativeText = information
        let models = NSPopUpButton(frame: CGRect(x: 0, y: 0, width: 540, height: 30))
        models.addItems(withTitles: routes.map { "\($0.model) — \($0.endpoint)" })
        models.setAccessibilityLabel("Live model destination")
        let noteField = NSTextField(string: storedNote ?? "")
        noteField.placeholderString = "Task note (local only)"
        noteField.setAccessibilityLabel("Task note (local only)")
        noteField.toolTip = "Optional. Leave blank to clear the saved note when you share."
        noteField.widthAnchor.constraint(equalToConstant: 540).isActive = true
        let options = NSStackView(views: [sourcePicker, models, noteField])
        let microphone = NSButton(checkboxWithTitle: "Allow microphone for this session", target: nil, action: nil)
        microphone.state = .off
        if let roomInput {
            microphone.toolTip = roomInput.localizedName
            options.addArrangedSubview(microphone)
        }
        let playback = NSButton(checkboxWithTitle: "Play model voice on this Mac", target: nil, action: nil)
        playback.state = .off
        if RealtimeSignal.playbackAvailable && !lineInk {
            playback.toolTip = "Play the model's voice for this connection. The microphone stays off until you enable it."
            options.addArrangedSubview(playback)
        }
        options.orientation = .vertical
        options.alignment = .width
        options.frame.size = options.fittingSize
        alert.accessoryView = options
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: "Share live video")
        if storedNote != nil { alert.addButton(withTitle: "Forget local note…") }
        alert.window.sharingType = .none
        pictureReviewOpen = true
        defer { pictureReviewOpen = false }
        NSApp.activate(ignoringOtherApps: true)
        if let screen = NSScreen.screens.first(where: { $0.displayID == first.primary }) {
            let size = alert.window.frame.size
            alert.window.setFrameOrigin(CGPoint(x: screen.visibleFrame.midX - size.width / 2,
                                                y: screen.visibleFrame.midY - size.height / 2))
        }
        let choice = runModal(alert)
        if storedNote != nil, choice == .alertThirdButtonReturn {
            let forget = NSAlert()
            forget.messageText = "Forget the local task note?"
            forget.informativeText = "This clears the saved Live note for \(workspace) on this device."
            forget.addButton(withTitle: "Cancel")
            forget.addButton(withTitle: "Forget").hasDestructiveAction = true
            return runModal(forget) == .alertSecondButtonReturn ? .forgetNote : nil
        }
        guard choice == .alertSecondButtonReturn, scopes.indices.contains(sourcePicker.indexOfSelectedItem),
              routes.indices.contains(models.indexOfSelectedItem)
        else { return nil }
        noteField.validateEditing()
        let note = noteField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard note.utf16.count <= 1000 else { return .invalidNote }
        return .share(routes[models.indexOfSelectedItem], scopes[sourcePicker.indexOfSelectedItem],
                      playVoice: RealtimeSignal.playbackAvailable && playback.state == .on,
                      shareMic: roomInput != nil && microphone.state == .on, note: note)
    }

    private func mouseDisplay() -> UInt32? {
        let pointer = NSEvent.mouseLocation
        return NSScreen.screens.first(where: { $0.frame.contains(pointer) })?.displayID
    }

    private func liveScopeIsCurrent(_ scope: LiveShareScope, windows: @autoclosure () -> [DesktopWindow],
                                    pointerScreen: UInt32?) -> Bool {
        guard running, !suspended, !pictureReviewOpen, NSApp.modalWindow == nil
        else { return false }
        switch scope {
        case .window(let target):
            return liveWindowTarget(target, windows: windows(), pointerScreen: pointerScreen) != nil
        case .displays(let initial):
            return liveDisplayCursor.admits(pointerScreen, shared: initial, current: canvas(for: initial.primary))
        }
    }

    private func liveWindowTarget(_ approved: PictureTarget, windows: @autoclosure () -> [DesktopWindow],
                                  pointerScreen: UInt32?) -> PictureTarget? {
        guard !pictureReviewOpen, NSApp.modalWindow == nil, pointerScreen == approved.display,
              let screen = NSScreen.screens.first(where: { $0.displayID == approved.display })
        else { return nil }
        let visible = windows()
        guard let window = visible.first(where: { $0.id == approved.window.id && $0.pid == approved.window.pid }),
              let geometry = PictureGeometry(display: screen.frame, workArea: screen.visibleFrame, window: window.frame),
              geometry.isTranslation(of: approved.geometry)
        else { return nil }
        let current = PictureTarget(window: window, display: approved.display, processStartedAt: approved.processStartedAt,
                                    geometry: geometry, scale: approved.scale)
        return windowTargetIsCurrent(current, windows: visible, requiresPointerTarget: false) ? current : nil
    }

    private func stopLiveForScopeLoss() {
        guard !suspended else { pause(); return }
        if liveDisplayCursor.leftSharedDisplays { livePause = .leftSharedDisplays }
        stopLive()
    }

    private func stopLive(as outcome: SkydiveTask.Phase = .interrupted, dismissReview: Bool = true,
                          notice: String? = nil) {
        guard let session = liveSession else { return }
        liveSession = nil
        liveScope = nil
        liveDisplayCursor = LiveDisplayCursor()
        closeLiveInkReview()
        let media = session.close()
        let task = liveTask
        let beginning = liveBeginning
        liveTask = nil
        liveBeginning = nil
        let token = UUID()
        liveTeardown = token
        let ending = Task { [taskStore] in
            let started = try? await beginning?.value
            guard let task = task ?? started, let taskStore else { return true }
            do {
                try await taskStore.finish(task, as: outcome)
                return true
            } catch { return false }
        }
        liveEnding = Task { [weak self] in
            let stopped = await media.value
            let saved = await ending.value
            guard let self, self.liveTeardown == token else { return }
            self.liveTeardown = nil
            self.liveEnding = nil
            if !stopped { self.liveTeardownFailure = "Live stopped · Close Skydive to release capture" }
            else if !saved { self.liveTeardownFailure = "Live stopped · Could not finish task history" }
            else {
                self.liveTeardownFailure = nil
                if let notice, self.running, !self.suspended, !self.terminating {
                    self.showPictureNotice(notice)
                }
            }
            self.tick()
            guard let target = self.takePictureAfterLive(stopped: stopped, saved: saved) else { return }
            guard self.mouseDisplay() == target.display,
                  self.windowTargetIsCurrent(target, windows: DesktopWindow.visible())
            else {
                if self.running { self.showPictureNotice("Window changed · Choose Picture to retry") }
                self.tick()
                return
            }
            self.beginPictureReview(target)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
            guard let self, self.liveTeardown == token else { return }
            self.pictureAfterLive = nil
            self.liveTeardownFailure = "Not sharing · Close Skydive if cleanup is still pending"
            self.tick()
        }
        if dismissReview, pictureReviewOpen, NSApp.modalWindow != nil { NSApp.abortModal() }
    }

    private func takePictureAfterLive(stopped: Bool, saved: Bool) -> PictureTarget? {
        defer { pictureAfterLive = nil }
        guard stopped, saved, livePause == .manual, !terminating else { return nil }
        return pictureAfterLive
    }

    private func reviewLiveInk(_ live: LiveSession) {
        guard !live.cancellingResponse, let scope = liveScope, let ink,
              liveScopeIsCurrent(scope, windows: DesktopWindow.visible(), pointerScreen: mouseDisplay())
        else { return }
        closeLiveInkReview()
        let window: NSPanel
        if live.canReviewLineInk {
            let review = ink.lineReview()
            review.show(live.lineInkPreview)
            liveLineInkReview = review
            window = review.panel
        } else if let proposal = live.inkSuggestion {
            window = ink.suggestionWindow(proposal)
            shownSuggestion = proposal
        } else { return }
        if let work = panel.screen?.visibleFrame {
            window.setFrameOrigin(CGPoint(x: work.midX - window.frame.width / 2,
                                          y: work.midY - window.frame.height / 2))
        }
        liveInkWindow = window
        window.orderFrontRegardless()
    }

    private func closeLiveInkReview() {
        liveInkWindow?.close()
        liveInkWindow = nil
        liveLineInkReview = nil
        shownSuggestion = nil
    }
    #endif

    private func renderInk(in windows: [DesktopWindow]) {
        guard let ink else { return }
        guard !pictureReviewOpen, NSApp.modalWindow == nil else { ink.hideAll(); return }
        let bar = panel.isVisible ? panel.frame : nil
        let screens = NSScreen.screens
        for (slot, annotation) in ink.document.entries {
            let anchor = annotation.anchor
            guard annotation.isOwned(by: NSRunningApplication(processIdentifier: anchor.pid)?.launchDate) else {
                ink.remove(slot)
                continue
            }
            guard let index = windows.firstIndex(where: { $0.id == anchor.window && $0.pid == anchor.pid }) else {
                let stored = CGWindowListCopyWindowInfo(.optionIncludingWindow, anchor.window) as? [[String: Any]]
                let exists = stored?.contains(where: {
                    ($0[kCGWindowNumber as String] as? UInt32) == anchor.window
                        && ($0[kCGWindowOwnerPID as String] as? Int32) == anchor.pid
                }) ?? false
                if exists { ink.hide(slot) }
                else { ink.remove(slot) }
                continue
            }
            let window = windows[index]
            let drawing = annotation.drawing.mapped { annotation.point($0, in: window.frame) }
            let points = drawing.points
            guard let screen = screens.first(where: { screen in points.allSatisfy { screen.frame.contains($0) } }),
                  let display = screen.displayID, isApproved(display)
            else { ink.hide(slot); continue }
            let visible = screen.visibleFrame.intersection(window.frame)
            let scope = visible.insetBy(dx: 8, dy: 8)
            guard visible.width >= 80, visible.height >= 64, points.allSatisfy({ scope.contains($0) }),
                  !windows[..<index].contains(where: { $0.frame.intersects(visible) })
            else { ink.hide(slot); continue }
            ink.show(slot, frame: visible, drawing: drawing, avoiding: bar)
        }
    }

    @objc private func micInfo() {
        guard !suspended else { pause(); return }
        #if canImport(LiveKitWebRTC)
        if let live = liveSession, live.voiceAvailable, live.sharing {
            guard let scope = liveScope,
                  liveScopeIsCurrent(scope, windows: DesktopWindow.visible(), pointerScreen: mouseDisplay())
            else {
                stopLiveForScopeLoss()
                tick()
                return
            }
            live.setMicrophone(!live.microphoneRequested)
            return
        }
        #endif
        let denied = AVCaptureDevice.authorizationStatus(for: .audio) == .denied
        let detail = PicturePlanner.available
            ? "Use Picture to type a question without a microphone."
            : "Voice capture is unavailable in the local preview."
        let choice = alert("Microphone Off", detail, "OK",
                           denied ? "Open System Settings" : nil)
        if !suspended, denied && choice == .alertSecondButtonReturn { openPrivacySettings("Microphone") }
    }

    @objc private func clearAnnotations() {
        invalidatePicture()
        clearInk()
    }

    private func clearInk() {
        ink?.clear()
    }

    @objc private func availabilityChanged(_ event: Notification) {
        switch event.name {
        case NSWorkspace.sessionDidResignActiveNotification: sessionInactive = true
        case NSWorkspace.sessionDidBecomeActiveNotification: sessionInactive = false
        case NSWorkspace.screensDidSleepNotification: screensAsleep = true
        case NSWorkspace.screensDidWakeNotification: screensAsleep = false
        default: return
        }
        if suspended { pause() }
    }

    @objc private func displaysChanged() {
        #if canImport(LiveKitWebRTC)
        if livePause == .leftSharedDisplays { livePause = nil }
        stopLive()
        #endif
        guard running, !suspended else { pause(); return }
        discardLabelEdit()
        invalidatePicture()
        let active = Set(NSScreen.screens.compactMap(\.displayID))
        approvedDisplays = approvedDisplays.filter { active.contains($0.key) && displayIdentity($0.key) == $0.value }
        guard !approvedDisplays.isEmpty else { pause(); return }
        tracker = TargetStability()
        currentWindow = nil
        drag = nil
        placement = nil
        clearInk()
        panel.orderOut(nil)
        tick()
    }

    private func pause() {
        running = false
        onboarding = nil
        discardLabelEdit()
        timer?.invalidate()
        timer = nil
        approvedDisplays = [:]
        #if canImport(LiveKitWebRTC)
        livePause = nil
        stopLive(dismissReview: false)
        #endif
        invalidatePicture()
        if !pictureReviewOpen, NSApp.modalWindow != nil { NSApp.abortModal() }
        clearInk()
        tracker = TargetStability()
        currentWindow = nil
        placement = nil
        drag = nil
        panel.orderOut(nil)
    }

    @objc private func close() {
        guard !terminating else { return }
        NSApp.terminate(nil)
    }

    #if SKYDIVE_DESKTOP_TEST
    fileprivate static func verifyScreenPreviewTeardown() -> Bool {
        let bounds = CGRect(x: 0, y: 0, width: 800, height: 600)
        guard let canvas = DisplayCanvas(displays: [.init(id: 1, frame: bounds, scale: 1, rotation: 0)], primary: 1)
        else { return false }
        let sample = DisplayCapture.Sample(canvas: canvas, generation: 1, frames: [], skew: .zero, observedAt: .zero)

        func waitFor(_ condition: () -> Bool) -> Bool {
            let deadline = Date(timeIntervalSinceNow: 1)
            while !condition() && Date() < deadline {
                _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.005))
            }
            return condition()
        }

        func accepts(stopped: Bool, revoke: Bool, result: Result<DisplayCapture.Sample?, Error>) -> Bool {
            let preview = Preview()
            preview.protectedInputOverride = false
            preview.running = true
            guard preview.canStartCapture else { return false }
            preview.pictureBusy = true
            let acknowledgement = AsyncStream<Bool>.makeStream(bufferingPolicy: .bufferingNewest(1))
            defer { acknowledgement.continuation.finish() }
            let receipt = Task { @MainActor in
                var iterator = acknowledgement.stream.makeAsyncIterator()
                return await iterator.next() ?? false
            }
            var waiting = false
            var accepted: Bool?
            Task { @MainActor in
                waiting = true
                accepted = await preview.finishScreenPreview(result, stopped: receipt, authorized: {
                    preview.running
                }) != nil
                preview.pictureBusy = false
            }
            guard waitFor({ waiting }), accepted == nil, !preview.canStartCapture else { return false }
            if revoke { preview.pause() }
            acknowledgement.continuation.yield(stopped)
            guard waitFor({ accepted != nil }), accepted == (stopped && !revoke) else { return false }
            preview.running = true
            return preview.canStartCapture == stopped
        }

        return accepts(stopped: true, revoke: false, result: .success(sample))
            && accepts(stopped: true, revoke: true, result: .success(sample))
            && accepts(stopped: false, revoke: true, result: .failure(CaptureUnavailable.approvedDisplay))
    }

    fileprivate static func verifyPictureAnswer() -> Bool {
        let app = NSApplication.shared
        _ = app.setActivationPolicy(.accessory)
        app.finishLaunching()
        let keyWindow = app.keyWindow
        let preview = Preview()
        guard let screen = NSScreen.main, let display = screen.displayID else { return false }
        let work = screen.visibleFrame
        let frame = CGRect(x: work.midX - 100, y: work.midY - 60, width: 200, height: 120)
        guard let geometry = PictureGeometry(display: screen.frame, workArea: work, window: frame) else { return false }
        let target = PictureTarget(window: DesktopWindow(id: 1, pid: getpid(), frame: frame, quartzFrame: frame),
                                   display: display, processStartedAt: Date(), geometry: geometry,
                                   scale: screen.backingScaleFactor)
        let answer = "测试答案\nhttps://example.test <sample>"
        guard !preview.showPictureAnswer(answer, target: target, isCurrent: { false }), preview.pictureAnswer == nil,
              preview.showPictureAnswer(answer, target: target, isCurrent: { true }),
              let window = preview.pictureAnswer?.panel, let scroll = window.contentView as? NSScrollView,
              let text = scroll.documentView as? NSTextView else { return false }
        defer { preview.pause() }
        guard window.isVisible, !window.isKeyWindow, window.becomesKeyOnlyIfNeeded, app.keyWindow === keyWindow,
              window.sharingType == .none, text.string == answer, !text.isEditable, text.isSelectable,
              !text.isRichText, !text.isAutomaticLinkDetectionEnabled else { return false }
        guard window.makeFirstResponder(text) else { return false }
        text.setSelectedRange(NSRange(location: 0, length: 0))
        text.moveRightAndModifySelection(nil)
        guard text.selectedRange().length == 1 else { return false }
        preview.pause()
        return !window.isVisible && preview.pictureAnswer == nil
    }

    fileprivate static func verifyLabelEditing() -> Bool {
        let preview = Preview()
        preview.makePanel()
        let label = preview.labelInput
        func edit(_ text: String) -> NSTextView? {
            guard preview.panel.makeFirstResponder(label), let editor = label.currentEditor() as? NSTextView,
                  preview.editing else {
                fputs("The focused label failed to freeze positioning before the first character.\n", stderr)
                return nil
            }
            editor.insertText(text, replacementRange: NSRange(location: 0, length: editor.string.utf16.count))
            return editor
        }
        guard let first = edit("Saved label") else { return false }
        first.doCommand(by: #selector(NSResponder.insertNewline(_:)))
        guard !preview.editing, label.stringValue == "Saved label" else {
            fputs("Submitting the annotation did not retire the editor and keep the label.\n", stderr)
            return false
        }
        for selector in [#selector(NSResponder.insertTab(_:)), #selector(NSResponder.insertBacktab(_:))] {
            guard let tabbed = edit("Tabbed label") else { return false }
            tabbed.doCommand(by: selector)
            guard !preview.editing, label.stringValue == "Tabbed label" else {
                fputs("Tab navigation returned focus to the annotation editor.\n", stderr)
                return false
            }
        }
        guard let cancelled = edit("Unfinished label") else { return false }
        cancelled.doCommand(by: #selector(NSResponder.cancelOperation(_:)))
        guard !preview.editing, label.stringValue == "Tabbed label", edit("New label") != nil else {
            fputs("Cancelling the annotation did not restore the saved label.\n", stderr)
            return false
        }
        preview.windowDidResignKey(Notification(name: NSWindow.didResignKeyNotification, object: preview.panel))
        guard !preview.editing, label.stringValue == "New label", let composing = edit("Unfinished label") else {
            fputs("Leaving the panel did not finish editing.\n", stderr)
            return false
        }
        composing.setMarkedText("拼", selectedRange: NSRange(location: 1, length: 0),
                                replacementRange: NSRange(location: 0, length: composing.string.utf16.count))
        guard composing.hasMarkedText(),
              !preview.control(label, textView: composing, doCommandBy: #selector(NSResponder.insertNewline(_:))),
              !preview.control(label, textView: composing, doCommandBy: #selector(NSResponder.cancelOperation(_:))) else {
            fputs("The panel intercepted a key while AppKit was composing text.\n", stderr)
            return false
        }
        preview.pause()
        return !preview.editing && label.stringValue == "New label"
    }

    fileprivate static func verifyQueuedDragEvents() -> Bool {
        let points = [CGPoint(x: -880, y: 90), CGPoint(x: -740, y: 125), CGPoint(x: -530, y: 180)]
        let types: [CGEventType] = [.leftMouseDown, .leftMouseDragged, .leftMouseUp]
        let events = zip(types, points).compactMap { type, point in
            CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left)
                .flatMap(NSEvent.init(cgEvent:))
        }
        guard events.count == points.count else { return false }
        let handle = DragHandle()
        var delivered: [CGPoint] = []
        handle.beginDrag = { delivered.append($0) }
        handle.moveDrag = { delivered.append($0) }
        handle.endDrag = { delivered.append($0) }
        handle.mouseDown(with: events[0])
        handle.mouseDragged(with: events[1])
        handle.mouseUp(with: events[2])

        let displayHeight = CGDisplayBounds(CGMainDisplayID()).height
        guard delivered == points.map({ CGPoint(x: $0.x, y: displayHeight - $0.y) }) else { return false }
        let placement = PanelPlacement(workArea: CGRect(x: -1200, y: 40, width: 1000, height: 700),
                                       window: nil, panel: CGSize(width: 360, height: 74))
        let origin = CGPoint(x: placement.center, y: placement.y)
        let drag = HorizontalDrag(pointerX: delivered[0].x, origin: origin, placement: placement)
        let released = placement.nearest(drag.preview(at: delivered[2].x).x, preserving: .center)
        let movedAfterRelease = placement.nearest(drag.preview(at: -1170).x, preserving: .center)
        return drag.preview(at: delivered[1].x).y == origin.y && released == .right && movedAfterRelease == .left
    }

    fileprivate static func verifyPictureInkTracking() -> Bool {
        func failed(_ phase: String) -> Bool {
            fputs("Picture Ink fixture failed during \(phase).\n", stderr)
            return false
        }
        guard #available(macOS 14.2, *) else { return failed("capture API availability") }
        let app = NSApplication.shared
        _ = app.setActivationPolicy(.accessory)
        app.finishLaunching()
        let keyWindow = app.keyWindow
        let preview = Preview()
        let pid = ProcessInfo.processInfo.processIdentifier
        guard let screen = NSScreen.main, let display = screen.displayID,
              let consent = preview.displayIdentity(display) else { return failed("display identity") }
        guard let ink = InkBoard() else { return failed("Metal initialization") }
        let work = screen.visibleFrame
        guard work.width >= 480, work.height >= 320 else { return failed("work area") }
        let frame = CGRect(x: floor(work.midX - 195), y: floor(work.midY - 120), width: 356, height: 200)
        func fixtureWindow(frame: CGRect) -> NSPanel {
            let window = NSPanel(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel],
                                 backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.backgroundColor = .windowBackgroundColor
            window.sharingType = .none
            window.orderFrontRegardless()
            return window
        }
        func snapshot(_ window: NSWindow) -> DesktopWindow {
            let frame = window.frame
            let top = NSScreen.screens[0].frame.maxY
            return DesktopWindow(id: UInt32(window.windowNumber), pid: pid, frame: frame,
                                 quartzFrame: CGRect(x: frame.minX, y: top - frame.maxY,
                                                     width: frame.width, height: frame.height))
        }
        let target = fixtureWindow(frame: frame)
        defer { target.close(); ink.clear() }
        guard let started = NSRunningApplication(processIdentifier: pid)?.launchDate
        else { return failed("owner launch date") }
        let initial = snapshot(target)
        let anchor = InkAnchor(window: initial.id, pid: initial.pid, processStartedAt: started)
        let raw = #"{"kind":"ink","surface":"canvas","arrow":{"from":[0.12,0.88],"to":[0.88,0.12]},"text":{"at":[0.5,0.46],"value":"Export"}}"#
        guard let proposal = try? JSONDecoder().decode(PictureProposal.self, from: Data(raw.utf8)),
              let geometry = PictureGeometry(display: screen.frame, workArea: work, window: initial.frame),
              let configuration = PictureCapture.configuration(geometry: geometry, pixelScale: screen.backingScaleFactor),
              let marker = proposal.annotation(anchor: anchor, map: {
                  geometry.windowPoint($0, width: configuration.width, height: configuration.height)
              }), ink.commit(marker, on: proposal.surface ?? .overlay) else { return failed("picture proposal") }
        preview.ink = ink
        preview.approvedDisplays = [display: consent]
        preview.renderInk(in: [initial])
        let slot = InkDocument.Slot.canvas(anchor)
        guard let overlay = ink.nativePanelForTest(slot), overlay.isVisible,
              overlay.ignoresMouseEvents, !overlay.isOpaque, overlay.sharingType == .none,
              let label = overlay.contentView?.subviews.compactMap({ $0 as? NSTextField }).first,
              label.stringValue == "Export", !label.isHidden else { return failed("initial native panel") }
        let original = overlay.frame
        let originalLabel = overlay.convertToScreen(label.convert(label.bounds, to: nil))
        guard original.width > initial.frame.width * 0.7, original.height > initial.frame.height * 0.7,
              originalLabel.width > 0, originalLabel.height > 0, original.contains(originalLabel)
        else { return failed("initial bounds \(original) and label \(originalLabel)") }

        target.setFrameOrigin(CGPoint(x: initial.frame.minX + 18, y: initial.frame.minY + 14))
        let moved = snapshot(target)
        preview.renderInk(in: [moved])
        guard ink.nativePanelForTest(slot) === overlay,
              overlay.frame == original.offsetBy(dx: 18, dy: 14),
              overlay.convertToScreen(label.convert(label.bounds, to: nil)) == originalLabel.offsetBy(dx: 18, dy: 14)
        else { return failed("window translation") }

        target.setFrame(CGRect(origin: moved.frame.origin, size: CGSize(width: 416, height: 244)), display: true)
        let resized = snapshot(target)
        preview.renderInk(in: [resized])
        let scaleX = resized.frame.width / initial.frame.width
        let scaleY = resized.frame.height / initial.frame.height
        let expected = CGRect(x: resized.frame.minX + (original.minX - initial.frame.minX + 8) * scaleX - 8,
                              y: resized.frame.minY + (original.minY - initial.frame.minY + 8) * scaleY - 8,
                              width: (original.width - 16) * scaleX + 16, height: (original.height - 16) * scaleY + 16)
        guard ink.nativePanelForTest(slot) === overlay, overlay.isVisible, !label.isHidden,
              label.stringValue == "Export", WindowControls.approximatelyEqual(overlay.frame, expected),
              overlay.frame.contains(overlay.convertToScreen(label.convert(label.bounds, to: nil))),
              app.keyWindow === keyWindow else { return failed("window resize, expected \(expected), got \(overlay.frame)") }

        let covering = fixtureWindow(frame: resized.frame.insetBy(dx: 60, dy: 40))
        defer { covering.close() }
        preview.renderInk(in: [snapshot(covering), resized])
        guard !overlay.isVisible, ink.document.entries[slot] != nil else { return failed("occlusion") }
        covering.orderOut(nil)
        preview.renderInk(in: [resized])
        guard overlay.isVisible, ink.nativePanelForTest(slot) === overlay else { return failed("occlusion recovery") }

        preview.approvedDisplays = [:]
        preview.renderInk(in: [resized])
        guard !overlay.isVisible, ink.document.entries[slot] != nil else { return failed("display consent loss") }
        preview.approvedDisplays = [display: consent]
        let stale = InkAnchor(window: anchor.window, pid: anchor.pid, processStartedAt: started.addingTimeInterval(-1))
        guard let staleMarker = InkAnnotation(anchor: stale, drawing: marker.drawing),
              ink.commit(staleMarker, on: .canvas) else { return failed("stale proposal setup") }
        preview.renderInk(in: [resized])
        guard overlay.isVisible, ink.document.entries[.canvas(stale)] == nil else { return failed("owner revalidation") }
        preview.clearInk()
        guard !overlay.isVisible, ink.document.entries.isEmpty, ink.nativePanelForTest(slot) == nil,
              ink.commit(marker, on: .canvas) else { return failed("clearing") }
        preview.renderInk(in: [resized])
        guard let closingOverlay = ink.nativePanelForTest(slot), closingOverlay.isVisible else { return failed("close setup") }
        target.close()
        preview.renderInk(in: [])
        return !closingOverlay.isVisible || failed("window closure")
    }

    fileprivate static func verifyScreenRecordingConsent() -> Bool {
        let preview = Preview()
        preview.protectedInputOverride = false
        preview.onboarding = 1
        var prompts: [Bool] = []
        var requests = 0
        var allowed = false
        func request() -> Bool {
            requests += 1
            return false
        }
        let retry = preview.screenRecordingDecision(1, hasAccess: { allowed }, requestAccess: request) { isRetry in
            prompts.append(isRetry)
            if prompts.count == 2 { preview.show() }
            if prompts.count == 3 { allowed = true }
            return prompts.count <= 3 ? .alertFirstButtonReturn : .alertSecondButtonReturn
        }
        guard retry == .allowed, prompts == [false, true, true], requests == 1, preview.onboarding == 1,
              !preview.running, !preview.panel.isVisible, preview.approvedDisplays.isEmpty else { return false }

        let settings = preview.screenRecordingDecision(1, hasAccess: { false }, requestAccess: request) { isRetry in
            isRetry ? .alertThirdButtonReturn : .alertSecondButtonReturn
        }
        guard settings == .settings, preview.onboarding == nil, requests == 1 else { return false }
        preview.onboarding = 2
        let close = preview.screenRecordingDecision(2, hasAccess: { false }, requestAccess: request) { isRetry in
            prompts.append(isRetry)
            return .alertSecondButtonReturn
        }
        guard close == .close, prompts == [false, true, true, true], requests == 1 else { return false }

        let blocked = Preview()
        blocked.protectedInputOverride = false
        blocked.onboarding = 1
        let invalidated = blocked.screenRecordingDecision(1, hasAccess: { false }, requestAccess: request) { _ in
            blocked.protectedInputOverride = true
            return .alertFirstButtonReturn
        }
        guard invalidated == .invalidated, blocked.onboarding == nil, requests == 1 else { return false }

        let interrupted = Preview()
        interrupted.protectedInputOverride = false
        interrupted.onboarding = 1
        var checks = 0
        let obsolete = interrupted.screenRecordingDecision(1, hasAccess: {
            checks += 1
            return checks > 1
        }, requestAccess: {
            interrupted.onboarding = 2
            return true
        }, prompt: { _ in .alertFirstButtonReturn })
        return obsolete == .invalidated && checks == 1 && interrupted.onboarding == 2
    }

    fileprivate static func verifyProtectedInput() -> Bool {
        let preview = Preview()
        preview.protectedInputOverride = false
        let timer = Timer(timeInterval: 1, repeats: true) { _ in }
        preview.timer = timer
        preview.running = true
        preview.approvedDisplays = [1: "fixture"]
        preview.pictureRequest = UUID()
        preview.protectedInputOverride = true
        guard preview.suspended else {
            FileHandle.standardError.write(Data("Secure input left the desktop availability gate open.\n".utf8))
            return false
        }
        let screen = CGRect(x: 0, y: 0, width: 800, height: 600)
        let frame = CGRect(x: 100, y: 100, width: 320, height: 240)
        let window = DesktopWindow(id: 1, pid: 2, frame: frame, quartzFrame: frame)
        guard let geometry = PictureGeometry(display: screen, workArea: screen, window: frame) else { return false }
        let target = PictureTarget(window: window, display: 1, processStartedAt: .distantPast, geometry: geometry, scale: 1)
        let scan = Task.detached { () -> [WindowControls.Control]? in
            try? await Task.sleep(for: .seconds(10))
            return nil
        }
        defer { scan.cancel() }
        preview.controlsReview = (target, scan)
        #if canImport(LiveKitWebRTC)
        preview.livePause = .manual
        for (stopped, saved) in [(false, true), (true, false)] {
            preview.pictureAfterLive = target
            guard preview.takePictureAfterLive(stopped: stopped, saved: saved) == nil,
                  preview.pictureAfterLive == nil else { return false }
        }
        preview.pictureAfterLive = target
        guard preview.takePictureAfterLive(stopped: true, saved: true)?.window == target.window,
              preview.takePictureAfterLive(stopped: true, saved: true) == nil else { return false }
        preview.livePause = .leftSharedDisplays
        preview.pictureAfterLive = target
        guard preview.takePictureAfterLive(stopped: true, saved: true) == nil else { return false }
        preview.pictureAfterLive = target
        #endif
        var enumerated = false
        func windows() -> [DesktopWindow] {
            enumerated = true
            return [window]
        }
        guard !preview.windowTargetIsCurrent(target, windows: windows()), !enumerated else { return false }
        preview.tick()
        guard !preview.running, preview.approvedDisplays.isEmpty, preview.pictureRequest == nil,
              preview.controlsReview == nil, scan.isCancelled, preview.timer == nil,
              !timer.isValid, !preview.panel.isVisible else { return false }
        #if canImport(LiveKitWebRTC)
        guard preview.pictureAfterLive == nil, preview.livePause == nil else { return false }
        #endif

        preview.onboarding = 2
        guard !preview.consentIsCurrent(1), preview.onboarding == 2,
              !preview.consentIsCurrent(2), preview.onboarding == nil else { return false }
        preview.onboarding = 3
        preview.startTimer()
        let deadline = Date(timeIntervalSinceNow: 1)
        while preview.onboarding != nil {
            guard Date() < deadline, RunLoop.main.run(mode: .modalPanel, before: deadline) else { return false }
        }
        guard preview.timer == nil else { return false }
        preview.protectedInputOverride = false
        preview.tick()
        return !preview.suspended && !preview.running && preview.approvedDisplays.isEmpty && !preview.panel.isVisible
    }
    #endif
}

#if !SKYDIVE_TEST
@main
enum Skydive {
    @MainActor
    static func main() {
        #if SKYDIVE_DESKTOP_TEST
        if CommandLine.arguments == [CommandLine.arguments[0], "--test-picture-answer"] {
            guard Preview.verifyPictureAnswer() else {
                fputs("Picture answer did not preserve focus, selectable plain text and cleanup.\n", stderr)
                exit(1)
            }
            print("Picture answer displayed selectable plain text without taking key focus and closed on pause.")
            return
        }
        if CommandLine.arguments == [CommandLine.arguments[0], "--test-picture-ink-tracking"] {
            guard Preview.verifyPictureInkTracking() else {
                fputs("Picture Ink tracking did not match its fixture window.\n", stderr)
                exit(1)
            }
            print("Picture Ink tracked the same native window through movement and resize, respected scope, and cleared.")
            return
        }
        if CommandLine.arguments == [CommandLine.arguments[0], "--test-protected-input"] {
            _ = NSApplication.shared
            guard Preview.verifyProtectedInput() else { exit(1) }
            print("Protected input paused the preview, cancelled its consent and did not resume sharing.")
            #if canImport(LiveKitWebRTC)
            guard RealtimeSignal.verifyRejectionReplies() else {
                fputs("Live SDP rejection was not mapped to a fixed notice.\n", stderr)
                exit(1)
            }
            print("Live SDP rejection replies produced only fixed notices.")
            #endif
            guard Preview.verifyScreenRecordingConsent() else {
                fputs("Screen recording consent regression failed.\n", stderr)
                exit(1)
            }
            print("Screen recording retry reused the preview, avoided repeat system requests and rejected expired consent.")
            guard Preview.verifyQueuedDragEvents() else {
                fputs("The drag handle did not honor queued mouse coordinates.\n", stderr)
                exit(1)
            }
            print("Queued AppKit mouse events preserved the horizontal drag and release anchor.")
            guard Preview.verifyLabelEditing() else {
                fputs("The preview did not protect and retire the active label editor.\n", stderr)
                exit(1)
            }
            print("The focused annotation field freezes positioning and discards its unfinished edit on pause.")
            guard Preview.verifyScreenPreviewTeardown() else {
                fputs("Local screen preview or capture entry bypassed the stop acknowledgement.\n", stderr)
                exit(1)
            }
            print("Local screen preview waits for capture to stop, rejects revoked frames and stays blocked after a stop failure.")
            return
        }
        #endif
        guard CommandLine.arguments == [CommandLine.arguments[0], "--desktop-preview"] else { return }
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let preview = Preview()
        app.delegate = preview
        app.run()
        withExtendedLifetime(preview) {}
    }
}
#endif
