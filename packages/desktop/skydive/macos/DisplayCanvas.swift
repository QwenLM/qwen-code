import CoreGraphics
import Foundation

struct DisplayCanvas: Equatable, Sendable {
    struct Display: Equatable, Sendable {
        let id: UInt32
        let frame: CGRect
        let scale: CGFloat
        let rotation: Double
    }

    struct Tile: Equatable, Sendable {
        let display: Display
        // Canvas rectangles are in top-left-origin pixels.
        let pixels: CGRect
    }

    let size = CGSize(width: 1600, height: 900)
    let displays: [Display]
    let tiles: [Tile]

    var primary: UInt32 { tiles[0].display.id }

    init?(displays: [Display], primary: UInt32) {
        guard let focus = displays.first(where: { $0.id == primary }),
              Set(displays.map(\.id)).count == displays.count,
              displays.allSatisfy({
                  $0.frame.minX.isFinite && $0.frame.minY.isFinite &&
                  $0.frame.width.isFinite && $0.frame.height.isFinite &&
                  $0.frame.width > 0 && $0.frame.height > 0 &&
                  $0.scale.isFinite && $0.scale > 0 && $0.rotation.isFinite
              })
        else { return nil }

        let others = displays.filter { $0.id != primary }.sorted { $0.id < $1.id }
        let sidebar: CGFloat = others.isEmpty ? 0 : 336
        let main = CGRect(x: 8, y: 8, width: size.width - sidebar - 16, height: size.height - 16)
        var tiles = [Tile(display: focus, pixels: Self.fit(focus.frame.size, inside: main))]
        let row = floor((size.height - 8) / CGFloat(max(1, others.count)))
        for (index, display) in others.enumerated() {
            let slot = CGRect(x: size.width - sidebar, y: 8 + row * CGFloat(index),
                              width: sidebar - 8, height: row - 8)
            guard slot.height >= 2 else { return nil }
            tiles.append(Tile(display: display, pixels: Self.fit(display.frame.size, inside: slot)))
        }
        guard tiles.allSatisfy({ $0.pixels.width >= 2 && $0.pixels.height >= 2 }) else { return nil }
        self.displays = displays.sorted { $0.id < $1.id }
        self.tiles = tiles
    }

    func captureSize(for display: Display) -> CGSize {
        let limit = min(1, sqrt(4.0 / Double(displays.count)))
        let scale = min(display.scale, limit * size.width / display.frame.width, limit * size.height / display.frame.height)
        return CGSize(width: max(2, floor(display.frame.width * scale)),
                      height: max(2, floor(display.frame.height * scale)))
    }

    func display(at point: CGPoint) -> UInt32? {
        tiles.first { $0.pixels.contains(point) }?.display.id
    }

    func desktopPoint(at point: CGPoint) -> CGPoint? {
        guard let primary = tiles.first, primary.pixels.contains(point) else { return nil }
        let frame = primary.display.frame
        let x = (floor(point.x - primary.pixels.minX) + 0.5) / primary.pixels.width
        let y = (floor(point.y - primary.pixels.minY) + 0.5) / primary.pixels.height
        return CGPoint(x: frame.minX + x * frame.width, y: frame.maxY - y * frame.height)
    }

    private static func fit(_ source: CGSize, inside slot: CGRect) -> CGRect {
        let scale = min(slot.width / source.width, slot.height / source.height)
        let width = floor(source.width * scale)
        let height = floor(source.height * scale)
        return CGRect(x: floor(slot.midX - width / 2), y: floor(slot.midY - height / 2),
                      width: width, height: height)
    }
}

struct LiveDisplayCursor {
    private(set) var leftSharedDisplays = false

    mutating func admits(_ pointer: UInt32?, shared: DisplayCanvas,
                         current: @autoclosure () -> DisplayCanvas?) -> Bool {
        guard !leftSharedDisplays, let pointer, current()?.displays == shared.displays else { return false }
        if shared.displays.contains(where: { $0.id == pointer }) { return true }
        leftSharedDisplays = true
        return false
    }
}
