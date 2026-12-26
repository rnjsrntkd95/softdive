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
    var captionText: String?
    var captionAccent: NSColor = NSColor(calibratedRed: 0.08, green: 0.72, blue: 0.65, alpha: 1.0)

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

            // Crisp target rounded rect with subtle fill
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
                anchor: CGPoint(x: rect.minX, y: max(12, rect.minY - 36)),
                accent: accent,
                maxX: bounds.width - 16,
                maxWidth: 460,
                fontSize: 12.5,
                weight: .semibold,
                textAlpha: 1.0
            )
        }

        var nextTopRightY: CGFloat = 38
        if let status = statusText, !status.isEmpty {
            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 12.5, weight: .semibold),
                .foregroundColor: NSColor.white
            ]
            let size = (status as NSString).size(withAttributes: attrs)
            let pillWidth = min(size.width + 40, max(160, bounds.width - 36))
            let x = max(16, bounds.width - pillWidth - 18)
            let drawnHeight = drawPill(
                text: status,
                anchor: CGPoint(x: x, y: nextTopRightY),
                accent: statusAccent,
                maxX: bounds.width - 16,
                maxWidth: 520,
                fontSize: 12.5,
                weight: .semibold,
                textAlpha: 1.0
            )
            nextTopRightY += drawnHeight + 8
        }

        if let caption = captionText, !caption.isEmpty {
            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 12.0, weight: .medium),
                .foregroundColor: NSColor.white.withAlphaComponent(0.94)
            ]
            let size = (caption as NSString).size(withAttributes: attrs)
            let pillWidth = min(size.width + 40, 420)
            let x = max(16, bounds.width - pillWidth - 18)
            drawPill(
                text: caption,
                anchor: CGPoint(x: x, y: max(76, nextTopRightY)),
                accent: captionAccent,
                maxX: bounds.width - 16,
                maxWidth: 420,
                fontSize: 12.0,
                weight: .medium,
                textAlpha: 0.94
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
            labelAnchor = CGPoint(x: rect.minX, y: max(12, rect.minY - 32))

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
            labelAnchor = CGPoint(x: rect.minX, y: max(12, rect.minY - 32))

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
            labelAnchor = CGPoint(x: p1.x, y: max(12, p1.y - 30))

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
            labelAnchor = CGPoint(x: pts[0].x, y: max(12, pts[0].y - 30))

        default:
            return
        }

        if let label = shape.label, !label.isEmpty, let anchor = labelAnchor {
            drawPill(
                text: label,
                anchor: anchor,
                accent: color,
                maxX: bounds.width - 16,
                maxWidth: 420,
                fontSize: 12.0,
                weight: .semibold,
                textAlpha: 1.0
            )
        }
    }

    @discardableResult
    private func drawPill(
        text: String,
        anchor: CGPoint,
        accent: NSColor,
        maxX: CGFloat,
        maxWidth: CGFloat,
        fontSize: CGFloat,
        weight: NSFont.Weight,
        textAlpha: CGFloat
    ) -> CGFloat {
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.monospacedDigitSystemFont(ofSize: fontSize, weight: weight),
            .foregroundColor: NSColor.white.withAlphaComponent(textAlpha)
        ]
        let rawSize = (text as NSString).size(withAttributes: attrs)
        let padH: CGFloat = 14
        let padV: CGFloat = 7
        let dotSpace: CGFloat = 14
        let w = min(rawSize.width + padH * 2 + dotSpace, min(maxWidth, max(120, maxX - 16)))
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

        NSGraphicsContext.saveGraphicsState()
        let shadow = NSShadow()
        shadow.shadowOffset = NSSize(width: 0, height: -3)
        shadow.shadowBlurRadius = 10
        shadow.shadowColor = NSColor.black.withAlphaComponent(0.32)
        shadow.set()
        NSColor(calibratedRed: 0.07, green: 0.08, blue: 0.11, alpha: 0.90).setFill()
        pillPath.fill()
        NSGraphicsContext.restoreGraphicsState()

        // Leading indicator dot
        let indicator = CGRect(x: pillRect.minX + 12, y: pillRect.midY - 3.5, width: 7, height: 7)
        accent.setFill()
        NSBezierPath(ovalIn: indicator).fill()

        let textRect = CGRect(
            x: pillRect.minX + 26,
            y: pillRect.minY + padV,
            width: w - 38,
            height: rawSize.height
        )
        (text as NSString).draw(
            with: textRect,
            options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine],
            attributes: attrs
        )

        return h
    }
}

final class OverlayHUD {
    private var window: NSWindow!
    private var overlayView: OverlayView!
    private var captionClearWorkItem: DispatchWorkItem?
    private var stoppedClearWorkItem: DispatchWorkItem?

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

    func refreshStatusPill(
        taskState: String,
        voiceState: String,
        isPttListening: Bool,
        model: String,
        monthlyUsd: Double,
        limitUsd: Double
    ) {
        DispatchQueue.main.async {
            self.stoppedClearWorkItem?.cancel()
            self.stoppedClearWorkItem = nil

            let usdStr = String(format: "$%.2f / $%.0f", monthlyUsd, limitUsd)
            let shortName = model.lowercased().contains("neon") ? "Neon" : "Helium"

            if isPttListening {
                self.overlayView.statusAccent = NSColor(calibratedRed: 0.96, green: 0.25, blue: 0.37, alpha: 1.0)
                self.overlayView.statusText = "Softdive · 듣는 중 (⌥Space 놓으면 전송) · \(usdStr)"
            } else if taskState == "waiting_approval" {
                self.overlayView.statusAccent = NSColor(calibratedRed: 0.96, green: 0.65, blue: 0.14, alpha: 1.0)
                self.overlayView.statusText = "Softdive · 승인 대기 · 확인 팝업을 확인하세요"
            } else if taskState == "running" {
                self.overlayView.statusAccent = model.lowercased().contains("neon")
                    ? NSColor(calibratedRed: 0.45, green: 0.36, blue: 0.96, alpha: 1.0)
                    : NSColor(calibratedRed: 0.08, green: 0.72, blue: 0.65, alpha: 1.0)
                self.overlayView.statusText = "Softdive · \(shortName) · \(usdStr) · Esc×2 중단"
            } else if taskState == "stopped" || taskState == "error" {
                self.overlayView.statusAccent = NSColor(calibratedRed: 0.90, green: 0.34, blue: 0.34, alpha: 1.0)
                self.overlayView.statusText = "Softdive · 중단됨"
                let clearWork = DispatchWorkItem { [weak self] in
                    guard let self = self else { return }
                    if voiceState == "active" || voiceState == "connecting" {
                        self.overlayView.statusAccent = NSColor(calibratedRed: 0.06, green: 0.73, blue: 0.51, alpha: 1.0)
                        self.overlayView.statusText = "Softdive · 음성 활성 (⌥Space 말하기) · \(usdStr)"
                    } else {
                        self.overlayView.statusText = nil
                    }
                    self.overlayView.needsDisplay = true
                }
                self.stoppedClearWorkItem = clearWork
                DispatchQueue.main.asyncAfter(deadline: .now() + 2.5, execute: clearWork)
            } else if voiceState == "active" || voiceState == "connecting" {
                self.overlayView.statusAccent = NSColor(calibratedRed: 0.06, green: 0.73, blue: 0.51, alpha: 1.0)
                let label = voiceState == "connecting" ? "음성 연결 중..." : "음성 활성 (⌥Space 말하기)"
                self.overlayView.statusText = "Softdive · \(label) · \(usdStr)"
            } else {
                self.overlayView.statusText = nil
            }
            self.overlayView.needsDisplay = true
        }
    }

    func showCaption(_ text: String, role: String, autoClearSec: TimeInterval = 5.0) {
        DispatchQueue.main.async {
            self.captionClearWorkItem?.cancel()
            self.captionClearWorkItem = nil

            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else {
                self.overlayView.captionText = nil
                self.overlayView.needsDisplay = true
                return
            }

            let prefix: String
            switch role {
            case "user":
                prefix = "나: "
                self.overlayView.captionAccent = NSColor(calibratedRed: 0.38, green: 0.65, blue: 0.98, alpha: 1.0)
            case "assistant":
                prefix = "Softdive: "
                self.overlayView.captionAccent = NSColor(calibratedRed: 0.08, green: 0.72, blue: 0.65, alpha: 1.0)
            default:
                prefix = ""
                self.overlayView.captionAccent = NSColor(calibratedRed: 0.96, green: 0.65, blue: 0.14, alpha: 1.0)
            }

            self.overlayView.captionText = "\(prefix)\(trimmed)"
            self.overlayView.needsDisplay = true

            if autoClearSec > 0 {
                let item = DispatchWorkItem { [weak self] in
                    self?.overlayView.captionText = nil
                    self?.overlayView.needsDisplay = true
                }
                self.captionClearWorkItem = item
                DispatchQueue.main.asyncAfter(deadline: .now() + autoClearSec, execute: item)
            }
        }
    }
}
