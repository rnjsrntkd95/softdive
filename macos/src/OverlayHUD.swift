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
        let mintCore = NSColor(calibratedRed: 0.18, green: 0.83, blue: 0.75, alpha: 0.95)
        let darkContrast = NSColor.black.withAlphaComponent(0.32)

        // Soft outer luminous halo
        mintGlow.setStroke()
        outerPath.lineWidth = 6.0
        outerPath.stroke()

        // Translucent tint fill + dark contrast backing stroke (legible on pure white UIs)
        NSColor(calibratedRed: 0.37, green: 0.92, blue: 0.83, alpha: 0.08).setFill()
        path.fill()
        darkContrast.setStroke()
        path.lineWidth = 4.0
        path.stroke()

        // Crisp cyan-mint ring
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

        // Delicate center focus dot (skip on small targets so icons/text stay readable)
        if min(rect.width, rect.height) >= 48 {
            let dotRect = CGRect(x: rect.midX - 3, y: rect.midY - 3, width: 6, height: 6)
            darkContrast.setStroke()
            let dotPath = NSBezierPath(ovalIn: dotRect)
            dotPath.lineWidth = 1.4
            dotPath.stroke()
            mintCore.setFill()
            dotPath.fill()
        }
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
        let darkContrast = NSColor.black.withAlphaComponent(0.32)
        switch shape.kind {
        case "rect":
            guard let x = shape.x, let y = shape.y else { return }
            let w = max(12, shape.width ?? 60)
            let h = max(12, shape.height ?? 40)
            let rect = CGRect(x: x, y: y, width: w, height: h)
            let path = NSBezierPath(roundedRect: rect, xRadius: 10, yRadius: 10)
            color.withAlphaComponent(0.10).setFill()
            path.fill()
            darkContrast.setStroke()
            path.lineWidth = 4.2
            path.stroke()
            color.withAlphaComponent(0.95).setStroke()
            path.lineWidth = 2.4
            path.stroke()

        case "circle":
            guard let x = shape.x, let y = shape.y else { return }
            let r = max(8, shape.radius ?? 36)
            let rect = CGRect(x: x - r, y: y - r, width: r * 2, height: r * 2)
            let path = NSBezierPath(ovalIn: rect)
            color.withAlphaComponent(0.10).setFill()
            path.fill()
            darkContrast.setStroke()
            path.lineWidth = 4.2
            path.stroke()
            color.withAlphaComponent(0.95).setStroke()
            path.lineWidth = 2.4
            path.stroke()

        case "arrow":
            guard let x1 = shape.x1, let y1 = shape.y1, let x2 = shape.x2, let y2 = shape.y2 else { return }
            let p1 = CGPoint(x: x1, y: y1)
            let p2 = CGPoint(x: x2, y: y2)
            let line = NSBezierPath()
            line.move(to: p1)
            line.line(to: p2)
            line.lineCapStyle = .round
            darkContrast.setStroke()
            line.lineWidth = 4.8
            line.stroke()
            color.withAlphaComponent(0.95).setStroke()
            line.lineWidth = 3.0
            line.stroke()

            let angle = atan2(p2.y - p1.y, p2.x - p1.x)
            let headLen: CGFloat = 13.0
            let headAngle: CGFloat = 0.45
            let head = NSBezierPath()
            head.move(to: p2)
            head.line(to: CGPoint(x: p2.x - headLen * cos(angle - headAngle), y: p2.y - headLen * sin(angle - headAngle)))
            head.line(to: CGPoint(x: p2.x - headLen * cos(angle + headAngle), y: p2.y - headLen * sin(angle + headAngle)))
            head.close()
            darkContrast.setStroke()
            head.lineWidth = 1.6
            head.stroke()
            color.setFill()
            head.fill()

        case "polyline":
            guard let pts = shape.points, pts.count >= 2 else { return }
            let path = NSBezierPath()
            path.move(to: CGPoint(x: pts[0].x, y: pts[0].y))
            for idx in 1..<pts.count {
                path.line(to: CGPoint(x: pts[idx].x, y: pts[idx].y))
            }
            path.lineCapStyle = .round
            path.lineJoinStyle = .round
            darkContrast.setStroke()
            path.lineWidth = 4.8
            path.stroke()
            color.withAlphaComponent(0.95).setStroke()
            path.lineWidth = 3.0
            path.stroke()

        default:
            return
        }

        if let rawLabel = shape.label?.trimmingCharacters(in: .whitespacesAndNewlines), !rawLabel.isEmpty {
            let anchor: CGPoint
            switch shape.kind {
            case "rect":
                let x = shape.x ?? 0
                let y = shape.y ?? 0
                let w = max(12, shape.width ?? 60)
                anchor = CGPoint(x: x + w / 2, y: max(18, y - 24))
            case "circle":
                let x = shape.x ?? 0
                let y = shape.y ?? 0
                let r = max(8, shape.radius ?? 36)
                anchor = CGPoint(x: x, y: max(18, y - r - 24))
            case "arrow":
                let x1 = shape.x1 ?? 0
                let y1 = shape.y1 ?? 0
                anchor = CGPoint(x: x1, y: max(18, y1 - 22))
            case "polyline":
                let first = shape.points?.first ?? Point2D(x: 0, y: 0)
                anchor = CGPoint(x: first.x, y: max(18, first.y - 22))
            default:
                return
            }
            drawLabelPill(text: rawLabel, centeredAt: anchor, accent: color)
        }
    }

    private func drawLabelPill(text: String, centeredAt anchor: CGPoint, accent: NSColor) {
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 12.5, weight: .semibold),
            .foregroundColor: NSColor.white
        ]
        let nsText = text as NSString
        let size = nsText.size(withAttributes: attrs)
        let padX: CGFloat = 10
        let padY: CGFloat = 5
        let pillW = ceil(size.width) + padX * 2
        let pillH = ceil(size.height) + padY * 2
        let pillRect = CGRect(
            x: max(6, min(bounds.width - pillW - 6, anchor.x - pillW / 2)),
            y: max(6, min(bounds.height - pillH - 6, anchor.y - pillH / 2)),
            width: pillW,
            height: pillH
        )
        let pillPath = NSBezierPath(roundedRect: pillRect, xRadius: pillH / 2, yRadius: pillH / 2)
        NSColor(calibratedRed: 0.06, green: 0.09, blue: 0.16, alpha: 0.88).setFill()
        pillPath.fill()
        accent.withAlphaComponent(0.75).setStroke()
        pillPath.lineWidth = 1.25
        pillPath.stroke()
        nsText.draw(
            at: CGPoint(x: pillRect.minX + padX, y: pillRect.minY + padY),
            withAttributes: attrs
        )
    }
}

final class OverlayHUD {
    private var window: NSWindow!
    private var overlayView: OverlayView!

    private func unionScreensFrame() -> NSRect {
        let screens = NSScreen.screens
        guard let first = screens.first else {
            return NSRect(x: 0, y: 0, width: 1440, height: 900)
        }
        return screens.dropFirst().reduce(first.frame) { acc, screen in
            acc.union(screen.frame)
        }
    }

    func setup() {
        let frame = unionScreensFrame()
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
        guard let win = window else { return }
        win.setFrame(unionScreensFrame(), display: true)
    }

    private func toViewPoint(cgX: Double, cgY: Double) -> CGPoint {
        let union = unionScreensFrame()
        let mainHeight = NSScreen.screens.first?.frame.height ?? union.height
        return CGPoint(
            x: cgX - Double(union.minX),
            y: cgY + Double(union.maxY - mainHeight)
        )
    }

    func showTarget(x: Double, y: Double, width: Double, height: Double) {
        DispatchQueue.main.async {
            let pt = self.toViewPoint(cgX: x, cgY: y)
            let w = max(34, width)
            let h = max(34, height)
            self.overlayView.targetRect = CGRect(x: Double(pt.x) - w / 2, y: Double(pt.y) - h / 2, width: w, height: h)
            self.overlayView.needsDisplay = true
        }
    }

    func showAnnotations(_ shapes: [OverlayShape]) {
        DispatchQueue.main.async {
            let mapped = shapes.map { s -> OverlayShape in
                let pXY = (s.x != nil && s.y != nil) ? self.toViewPoint(cgX: s.x!, cgY: s.y!) : nil
                let p1 = (s.x1 != nil && s.y1 != nil) ? self.toViewPoint(cgX: s.x1!, cgY: s.y1!) : nil
                let p2 = (s.x2 != nil && s.y2 != nil) ? self.toViewPoint(cgX: s.x2!, cgY: s.y2!) : nil
                let pts = s.points?.map { pt -> Point2D in
                    let vp = self.toViewPoint(cgX: pt.x, cgY: pt.y)
                    return Point2D(x: Double(vp.x), y: Double(vp.y))
                }
                return OverlayShape(
                    kind: s.kind,
                    x: pXY.map { Double($0.x) } ?? s.x,
                    y: pXY.map { Double($0.y) } ?? s.y,
                    width: s.width,
                    height: s.height,
                    radius: s.radius,
                    x1: p1.map { Double($0.x) } ?? s.x1,
                    y1: p1.map { Double($0.y) } ?? s.y1,
                    x2: p2.map { Double($0.x) } ?? s.x2,
                    y2: p2.map { Double($0.y) } ?? s.y2,
                    points: pts,
                    label: s.label,
                    color: s.color
                )
            }
            self.overlayView.annotations = mapped
            self.overlayView.needsDisplay = true
        }
    }

    func clearClickTarget() {
        DispatchQueue.main.async {
            self.overlayView.targetRect = nil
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
