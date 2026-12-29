import CoreGraphics
import Foundation

enum DockPosition: Int, CaseIterable {
    case left, center, right

    init?(controlCommand: String) {
        switch controlCommand {
        case "dock-left": self = .left
        case "dock-center": self = .center
        case "dock-right": self = .right
        default: return nil
        }
    }
}

struct PanelPlacement {
    let left: CGFloat
    let center: CGFloat
    let right: CGFloat
    let y: CGFloat

    init(workArea: CGRect, window: CGRect?, panel: CGSize, margin: CGFloat = 8) {
        let visible = window?.intersection(workArea) ?? workArea
        let anchor = visible.isNull || visible.width < panel.width + margin * 2
            ? workArea : visible
        left = anchor.minX + margin
        right = max(left, anchor.maxX - panel.width - margin)
        center = (left + right) / 2
        let top = visible.isNull ? workArea.maxY : visible.maxY
        let outside = top + margin
        let proposed = outside + panel.height <= workArea.maxY ? outside : top - panel.height - margin
        y = max(workArea.minY, min(proposed, workArea.maxY - panel.height))
    }

    func x(at position: DockPosition) -> CGFloat {
        switch position {
        case .left: return left
        case .center: return center
        case .right: return right
        }
    }

    func nearest(_ x: CGFloat, preserving current: DockPosition) -> DockPosition {
        DockPosition.allCases.reduce(current) { best, candidate in
            abs(self.x(at: candidate) - x) < abs(self.x(at: best) - x) ? candidate : best
        }
    }
}

struct HorizontalDrag {
    let pointerX: CGFloat
    let origin: CGPoint
    let placement: PanelPlacement
    private var releasedSince: TimeInterval?

    init(pointerX: CGFloat, origin: CGPoint, placement: PanelPlacement) {
        self.pointerX = pointerX
        self.origin = origin
        self.placement = placement
    }

    func preview(at x: CGFloat) -> CGPoint {
        CGPoint(x: min(placement.right, max(placement.left, origin.x + x - pointerX)), y: origin.y)
    }

    mutating func lostRelease(buttonDown: Bool, at now: TimeInterval) -> Bool {
        if buttonDown {
            releasedSince = nil
            return false
        }
        let since = releasedSince ?? now
        releasedSince = since
        return now - since >= 0.15
    }
}

struct TargetIdentity: Equatable {
    let display: UInt32
    let window: UInt32?
    let pid: Int32?
}

struct TargetStability {
    private(set) var current: TargetIdentity?
    private var pending: TargetIdentity?
    private var pendingSince: TimeInterval = 0

    mutating func accept(_ candidate: TargetIdentity?, at now: TimeInterval, canMove: Bool) -> Bool {
        guard let candidate else {
            pending = nil
            return false
        }
        if candidate == current {
            pending = nil
            return canMove
        }
        if candidate != pending {
            pending = candidate
            pendingSince = now
        }
        guard canMove, current == nil || now - pendingSince >= 0.15 else { return false }
        current = candidate
        pending = nil
        return true
    }
}
