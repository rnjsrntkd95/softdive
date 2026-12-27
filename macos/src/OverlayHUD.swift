import AppKit
import CoreGraphics

final class OverlayView: NSView {
    override var isFlipped: Bool {
        return true
    }

    var targetRect: CGRect?
    var annotations: [OverlayShape] = []

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        NSColor.clear.set()
        dirtyRect.fill()

        for shape in annotations {
            drawAnnotation(shape)
        }

        if let rect = targetRect {
            drawLiquidFocusRing(in: rect)
        }
    }

    private func drawLiquidFocusRing(in rect: CGRect) {
        let isNearlySquare = abs(rect.width - rect.height) <= 18 && max(rect.width, rect.height) <= 92
        let path: NSBezierPath
        let outerPath: NSBezierPath
        if isNearlySquare {
            let size = max(rect.width, rect.height)
            let centered = CGRect(x: rect.midX - size / 2, y: rect.midY - size / 2, width: size, height: size)
            path = NSBezierPath(ovalIn: centered)
            outerPath = NSBezierPath(ovalIn: centered.insetBy(dx: -4, dy: -4))
        } else {
            let radius = min(14, min(rect.width, rect.height) / 2)
            path = NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius)
            outerPath = NSBezierPath(roundedRect: rect.insetBy(dx: -4, dy: -4), xRadius: radius + 4, yRadius: radius + 4)
        }

        let mintGlow = NSColor(calibratedRed: 0.37, green: 0.92, blue: 0.83, alpha: 0.24)
        let mintCore = NSColor(calibratedRed: 0.18, green: 0.83, blue: 0.75, alpha: 0.92)

        // Soft outer luminous halo
        mintGlow.setStroke()
        outerPath.lineWidth = 6.0
        outerPath.stroke()

        // Translucent tint fill + crisp cyan-mint ring
        NSColor(calibratedRed: 0.37, green: 0.92, blue: 0.83, alpha: 0.08).setFill()
        path.fill()
        mintCore.setStroke()
        path.lineWidth = 2.2
        path.stroke()

        // Subtle inner white specular rim
        let innerRect = rect.insetBy(dx: 1.5, dy: 1.5)
        let innerPath: NSBezierPath
        if isNearlySquare {
            let s = max(8, max(rect.width, rect.height) - 3)
            innerPath = NSBezierPath(ovalIn: CGRect(x: rect.midX - s / 2, y: rect.midY - s / 2, width: s, height: s))
        } else {
            let ir = max(4, min(12, min(innerRect.width, innerRect.height) / 2))
            innerPath = NSBezierPath(roundedRect: innerRect, xRadius: ir, yRadius: ir)
        }
        NSColor.white.withAlphaComponent(0.75).setStroke()
        innerPath.lineWidth = 0.8
        innerPath.stroke()

        // Delicate center focus dot
        let dotRect = CGRect(x: rect.midX - 3, y: rect.midY - 3, width: 6, height: 6)
        mintCore.setFill()
        NSBezierPath(ovalIn: dotRect).fill()
    }

    private func colorFromHex(_ hex: String?) -> NSColor {
        let fallback = NSColor(calibratedRed: 0.18, green: 0.83, blue: 0.75, alpha: 1.0)
        guard var raw = hex?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return fallback
        }
        if raw.hasPrefix("#") {
            raw.removeFirst()
        }
        guard raw.count == 6, let val = UInt64(raw, radix: 16) else {
            return fallback
        }
        let r = CGFloat((val >> 16) & 0xFF) / 255.0
        let g = CGFloat((val >> 8) & 0xFF) / 255.0
        let b = CGFloat(val & 0xFF) / 255.0
        return NSColor(calibratedRed: r, green: g, blue: b, alpha: 1.0)
    }

    private func drawAnnotation(_ shape: OverlayShape) {
        let color = colorFromHex(shape.color)
        switch shape.kind {
        case "rect":
            guard let x = shape.x, let y = shape.y else { return }
            let w = max(12, shape.width ?? 60)
            let h = max(12, shape.height ?? 40)
            let rect = CGRect(x: x, y: y, width: w, height: h)
            let path = NSBezierPath(roundedRect: rect, xRadius: 10, yRadius: 10)
            color.withAlphaComponent(0.10).setFill()
            path.fill()
            color.withAlphaComponent(0.92).setStroke()
            path.lineWidth = 2.4
            path.stroke()

        case "circle":
            guard let x = shape.x, let y = shape.y else { return }
            let r = max(8, shape.radius ?? 36)
            let rect = CGRect(x: x - r, y: y - r, width: r * 2, height: r * 2)
            let path = NSBezierPath(ovalIn: rect)
            color.withAlphaComponent(0.10).setFill()
            path.fill()
            color.withAlphaComponent(0.92).setStroke()
            path.lineWidth = 2.4
            path.stroke()

        case "arrow":
            guard let x1 = shape.x1, let y1 = shape.y1, let x2 = shape.x2, let y2 = shape.y2 else { return }
            let p1 = CGPoint(x: x1, y: y1)
            let p2 = CGPoint(x: x2, y: y2)
            let line = NSBezierPath()
            line.move(to: p1)
            line.line(to: p2)
            line.lineWidth = 3.0
            line.lineCapStyle = .round
            color.withAlphaComponent(0.92).setStroke()
            line.stroke()

            let angle = atan2(p2.y - p1.y, p2.x - p1.x)
            let headLen: CGFloat = 13.0
            let headAngle: CGFloat = 0.45
            let head = NSBezierPath()
            head.move(to: p2)
            head.line(to: CGPoint(x: p2.x - headLen * cos(angle - headAngle), y: p2.y - headLen * sin(angle - headAngle)))
            head.line(to: CGPoint(x: p2.x - headLen * cos(angle + headAngle), y: p2.y - headLen * sin(angle + headAngle)))
            head.close()
            color.setFill()
            head.fill()

        case "polyline":
            guard let pts = shape.points, pts.count >= 2 else { return }
            let path = NSBezierPath()
            path.move(to: CGPoint(x: pts[0].x, y: pts[0].y))
            for idx in 1..<pts.count {
                path.line(to: CGPoint(x: pts[idx].x, y: pts[idx].y))
            }
            path.lineWidth = 3.0
            path.lineCapStyle = .round
            path.lineJoinStyle = .round
            color.withAlphaComponent(0.92).setStroke()
            path.stroke()

        default:
            return
        }
    }
}

final class OverlayHUD {
    private var window: NSWindow!
    private var overlayView: OverlayView!

    func setup() {
        let frame = NSScreen.screens.first?.frame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let win = NSWindow(
            contentRect: frame,
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        win.isOpaque = false
        win.backgroundColor = .clear
        win.hasShadow = false
        win.ignoresMouseEvents = true
        win.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.floatingWindow)) + 2)
        win.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        win.isReleasedWhenClosed = false

        let view = OverlayView(frame: NSRect(origin: .zero, size: frame.size))
        view.autoresizingMask = [.width, .height]
        win.contentView = view
        win.orderFrontRegardless()

        self.window = win
        self.overlayView = view
    }

    func updateScreenFrame() {
        guard let screen = NSScreen.screens.first, let win = window else { return }
        win.setFrame(screen.frame, display: true)
    }

    func showTarget(x: Double, y: Double, width: Double, height: Double) {
        DispatchQueue.main.async {
            let w = max(34, width)
            let h = max(34, height)
            self.overlayView.targetRect = CGRect(x: x - w / 2, y: y - h / 2, width: w, height: h)
            self.overlayView.needsDisplay = true
        }
    }

    func showAnnotations(_ shapes: [OverlayShape]) {
        DispatchQueue.main.async {
            self.overlayView.annotations = shapes
            self.overlayView.needsDisplay = true
        }
    }

    func clearTarget() {
        DispatchQueue.main.async {
            self.overlayView.targetRect = nil
            self.overlayView.annotations = []
            self.overlayView.needsDisplay = true
        }
    }
}
