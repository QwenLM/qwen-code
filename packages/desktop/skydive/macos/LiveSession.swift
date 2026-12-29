#if canImport(LiveKitWebRTC)
import AppKit
import AVFoundation
import CoreMedia
import Foundation

enum LiveShareScope {
    case window(PictureTarget)
    case displays(DisplayCanvas)

    var primary: UInt32 {
        switch self {
        case .window(let target): return target.display
        case .displays(let canvas): return canvas.primary
        }
    }
}

@MainActor
final class LiveSession {
    private let signal: RealtimeSignal?
    private let peer: LivePeer?
    private let roomConfig: RoomLivePeer.Config?
    private var room: RoomLivePeer?
    private var roomMic: RoomMicrophone?
    private var roomSpeaker: RoomSpeaker?
    private var roomMicStop: Task<Void, Never>?
    private var roomMicDeadline: Task<Void, Never>?
    private var microphoneRevoked = false
    private var lastRoomAudio: TimeInterval = 0
    private var roomAuthorized: (@MainActor () -> Bool)?
    private var stream: LiveFrameSource?
    private var capturedWindowAnchor: InkAnchor?
    private var windowTarget: PictureTarget?
    private var resolveWindow: (@MainActor () -> PictureTarget?)?
    private var updatingWindow = false
    private var displayCapture: DisplayCapture?
    private var displayCanvas: DisplayCanvas?
    private var roomDisplayLayout: UInt32 = 1
    private var timeout: DispatchWorkItem?
    private var closed = false
    private(set) var reservePlayback = false
    private var shutdown: Task<Bool, Never>?
    private var suggestion: (proposal: LiveInkSuggestion, expiresAt: TimeInterval)?
    private let lineInkPresentation = LiveInkPresentation()
    private var lineInkNotificationPending = false
    var stopped: ((String?) -> Void)?
    var changed: (() -> Void)?
    private var sessionStatus = "Choosing live model"
    private(set) var status: String {
        get {
            if updatingWindow, !cancellingResponse { return "Following shared window · \(microphoneSummary)" }
            if sharing, !cancellingResponse, let room, room.observedLayout != roomDisplayLayout {
                return "Switching shared display · \(microphoneSummary)"
            }
            return sessionStatus
        }
        set { sessionStatus = newValue }
    }
    private(set) var sharing = false
    private(set) var listening = false
    private(set) var voiceAvailable = false
    private(set) var offersInk = false
    private var usesLineInk = false
    private var windowSourceAvailable: Bool { !updatingWindow && stream?.isAdmitting != false }
    var canReviewLineInk: Bool { sharing && usesLineInk && windowSourceAvailable }
    var interruptibleResponse: String? {
        sharing && windowSourceAvailable ? (room?.responseTarget ?? peer?.interruptibleResponse) : nil
    }
    var cancellingResponse: Bool { room?.cancellingResponse != nil || peer?.cancellingResponse == true }
    var playingVoice: Bool { roomSpeaker != nil || peer?.playingVoice == true }
    var microphoneRequested: Bool {
        switch room?.microphone {
        case .starting, .active: return true
        default: return listening
        }
    }
    var microphoneButton: String {
        if case .stopping = room?.microphone { return "Muting…" }
        if microphoneRevoked { return "Mic unavailable" }
        if microphoneRequested && !listening { return "Starting mic…" }
        return microphoneSummary
    }
    private var microphoneSummary: String {
        if microphoneRevoked { return "Mic unavailable" }
        return listening ? "Mic on" : "Mic off"
    }
    var canToggleMicrophone: Bool {
        guard voiceAvailable, sharing, !microphoneRevoked, !cancellingResponse else { return false }
        guard let room else { return true }
        return room.microphone == .off ? roomMicStop == nil : microphoneRequested
    }

    var inkSuggestion: LiveInkSuggestion? {
        guard sharing, windowSourceAvailable,
              let suggestion, ProcessInfo.processInfo.systemUptime < suggestion.expiresAt else { return nil }
        return suggestion.proposal
    }

    var lineInkPreview: LiveLineInk.Snapshot? {
        guard canReviewLineInk, !cancellingResponse else { return nil }
        return lineInkPresentation.reviewSnapshot(at: ProcessInfo.processInfo.systemUptime)
    }

    init() throws {
        if RealtimeSignal.roomSelected {
            guard let config = RoomLivePeer.Config() else { throw WorkerPipe.Failure.unavailable }
            roomConfig = config
            signal = nil
            peer = nil
        } else {
            roomConfig = nil
            signal = try RealtimeSignal()
            peer = LivePeer()
        }
    }

    func routes() async throws -> [PictureRoute] {
        if let roomConfig { return [roomConfig.route] }
        guard let signal else { throw WorkerPipe.Failure.unavailable }
        armDeadline(seconds: 5)
        defer { clearDeadline() }
        return try await signal.routes()
    }

    func start(route: PictureRoute, scope: LiveShareScope, voiceAvailable: Bool, reservePlayback: Bool,
               offersInk: Bool, inkFeedback: Bool, lineInk: Bool = false, roomInput: AVCaptureDevice? = nil,
               resolveWindow: (@MainActor () -> PictureTarget?)? = nil,
               authorized: @escaping @MainActor () -> Bool) async {
        guard !closed, authorized() else { finish(); return }
        usesLineInk = lineInk
        switch scope {
        case .window(let target):
            windowTarget = target
            self.resolveWindow = resolveWindow
        case .displays(let canvas): displayCanvas = canvas
        }
        if let roomConfig {
            guard route.endpoint == roomConfig.route.endpoint, route.model == roomConfig.route.model,
                  (!reservePlayback || !lineInk), !offersInk, !inkFeedback
            else { finish(); return }
            let room = RoomLivePeer(roomConfig)
            self.room = room
            self.reservePlayback = reservePlayback
            self.offersInk = lineInk
            roomAuthorized = authorized
            status = "Connecting to the Skydive room · \(microphoneSummary)"
            changed?()
            guard !closed, authorized() else { finish(); return }
            room.onFailure = { [weak self] in self?.finish() }
            room.onReady = { [weak self] in self?.capture(scope, authorized: authorized) }
            room.onObserved = { [weak self] layout in
                guard let self, !self.closed, authorized() else { self?.finish(); return }
                guard layout == self.roomDisplayLayout else {
                    if !self.sharing && !self.updatingWindow { self.beganSharing("Switching shared display") }
                    return
                }
                self.beganSharing(self.displayCanvas.map { "Sharing \($0.displays.count) screen(s) through Skydive server" }
                                  ?? "Sharing a window through Skydive server")
            }
            room.onText = { [weak self] text in
                guard let self, self.sharing, self.windowSourceAvailable,
                      self.room?.observedLayout == self.roomDisplayLayout,
                      authorized() else { return }
                self.status = "Live video · \(text)"
                self.changed?()
            }
            room.onResponseTarget = { [weak self] in self?.changed?() }
            room.onPlaybackReady = { [weak self, weak room] in
                guard let self, let room, self.sharing, !self.closed, authorized(), reservePlayback
                else { room?.mutePlayback(); return }
                do {
                    self.roomSpeaker = try RoomSpeaker()
                    self.changed?()
                } catch {
                    room.mutePlayback()
                }
            }
            room.onPlayback = { [weak self, weak room] pcm in
                guard let self, self.sharing, !self.closed, authorized() else {
                    room?.mutePlayback()
                    return
                }
                self.roomSpeaker?.play(pcm)
            }
            room.onPlaybackEnded = { [weak self] in self?.stopRoomSpeaker() }
            room.onResponseCancelled = { [weak self] in
                guard let self, !self.closed, authorized() else { self?.finish(); return }
                self.status = "Response canceled · \(self.microphoneSummary)"
                self.changed?()
            }
            room.onLineInk = { [weak self] update in
                guard let self, !self.closed, self.sharing, authorized() else { return }
                self.receiveLineInk(update)
            }
            room.onMicrophone = { [weak self] state in
                guard let self, !self.closed else { return }
                self.checkMicrophoneAuthorization()
                self.voiceAvailable = !self.microphoneRevoked
                if case .active(let epoch) = state {
                    guard let roomInput, authorized() else { self.finish(); return }
                    guard !self.microphoneRevoked else { return }
                    self.startRoomMicrophone(roomInput, epoch: epoch, authorized: authorized)
                }
                self.changed?()
            }
            armDeadline(seconds: 28)
            do { try room.start(microphone: roomInput != nil, lineInk: lineInk, playback: reservePlayback) }
            catch { finish() }
            return
        }
        guard let peer, let signal else { finish(); return }
        self.voiceAvailable = voiceAvailable && !microphoneRevoked
        self.reservePlayback = reservePlayback
        self.offersInk = offersInk || lineInk
        status = "Connecting live video · \(microphoneSummary)"
        changed?()
        guard !closed, authorized() else { finish(); return }
        peer.failed = { [weak self] in self?.finish() }
        peer.responseCancelled = { [weak self] in
            guard let self, self.sharing, authorized() else { return }
            self.status = "Response canceled · \(self.microphoneSummary)"
            self.changed?()
        }
        peer.text = { [weak self] text in
            guard let self, self.sharing, self.windowSourceAvailable, authorized() else { return }
            self.status = "Live video · \(text)"
            self.changed?()
        }
        peer.ink = { [weak self] update in
            guard let self, !self.closed, self.sharing, authorized() else { return }
            switch update {
            case .clear: self.suggestion = nil
            case .preview(let proposal, let callId):
                guard self.windowSourceAvailable else { return }
                self.suggestion = (proposal, ProcessInfo.processInfo.systemUptime + 15)
                self.peer?.stageInkFeedback(callId: callId)
            }
            self.changed?()
        }
        peer.lineInkUpdated = { [weak self] update in
            guard let self, !self.closed, self.sharing, authorized() else { return }
            self.receiveLineInk(update)
        }
        peer.ready = { [weak self] in self?.capture(scope, authorized: authorized) }

        armDeadline(seconds: 25)
        do {
            let offer = try await peer.offer(model: route.model, reserveMicrophone: voiceAvailable,
                                             reservePlayback: reservePlayback, reserveInk: offersInk,
                                             reserveInkFeedback: inkFeedback, reserveLineInk: lineInk)
            guard !closed, authorized() else { finish(); return }
            let answer = try await signal.exchange(offer, with: route)
            signal.close()
            guard !closed, authorized() else { finish(); return }
            try await peer.accept(answer)
        } catch let rejection as RealtimeSignal.Rejection {
            finish(rejection.localizedDescription)
        } catch {
            finish()
        }
    }

    func attachVerifiedWindowInk(source: LiveFrameSource, renderer: InkMetalRenderer, crop: LiveWindowCrop,
                                 anchor: InkAnchor, observation: UUID,
                                 snapshot: LiveLineInk.Snapshot, authorized: @escaping @MainActor () -> Bool,
                                 resolveTarget: @escaping @MainActor () -> LiveWindowInk.Target?) -> Bool {
        guard !closed, sharing, usesLineInk, !cancellingResponse, snapshot.response == interruptibleResponse,
              snapshot.expiresAt > ProcessInfo.processInfo.systemUptime, capturedWindowAnchor == anchor,
              stream === source, source.acceptsInkCrop(crop), authorized()
        else { return false }
        let overlay = LiveWindowInk(renderer: renderer, crop: crop, anchor: anchor, observation: observation,
                                    snapshot: snapshot) { [weak self, weak source] in
            guard let self, let source, self.stream === source, !self.closed, self.sharing,
                  source.isAdmitting, authorized() else { return nil }
            return resolveTarget()
        }
        return lineInkPresentation.attachVerifiedWindow(overlay)
    }

    @discardableResult
    func receiveLineInk(_ update: LiveLineInk.Update, windowBinding: UUID? = nil) -> Bool {
        guard !closed, sharing, usesLineInk else { return false }
        if case .snapshot = update, !windowSourceAvailable || cancellingResponse { return false }
        let presented = if let windowBinding {
            lineInkPresentation.receiveForWindow(update, binding: windowBinding)
        } else {
            lineInkPresentation.receiveForReview(update)
        }
        if presented && !lineInkNotificationPending {
            lineInkNotificationPending = true
            // Room submission can clear Ink synchronously while the capture queue is held.
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.lineInkNotificationPending = false
                if !self.closed, self.sharing { self.changed?() }
            }
        }
        return presented
    }

    func pollInkFeedback(authorized: () -> Bool) {
        guard !closed, sharing else { return }
        peer?.pollInkFeedback { windowSourceAvailable && authorized() }
    }

    private func capture(_ scope: LiveShareScope, authorized: @escaping @MainActor () -> Bool) {
        Task { @MainActor in
            guard !closed, authorized() else { finish(); return }
            do {
                switch scope {
                case .window: try await shareWindow()
                case .displays: try await shareDisplays(authorized: authorized)
                }
            } catch let unavailable as CaptureUnavailable {
                finish(authorized() ? unavailable.localizedDescription : nil)
            } catch {
                finish()
            }
        }
    }

    func updateWindowTarget(_ target: PictureTarget) {
        guard !closed, let previous = windowTarget else { return }
        guard target.window.id == previous.window.id, target.window.pid == previous.window.pid,
              target.processStartedAt == previous.processStartedAt, target.display == previous.display,
              target.scale == previous.scale, target.geometry.isTranslation(of: previous.geometry)
        else { finish(); return }
        guard previous.window != target.window else { return }
        windowTarget = target
        guard let stream else { return }
        guard roomDisplayLayout < UInt32.max else { finish(); return }
        stream.stop()
        roomDisplayLayout += 1
        if !updatingWindow { armDeadline(seconds: 5) }
        updatingWindow = true
        lineInkPresentation.reset()
        peer?.invalidateDisplayLayout()
        room?.requireLayout(roomDisplayLayout)
        suggestion = nil
    }

    typealias StartWindowCapture = @MainActor (LiveFrameSource, PictureTarget, CGFloat, Bool, () -> Bool) async throws -> Bool

    private static func startWindowCapture(_ frames: LiveFrameSource, _ target: PictureTarget, _ maximumHeight: CGFloat,
                                           _ waitForWindowFrame: Bool, _ authorized: () -> Bool) async throws -> Bool {
        try await frames.start(display: target.display, window: target.window.id, owner: target.window.pid,
                               quartzFrame: target.window.quartzFrame, geometry: target.geometry, maximumHeight: maximumHeight,
                               waitForWindowFrame: waitForWindowFrame, authorized: authorized)
    }

    private func shareWindow(start: StartWindowCapture = LiveSession.startWindowCapture) async throws {
        while !closed {
            guard let target = resolveWindow?() else { finish(); return }
            updateWindowTarget(target)
            guard !closed else { return }
            let layout = roomDisplayLayout
            let frames = LiveFrameSource()
            stream = frames
            capturedWindowAnchor = InkAnchor(window: target.window.id, pid: target.window.pid,
                                             processStartedAt: target.processStartedAt)
            let exact = {
                guard !self.closed, self.roomDisplayLayout == layout, let current = self.resolveWindow?()
                else { return false }
                guard current.window == target.window && current.geometry == target.geometry else {
                    // A second lookup may already see the original position again.
                    self.updateWindowTarget(current)
                    return false
                }
                return true
            }
            do {
                if try await start(frames, target, room == nil ? 1600 : RoomLivePeer.maximumHeight, layout > 1, exact) {
                    for await frame in frames.samples {
                        guard exact() else { break }
                        let sent = frames.submitIfCurrent(frame) {
                            submit(frame, layout: layout, windowSource: frames)
                        }
                        if sent, room == nil, !sharing || updatingWindow { beganSharing("Sharing live video") }
                    }
                }
            } catch is CancellationError where roomDisplayLayout != layout {
                // Revocation can reach the source before its startup task runs.
            }
            guard !closed, let current = resolveWindow?() else { finish(); return }
            updateWindowTarget(current)
            guard roomDisplayLayout != layout, await frames.stop().value else { finish(); return }
            if stream === frames { stream = nil }
        }
    }

    private func shareDisplays(authorized: @MainActor () -> Bool) async throws {
        guard let canvas = displayCanvas, let renderer = DisplayCanvasRenderer() else { finish(); return }
        let capture = DisplayCapture(canvas: canvas, continuous: true) { [weak self] in self?.finish() }
        displayCapture = capture
        guard try await capture.start(authorized: { !self.closed && authorized() }) else { finish(); return }
        var publishedGeneration: UInt64?
        for await sample in capture.samples {
            guard !closed, authorized() else { finish(); return }
            guard capture.withCurrentSample(sample) else { continue }
            let rendered = await Task.detached(priority: .userInitiated) {
                renderer.render(sample.canvas, frames: sample.frames)
            }.value
            guard !closed, authorized() else { finish(); return }
            guard let rendered else { finish(); return }
            let time = CMTimeConvertScale(sample.observedAt, timescale: 1_000_000_000, method: .default)
            guard time.isNumeric, time.value > 0,
                  sample.generation < UInt64(UInt32.max) else { continue }
            let submitted = capture.withCurrentSample(sample) {
                self.submit(.init(pixels: rendered.pixels, time: time.value), layout: UInt32(sample.generation) + 1)
            }
            guard submitted else { continue }
            if room == nil && publishedGeneration != sample.generation {
                publishedGeneration = sample.generation
                beganSharing("Sharing \(sample.canvas.displays.count) screen(s)")
            }
        }
        finish()
    }

    private func submit(_ frame: LiveFrameSource.Frame, layout: UInt32 = 1, windowSource: LiveFrameSource? = nil) -> Bool {
        if let room { return room.submit(frame, layout: layout, windowSource: windowSource) }
        return peer?.submit(frame.pixels, at: frame.time) == true
    }

    func focusDisplay(_ display: UInt32) {
        guard !closed, let current = displayCanvas, current.primary != display,
              let updated = DisplayCanvas(displays: current.displays, primary: display)
        else { return }
        if let displayCapture {
            guard roomDisplayLayout < UInt32.max, displayCapture.changeLayout(updated) else { finish(); return }
            if room != nil { roomDisplayLayout += 1 }
        }
        displayCanvas = updated
        lineInkPresentation.reset()
        peer?.invalidateDisplayLayout()
        room?.requireLayout(roomDisplayLayout)
        suggestion = nil
        if sharing && !cancellingResponse { status = "Switching shared display" }
    }

    private func beganSharing(_ title: String) {
        guard stream?.isAdmitting != false else { finish(); return }
        updatingWindow = false
        if !sharing, reservePlayback, let peer, !peer.startVoice() { finish(); return }
        sharing = true
        peer?.allowInk(true)
        clearDeadline()
        if !cancellingResponse {
            status = "\(title) · \(microphoneSummary)"
        }
        changed?()
    }

    func muteVoice() {
        guard sharing, !closed else { return }
        if let room { room.mutePlayback() }
        else if peer?.muteVoice() == true { changed?() }
    }

    private func stopRoomSpeaker() {
        guard let roomSpeaker else { return }
        self.roomSpeaker = nil
        roomSpeaker.stop()
        if !closed { changed?() }
    }

    func setMicrophone(_ enabled: Bool) {
        checkMicrophoneAuthorization()
        guard !closed, !microphoneRevoked else { return }
        if let room {
            guard canToggleMicrophone, roomAuthorized?() == true
            else { return }
            if !enabled {
                stopRoomMicrophone()
                status = "Sharing live video · Mic off"
            }
            room.setMicrophone(enabled)
            return
        }
        guard let peer, voiceAvailable, sharing, !closed, !cancellingResponse, listening != enabled else { return }
        let changedState = peer.setMicrophone(enabled)
        guard !closed else { return }
        listening = changedState && enabled
        status = changedState ? (enabled ? "Sharing live video and microphone" : "Sharing live video · Mic off")
            : "Live video · microphone unavailable"
        changed?()
    }

    func checkMicrophoneAuthorization() {
        guard !closed, !microphoneRevoked,
              AVCaptureDevice.authorizationStatus(for: .audio) != .authorized else { return }
        microphoneRevoked = true
        voiceAvailable = false
        stopRoomMicrophone()
        peer?.revokeMicrophone()
        room?.revokeMicrophone()
        if !closed, sharing { status = "Sharing live video · \(microphoneSummary)" }
    }

    private func startRoomMicrophone(_ device: AVCaptureDevice, epoch: UInt32,
                                     authorized: @escaping @MainActor () -> Bool) {
        guard roomMic == nil, roomMicStop == nil, let room else { finish(); return }
        let microphone = RoomMicrophone(device: device)
        roomMic = microphone
        lastRoomAudio = ProcessInfo.processInfo.systemUptime
        microphone.start()
        roomMicDeadline = Task { @MainActor [weak self, weak microphone] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
                guard let self, let microphone, self.roomMic === microphone else { return }
                if ProcessInfo.processInfo.systemUptime - self.lastRoomAudio >= 2 {
                    self.microphoneEnded()
                    return
                }
            }
        }
        Task { @MainActor [weak self, weak room] in
            for await packet in microphone.packets {
                guard let self, let room, self.roomMic === microphone,
                      room.microphone == .active(epoch), !self.closed else { return }
                guard authorized() else {
                    self.finish()
                    return
                }
                self.checkMicrophoneAuthorization()
                guard !self.microphoneRevoked else { self.changed?(); return }
                guard packet.isFresh else { continue }
                self.lastRoomAudio = ProcessInfo.processInfo.systemUptime
                room.submitAudio(packet, epoch: epoch)
                if !self.listening {
                    self.listening = true
                    self.status = "Sharing live video and microphone"
                    self.changed?()
                }
            }
            guard let self, self.roomMic === microphone else { return }
            self.microphoneEnded()
        }
    }

    private func microphoneEnded() {
        guard roomAuthorized?() == true else { finish(); return }
        setMicrophone(false)
        changed?()
    }

    private func stopRoomMicrophone() {
        roomMicDeadline?.cancel()
        roomMicDeadline = nil
        listening = false
        guard let roomMic else { return }
        self.roomMic = nil
        let stop = roomMic.close()
        roomMicStop = stop
        Task { @MainActor [weak self] in
            await stop.value
            guard let self else { return }
            self.roomMicStop = nil
            if !self.closed { self.changed?() }
        }
    }

    func cancelResponse(_ expected: String, authorized: () -> Bool) {
        guard !closed, interruptibleResponse == expected else { return }
        if let room {
            guard authorized() else { return }
            stopRoomMicrophone()
            if room.cancelResponse(expected), !closed {
                lineInkPresentation.reset()
                status = "Canceling response… · \(microphoneSummary)"
                changed?()
            }
            return
        }
        guard let peer else { return }
        let sent = peer.cancelResponse(expected, authorized: authorized)
        guard !closed else { return }
        if sent {
            listening = false
            suggestion = nil
            lineInkPresentation.reset()
            status = "Canceling response… · \(microphoneSummary)"
        } else if listening && !peer.microphoneRunning {
            listening = false
            status = "Live video · Mic off"
        }
        changed?()
    }

    @discardableResult
    func close() -> Task<Bool, Never> {
        if let shutdown { return shutdown }
        closed = true
        sharing = false
        suggestion = nil
        lineInkPresentation.reset()
        listening = false
        clearDeadline()
        stopRoomSpeaker()
        stopRoomMicrophone()
        let roomMicStopped = roomMicStop
        let audioStopped = peer?.close() ?? true
        signal?.close()
        let roomStop = room?.close()
        room = nil
        let windowStop = stream?.stop()
        stream = nil
        capturedWindowAnchor = nil
        windowTarget = nil
        resolveWindow = nil
        updatingWindow = false
        let screensStop = displayCapture?.stopAndWait()
        displayCapture = nil
        displayCanvas = nil
        let shutdown = Task { @MainActor in
            let windowStopped = await windowStop?.value ?? true
            let screensStopped = await screensStop?.value ?? true
            let roomStopped = await roomStop?.value ?? true
            await roomMicStopped?.value
            return audioStopped && windowStopped && screensStopped && roomStopped
        }
        self.shutdown = shutdown
        return shutdown
    }

    private func finish(_ message: String? = nil) {
        guard !closed else { return }
        close()
        stopped?(message)
    }

    private func armDeadline(seconds: Int) {
        clearDeadline()
        let timer = DispatchWorkItem { [weak self] in self?.finish() }
        timeout = timer
        DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(seconds), execute: timer)
    }

    private func clearDeadline() {
        timeout?.cancel()
        timeout = nil
    }

    #if SKYDIVE_TEST
    init(fixturePeer: LivePeer, source: LiveFrameSource? = nil, anchor: InkAnchor? = nil,
         target: PictureTarget? = nil) {
        signal = nil
        roomConfig = nil
        peer = fixturePeer
        stream = source
        capturedWindowAnchor = anchor
        windowTarget = target
        usesLineInk = true
        sharing = source != nil
    }

    var nativeInkWindowForTest: NSPanel? { lineInkPresentation.nativeWindowForTest }

    func shareWindowForTest(resolve: @escaping @MainActor () -> PictureTarget?, start: StartWindowCapture) async throws {
        windowTarget = resolve()
        resolveWindow = resolve
        try await shareWindow(start: start)
    }
    #endif
}
#endif
