import AppKit
import CoreGraphics

final class OverlayView: NSView {
    override var isFlipped: Bool {
        return true
    }

    var targetRect: CGRect?
    var targetIntent: String = ""
    var targetModel: String = ""
    var targetStep: Int = 0
    var annotations: [OverlayShape] = []
    var statusText: String?
    var statusAccent: NSColor = NSColor(calibratedRed: 0.08, green: 0.72, blue: 0.65, alpha: 1.0)

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        NSColor.clear.set()
        dirtyRect.fill()

        for shape in annotations {
            drawAnnotation(shape)
        }

        if let rect = targetRect {
            let isNeon = targetModel.lowercased().contains("neon")
            let accent = isNeon
                ? NSColor(calibratedRed: 0.45, green: 0.36, blue: 0.96, alpha: 1.0)
                : NSColor(calibratedRed: 0.08, green: 0.72, blue: 0.65, alpha: 1.0)

            // Outer soft glow
            let outer = rect.insetBy(dx: -4, dy: -4)
            let outerPath = NSBezierPath(roundedRect: outer, xRadius: 12, yRadius: 12)
            accent.withAlphaComponent(0.22).setStroke()
            outerPath.lineWidth = 6
            outerPath.stroke()

            // Crisp target rounded rect
            let mainPath = NSBezierPath(roundedRect: rect, xRadius: 9, yRadius: 9)
            accent.withAlphaComponent(0.10).setFill()
            mainPath.fill()
            accent.withAlphaComponent(0.95).setStroke()
            mainPath.lineWidth = 2.2
            mainPath.stroke()

            // Center crosshair dot
            let center = CGPoint(x: rect.midX, y: rect.midY)
            let dotRect = CGRect(x: center.x - 4, y: center.y - 4, width: 8, height: 8)
            let dotPath = NSBezierPath(ovalIn: dotRect)
            accent.setFill()
            dotPath.fill()

            // Intent pill label
            let tag = targetModel.isEmpty ? "Softdive" : targetModel
            let text = "[\(tag) #\(targetStep)] \(targetIntent)"
            drawPill(
                text: text,
                anchor: CGPoint(x: rect.minX, y: max(12, rect.minY - 34)),
                accent: accent,
                maxX: bounds.width - 16
            )
        }

        if let status = statusText, !status.isEmpty {
            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 12.5, weight: .semibold),
                .foregroundColor: NSColor.white
            ]
            let size = (status as NSString).size(withAttributes: attrs)
            let pillWidth = size.width + 28
            let x = max(16, bounds.width - pillWidth - 18)
            let y: CGFloat = 38
            drawPill(
                text: status,
                anchor: CGPoint(x: x, y: y),
                accent: statusAccent,
                maxX: bounds.width - 12
            )
        }
    }

    private func colorFromHex(_ hex: String?) -> NSColor {
        let fallback = NSColor(calibratedRed: 0.08, green: 0.72, blue: 0.65, alpha: 1.0)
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
        var labelAnchor: CGPoint?

        switch shape.kind {
        case "rect":
            guard let x = shape.x, let y = shape.y else { return }
            let w = max(12, shape.width ?? 60)
            let h = max(12, shape.height ?? 40)
            let rect = CGRect(x: x, y: y, width: w, height: h)
            let path = NSBezierPath(roundedRect: rect, xRadius: 8, yRadius: 8)
            color.withAlphaComponent(0.10).setFill()
            path.fill()
            color.withAlphaComponent(0.95).setStroke()
            path.lineWidth = 2.6
            path.stroke()
            labelAnchor = CGPoint(x: rect.minX, y: max(12, rect.minY - 30))

        case "circle":
            guard let x = shape.x, let y = shape.y else { return }
            let r = max(8, shape.radius ?? 36)
            let rect = CGRect(x: x - r, y: y - r, width: r * 2, height: r * 2)
            let path = NSBezierPath(ovalIn: rect)
            color.withAlphaComponent(0.10).setFill()
            path.fill()
            color.withAlphaComponent(0.95).setStroke()
            path.lineWidth = 2.6
            path.stroke()
            labelAnchor = CGPoint(x: rect.minX, y: max(12, rect.minY - 30))

        case "arrow":
            guard let x1 = shape.x1, let y1 = shape.y1, let x2 = shape.x2, let y2 = shape.y2 else { return }
            let p1 = CGPoint(x: x1, y: y1)
            let p2 = CGPoint(x: x2, y: y2)
            let line = NSBezierPath()
            line.move(to: p1)
            line.line(to: p2)
            line.lineWidth = 3.0
            line.lineCapStyle = .round
            color.withAlphaComponent(0.95).setStroke()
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
            labelAnchor = CGPoint(x: p1.x, y: max(12, p1.y - 28))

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
            color.withAlphaComponent(0.95).setStroke()
            path.stroke()
            labelAnchor = CGPoint(x: pts[0].x, y: max(12, pts[0].y - 28))

        default:
            return
        }

        if let label = shape.label, !label.isEmpty, let anchor = labelAnchor {
            drawPill(text: label, anchor: anchor, accent: color, maxX: bounds.width - 16)
        }
    }

    private func drawPill(text: String, anchor: CGPoint, accent: NSColor, maxX: CGFloat) {
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 12.5, weight: .semibold),
            .foregroundColor: NSColor.white
        ]
        let rawSize = (text as NSString).size(withAttributes: attrs)
        let padH: CGFloat = 12
        let padV: CGFloat = 6
        let w = min(rawSize.width + padH * 2 + 12, max(120, maxX - 16))
        let h = rawSize.height + padV * 2

        var x = anchor.x
        if x + w > maxX {
            x = max(16, maxX - w)
        }
        var y = anchor.y
        if y + h > bounds.height - 16 {
            y = max(16, bounds.height - h - 16)
        }

        let pillRect = CGRect(x: x, y: y, width: w, height: h)
        let pillPath = NSBezierPath(roundedRect: pillRect, xRadius: h / 2, yRadius: h / 2)
        NSColor(calibratedWhite: 0.08, alpha: 0.88).setFill()
        pillPath.fill()
        accent.withAlphaComponent(0.9).setStroke()
        pillPath.lineWidth = 1.4
        pillPath.stroke()

        // Leading indicator dot
        let indicator = CGRect(x: pillRect.minX + 10, y: pillRect.midY - 3.5, width: 7, height: 7)
        NSBezierPath(ovalIn: indicator).fill()
        accent.setFill()
        NSBezierPath(ovalIn: indicator).fill()

        let textRect = CGRect(
            x: pillRect.minX + 22,
            y: pillRect.minY + padV,
            width: w - 30,
            height: rawSize.height
        )
        (text as NSString).draw(
            with: textRect,
            options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine],
            attributes: attrs
        )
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

    func showTarget(x: Double, y: Double, width: Double, height: Double, intent: String, model: String, step: Int) {
        DispatchQueue.main.async {
            let w = max(28, width)
            let h = max(28, height)
            self.overlayView.targetRect = CGRect(x: x - w / 2, y: y - h / 2, width: w, height: h)
            self.overlayView.targetIntent = intent
            self.overlayView.targetModel = model
            self.overlayView.targetStep = step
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
            self.overlayView.targetIntent = ""
            self.overlayView.annotations = []
            self.overlayView.needsDisplay = true
        }
    }

    func updateStatusPill(state: String, model: String, monthlyUsd: Double, limitUsd: Double) {
        DispatchQueue.main.async {
            if state == "idle" {
                self.overlayView.statusText = nil
                self.overlayView.needsDisplay = true
                return
            }

            let shortName: String
            if model.lowercased().contains("neon") {
                shortName = "Neon"
                self.overlayView.statusAccent = NSColor(calibratedRed: 0.45, green: 0.36, blue: 0.96, alpha: 1.0)
            } else {
                shortName = "Helium"
                self.overlayView.statusAccent = NSColor(calibratedRed: 0.08, green: 0.72, blue: 0.65, alpha: 1.0)
            }

            if state == "waiting_approval" {
                self.overlayView.statusAccent = NSColor(calibratedRed: 0.96, green: 0.65, blue: 0.14, alpha: 1.0)
            } else if state == "error" || state == "stopped" {
                self.overlayView.statusAccent = NSColor(calibratedRed: 0.93, green: 0.32, blue: 0.32, alpha: 1.0)
            }

            let usdStr = String(format: "$%.2f / $%.0f", monthlyUsd, limitUsd)
            self.overlayView.statusText = "Softdive · \(shortName) · \(usdStr) · Esc×2 중단"
            self.overlayView.needsDisplay = true
        }
    }
}
