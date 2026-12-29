import AppKit
import MetalKit
#if SKYDIVE_TEST
import Darwin

@MainActor
func ownedInkAnchor(for window: NSWindow) -> InkAnchor? {
    let pid = getpid()
    var process = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.size)
    guard let id = UInt32(exactly: window.windowNumber), id != 0,
          proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &process, size) == size
    else { return nil }
    let launch = Date(timeIntervalSince1970: Double(process.pbi_start_tvsec)
                      + Double(process.pbi_start_tvusec) / 1_000_000)
    return InkAnchor(window: id, pid: pid, processStartedAt: launch)
}
#endif

@MainActor
final class InkBoard {
    private let renderer: InkMetalRenderer
    private(set) var document = InkDocument()
    private var panels: [InkDocument.Slot: InkPanel] = [:]

    init?() {
        guard let device = MTLCreateSystemDefaultDevice(), let renderer = InkMetalRenderer(device: device)
        else { return nil }
        self.renderer = renderer
    }

    func commit(_ annotation: InkAnnotation, on surface: InkSurface) -> Bool {
        document.commit(annotation, on: surface)
    }

    func show(_ slot: InkDocument.Slot, frame: CGRect, drawing: InkDrawing, avoiding bar: CGRect?) {
        let panel = panels[slot] ?? InkPanel(renderer: renderer)
        panels[slot] = panel
        panel.show(inside: frame, drawing: drawing, avoiding: bar)
    }

    func hide(_ slot: InkDocument.Slot) { panels[slot]?.hide() }
    func hideAll() { for panel in panels.values { panel.hide() } }
    func hide(overlapping bar: CGRect) { for panel in panels.values { panel.hide(overlapping: bar) } }

    func remove(_ slot: InkDocument.Slot) {
        document.remove(slot)
        panels.removeValue(forKey: slot)?.hide()
    }

    func clear() {
        hideAll()
        panels.removeAll()
        document.clear()
    }

    func suggestionWindow(_ suggestion: LiveInkSuggestion) -> NSPanel {
        let bounds = CGRect(x: 0, y: 0, width: 350, height: 245)
        let panel = NSPanel(contentRect: bounds, styleMask: [.titled, .closable, .nonactivatingPanel],
                            backing: .buffered, defer: false)
        panel.title = "Live Ink suggestion"
        panel.isReleasedWhenClosed = false
        panel.hidesOnDeactivate = false
        panel.sharingType = .none
        let content = NSView(frame: bounds)
        panel.contentView = content
        let notice = NSTextField(labelWithString: "Model observation unverified")
        notice.textColor = .secondaryLabelColor
        notice.frame = CGRect(x: 14, y: 214, width: 322, height: 20)
        content.addSubview(notice)
        let canvas = InkCanvas(renderer: renderer)
        canvas.frame = CGRect(x: 14, y: 58, width: 322, height: 150)
        canvas.clearColor = MTLClearColorMake(0.13, 0.12, 0.19, 1)
        let arrow = suggestion.draw(in: canvas.bounds.insetBy(dx: 9, dy: 9))
        canvas.vertices = InkMesh.vertices(for: InkDrawing(arrow: .init(start: arrow.from, end: arrow.to)))
        canvas.setAccessibilityLabel("Suggested arrow")
        content.addSubview(canvas)
        let label = NSTextField(wrappingLabelWithString: suggestion.label)
        label.maximumNumberOfLines = 2
        label.lineBreakMode = .byTruncatingTail
        label.frame = CGRect(x: 14, y: 12, width: 322, height: 36)
        content.addSubview(label)
        return panel
    }

    func lineReview() -> LineInkReview { LineInkReview(renderer: renderer) }

    #if SKYDIVE_DESKTOP_TEST
    func nativePanelForTest(_ slot: InkDocument.Slot) -> NSPanel? { panels[slot]?.nativePanelForTest }
    #endif
}

@MainActor
final class LineInkReview {
    let panel: NSPanel
    private let canvas: InkCanvas
    private let label = NSTextField(wrappingLabelWithString: "")
    private let notice = NSTextField(labelWithString: "")
    private(set) var snapshot: LiveLineInk.Snapshot?

    init(renderer: InkMetalRenderer) {
        let bounds = CGRect(x: 0, y: 0, width: 350, height: 245)
        panel = NSPanel(contentRect: bounds, styleMask: [.titled, .closable, .nonactivatingPanel],
                        backing: .buffered, defer: false)
        panel.title = "Live Ink preview"
        panel.isReleasedWhenClosed = false
        panel.hidesOnDeactivate = false
        panel.sharingType = .none
        let content = NSView(frame: bounds)
        panel.contentView = content
        notice.stringValue = "Waiting for Ink · Observation unverified"
        notice.textColor = .secondaryLabelColor
        notice.frame = CGRect(x: 14, y: 214, width: 322, height: 20)
        content.addSubview(notice)
        canvas = InkCanvas(renderer: renderer)
        canvas.frame = CGRect(x: 14, y: 14, width: 322, height: 188)
        canvas.clearColor = MTLClearColorMake(0.13, 0.12, 0.19, 1)
        canvas.setAccessibilityLabel("Live Ink preview drawing")
        canvas.isHidden = true
        content.addSubview(canvas)
        label.maximumNumberOfLines = 2
        label.lineBreakMode = .byTruncatingTail
        label.textColor = .white
        label.isHidden = true
        canvas.addSubview(label)
    }

    func show(_ next: LiveLineInk.Snapshot?) {
        guard snapshot != next else { return }
        snapshot = next
        guard let next else {
            notice.stringValue = "Waiting for Ink · Observation unverified"
            canvas.isHidden = true
            canvas.vertices = []
            label.isHidden = true
            label.stringValue = ""
            return
        }
        notice.stringValue = next.completed ? "Complete preview · Observation unverified" : "Drawing preview · Observation unverified"
        let bounds = canvas.bounds.insetBy(dx: 9, dy: 9)
        let mapped = next.drawing.mapped {
            CGPoint(x: bounds.minX + $0.x * bounds.width, y: bounds.minY + (1 - $0.y) * bounds.height)
        }
        canvas.vertices = InkMesh.vertices(for: mapped)
        label.isHidden = mapped.label == nil
        if let text = mapped.label {
            label.stringValue = text.text
            let width: CGFloat = 122
            let height: CGFloat = 32
            label.frame = CGRect(x: min(max(bounds.minX, text.at.x), bounds.maxX - width),
                                 y: min(max(bounds.minY, text.at.y - height), bounds.maxY - height),
                                 width: width, height: height)
        }
        canvas.isHidden = false
        if panel.isVisible { canvas.draw() }
        canvas.setNeedsDisplay(canvas.bounds)
    }
}

@MainActor
final class LiveInkPresentation {
    private var review: LiveLineInk.Snapshot?
    private var window: LiveWindowInk?
    private var usedWindowBindings: [UUID: String] = [:]

    func reviewSnapshot(at now: TimeInterval) -> LiveLineInk.Snapshot? {
        guard let review, now < review.expiresAt else { return nil }
        return review
    }

    @discardableResult
    func receiveForReview(_ update: LiveLineInk.Update) -> Bool {
        if window?.retired == true { window = nil }
        guard window == nil else { return false }
        switch update {
        case .clear:
            guard review != nil else { return false }
            review = nil
        case .snapshot(let snapshot):
            guard !usedWindowBindings.values.contains(snapshot.response) else { return false }
            review = snapshot
        }
        return true
    }

    func attachVerifiedWindow(_ overlay: LiveWindowInk) -> Bool {
        guard usedWindowBindings.count < 512, usedWindowBindings[overlay.observation] == nil,
              !usedWindowBindings.values.contains(overlay.response)
        else { return false }
        usedWindowBindings[overlay.observation] = overlay.response
        reset()
        window = overlay
        return true
    }

    @discardableResult
    func receiveForWindow(_ update: LiveLineInk.Update, binding: UUID) -> Bool {
        guard let window, window.observation == binding else { return false }
        switch update {
        case .clear:
            window.retire()
            self.window = nil
            return true
        case .snapshot(let snapshot):
            return window.update(snapshot, from: binding)
        }
    }

    func reset() {
        let previous = window
        window = nil
        review = nil
        previous?.retire()
    }

    #if SKYDIVE_TEST
    var nativeWindowForTest: NSPanel? { window?.nativePanelForTest }
    #endif
}

@MainActor
final class LiveWindowInk {
    struct Target {
        let anchor: InkAnchor
        let observation: UUID
        let frame: CGRect
        let approvedArea: CGRect
        let captureExcluded: Bool
        var avoiding: CGRect? = nil
    }

    private let overlay: InkPanel
    private let crop: LiveWindowCrop
    private let anchor: InkAnchor
    fileprivate let observation: UUID
    fileprivate let response: String
    private let expiresAt: TimeInterval
    private let resolveTarget: () -> Target?
    private var latest: LiveLineInk.Snapshot?
    private var tracking: Task<Void, Never>?
    private(set) var retired = false

    init(renderer: InkMetalRenderer, crop: LiveWindowCrop, anchor: InkAnchor,
         observation: UUID, snapshot: LiveLineInk.Snapshot, resolveTarget: @escaping () -> Target?) {
        overlay = InkPanel(renderer: renderer)
        self.crop = crop
        self.anchor = anchor
        self.observation = observation
        response = snapshot.response
        expiresAt = snapshot.expiresAt
        self.resolveTarget = resolveTarget
    }

    deinit {
        tracking?.cancel()
        Task { @MainActor [overlay] in overlay.hide() }
    }

    @discardableResult
    func update(_ snapshot: LiveLineInk.Snapshot?, from source: UUID) -> Bool {
        guard source == observation, !retired else { return false }
        guard let snapshot else { retire(); return false }
        guard snapshot.response == response, snapshot.expiresAt == expiresAt else { return false }
        latest = snapshot
        let shown = refresh()
        if !retired, tracking == nil {
            tracking = Task { @MainActor [weak self, expiresAt] in
                while !Task.isCancelled {
                    let remaining = max(0, expiresAt - ProcessInfo.processInfo.systemUptime)
                    do { try await Task.sleep(for: .seconds(min(0.075, remaining))) }
                    catch { return }
                    guard let self else { return }
                    _ = self.refresh()
                }
            }
        }
        return shown
    }

    private func refresh() -> Bool {
        guard ProcessInfo.processInfo.systemUptime < expiresAt, let latest,
              let target = resolveTarget(), !retired, target.anchor == anchor, target.observation == observation,
              target.captureExcluded, let region = crop.region(in: target.frame),
              target.approvedArea.contains(region), let drawing = crop.project(latest.drawing, in: target.frame),
              ProcessInfo.processInfo.systemUptime < expiresAt
        else { retire(); return false }
        return overlay.show(inside: region, drawing: drawing, avoiding: target.avoiding)
    }

    func retire() {
        retired = true
        tracking?.cancel()
        tracking = nil
        latest = nil
        overlay.hide()
    }

    #if SKYDIVE_TEST
    var nativePanelForTest: NSPanel { overlay.nativePanelForTest }
    #endif
}

@MainActor
final class InkPanel {
    private let panel: NSPanel
    private let canvas: InkCanvas
    private let label = NSTextField(wrappingLabelWithString: "")
    private var lastFrame: CGRect?
    private var lastDrawing: InkDrawing?
    private var lastLocalDrawing: InkDrawing?

    init(renderer: InkMetalRenderer) {
        canvas = InkCanvas(renderer: renderer)
        panel = NSPanel(
            contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered, defer: false
        )
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.isReleasedWhenClosed = false
        panel.ignoresMouseEvents = true
        panel.sharingType = .none
        panel.hidesOnDeactivate = false
        panel.contentView = canvas
        label.textColor = .white
        label.backgroundColor = NSColor.black.withAlphaComponent(0.88)
        label.drawsBackground = true
        label.maximumNumberOfLines = 3
        label.lineBreakMode = .byWordWrapping
        label.cell?.truncatesLastVisibleLine = true
        label.setAccessibilityElement(false)
        canvas.addSubview(label)
    }

    func hide() { panel.orderOut(nil) }

    func hide(overlapping bar: CGRect) {
        if panel.isVisible, !panel.frame.intersection(bar).isEmpty { hide() }
    }

    func layoutLabel(_ marker: InkDrawing.Label, inside window: CGRect) -> CGRect {
        let bounds = window.insetBy(dx: 8, dy: 8)
        let width = min(220, bounds.width)
        label.stringValue = marker.text
        label.preferredMaxLayoutWidth = width
        let height = min(ceil(label.fittingSize.height), bounds.height)
        let x = min(max(bounds.minX, marker.at.x - width / 2), bounds.maxX - width)
        let y = min(max(bounds.minY, marker.at.y - height - 10), bounds.maxY - height)
        return CGRect(x: x, y: y, width: width, height: height)
    }

    func prepare(inside window: CGRect, drawing: InkDrawing, avoiding bar: CGRect?) -> Bool {
        let needsLayout = lastFrame != window || lastDrawing != drawing
        // Measuring a new label updates its text, even if its proposed frame is rejected.
        if needsLayout { lastDrawing = nil }
        let textFrame = needsLayout ? drawing.label.map { layoutLabel($0, inside: window) } : nil
        let frame: CGRect
        if needsLayout {
            let inkFrame = drawing.points.reduce(CGRect.null) {
                $0.union(CGRect(x: $1.x - 8, y: $1.y - 8, width: 16, height: 16))
            }
            frame = inkFrame.union(textFrame ?? .null).intersection(window)
        } else {
            frame = panel.frame
        }
        guard !frame.isEmpty, bar.map({ frame.intersection($0).isEmpty }) ?? true else { hide(); return false }
        if needsLayout {
            lastFrame = window
            lastDrawing = drawing
            let resized = panel.frame.size != frame.size
            panel.setFrame(frame, display: false)
            let local = drawing.mapped { CGPoint(x: $0.x - frame.minX, y: $0.y - frame.minY) }
            let changed = lastLocalDrawing != local
            if changed {
                lastLocalDrawing = local
                canvas.vertices = InkMesh.vertices(for: local)
            }
            label.isHidden = textFrame == nil
            if let textFrame { label.frame = textFrame.offsetBy(dx: -frame.minX, dy: -frame.minY) }
            else { label.stringValue = "" }
            if changed || resized { canvas.setNeedsDisplay(canvas.bounds) }
        }
        return true
    }

    @discardableResult
    func show(inside window: CGRect, drawing: InkDrawing, avoiding bar: CGRect?) -> Bool {
        guard prepare(inside: window, drawing: drawing, avoiding: bar) else { return false }
        if !panel.isVisible {
            panel.orderFrontRegardless()
            canvas.setNeedsDisplay(canvas.bounds)
        }
        return panel.isVisible
    }

    #if SKYDIVE_TEST || SKYDIVE_DESKTOP_TEST
    var nativePanelForTest: NSPanel { panel }
    #endif
}

final class InkMetalRenderer {
    let device: MTLDevice
    let queue: MTLCommandQueue
    private let pipeline: MTLRenderPipelineState

    init?(device: MTLDevice) {
        guard let queue = device.makeCommandQueue() else { return nil }
        let code = """
        #include <metal_stdlib>
        using namespace metal;
        vertex float4 inkPoint(uint id [[vertex_id]], constant float2* vertices [[buffer(0)]],
                               constant float2& size [[buffer(1)]]) {
            return float4(2 * vertices[id] / size - 1, 0, 1);
        }
        fragment float4 inkColor() { return float4(0.18, 0.83, 0.74, 1); }
        """
        guard let library = try? device.makeLibrary(source: code, options: nil) else { return nil }
        let descriptor = MTLRenderPipelineDescriptor()
        descriptor.vertexFunction = library.makeFunction(name: "inkPoint")
        descriptor.fragmentFunction = library.makeFunction(name: "inkColor")
        descriptor.colorAttachments[0].pixelFormat = .bgra8Unorm
        guard let pipeline = try? device.makeRenderPipelineState(descriptor: descriptor) else { return nil }
        self.device = device
        self.queue = queue
        self.pipeline = pipeline
    }

    func encode(_ vertices: [SIMD2<Float>], size: CGSize,
                command: MTLCommandBuffer, pass: MTLRenderPassDescriptor) {
        guard let encoder = command.makeRenderCommandEncoder(descriptor: pass) else { return }
        defer { encoder.endEncoding() }
        guard !vertices.isEmpty, size.width > 0, size.height > 0,
              let buffer = vertices.withUnsafeBytes({ bytes -> MTLBuffer? in
                  guard let address = bytes.baseAddress else { return nil }
                  return device.makeBuffer(bytes: address, length: bytes.count, options: .storageModeShared)
              })
        else { return }
        var viewSize = SIMD2(Float(size.width), Float(size.height))
        encoder.setRenderPipelineState(pipeline)
        encoder.setVertexBuffer(buffer, offset: 0, index: 0)
        encoder.setVertexBytes(&viewSize, length: MemoryLayout<SIMD2<Float>>.size, index: 1)
        encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: vertices.count)
    }
}

private final class InkCanvas: MTKView, MTKViewDelegate {
    private let renderer: InkMetalRenderer
    var vertices: [SIMD2<Float>] = []

    init(renderer: InkMetalRenderer) {
        self.renderer = renderer
        super.init(frame: .zero, device: renderer.device)
        layer?.isOpaque = false
        colorPixelFormat = .bgra8Unorm
        clearColor = MTLClearColorMake(0, 0, 0, 0)
        enableSetNeedsDisplay = true
        isPaused = true
        delegate = self
    }

    required init(coder: NSCoder) { fatalError("InkCanvas requires a Metal renderer.") }

    func mtkView(_ view: MTKView, drawableSizeWillChange size: CGSize) {
        setNeedsDisplay(bounds)
    }

    func draw(in view: MTKView) {
        guard let pass = currentRenderPassDescriptor, let drawable = currentDrawable,
              let command = renderer.queue.makeCommandBuffer() else { return }
        renderer.encode(vertices, size: bounds.size, command: command, pass: pass)
        command.present(drawable)
        command.commit()
    }
}
