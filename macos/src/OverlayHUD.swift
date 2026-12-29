import AppKit
import CoreGraphics

struct ClickPulse {
    let center: CGPoint
    let baseSize: CGFloat
    let startedAt: TimeInterval
    let duration: TimeInterval
}

final class OverlayView: NSView {
    override var isFlipped: Bool {
        return true
    }

    var overrideNow: TimeInterval?

    private var pulses: [ClickPulse] = []
    private var annotations: [OverlayShape] = []
    private var annotationsStartedAt: TimeInterval = 0
    private let annotationFadeDuration: TimeInterval = 0.22
    private var animationTimer: Timer?

    private let maxConcurrentPulses = 4

    deinit {
        animationTimer?.invalidate()
    }

    private func currentTime() -> TimeInterval {
        return overrideNow ?? ProcessInfo.processInfo.systemUptime
    }

    private func easeOutCubic(_ t: CGFloat) -> CGFloat {
        let clamped = max(0, min(1, t))
        let inv = 1.0 - clamped
        return 1.0 - (inv * inv * inv)
    }

    func addClickPulse(at center: CGPoint, baseSize: CGFloat, startedAt: TimeInterval? = nil) {
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        let pulse = ClickPulse(
            center: center,
            baseSize: max(30, min(52, baseSize)),
            startedAt: startedAt ?? currentTime(),
            duration: reduceMotion ? 0.32 : 0.42
        )
        pulses.append(pulse)
        if pulses.count > maxConcurrentPulses {
            pulses.removeFirst(pulses.count - maxConcurrentPulses)
        }
        startAnimationTimerIfNeeded()
        needsDisplay = true
    }

    func setAnnotations(_ shapes: [OverlayShape], startedAt: TimeInterval? = nil) {
        annotations = shapes
        if !shapes.isEmpty {
            annotationsStartedAt = startedAt ?? currentTime()
            startAnimationTimerIfNeeded()
        }
        needsDisplay = true
    }

    func clearPulses() {
        pulses.removeAll()
        stopTimerIfIdle()
        needsDisplay = true
    }

    func clearAll() {
        pulses.removeAll()
        annotations.removeAll()
        stopTimerIfIdle()
        needsDisplay = true
    }

    private func startAnimationTimerIfNeeded() {
        guard overrideNow == nil else { return }
        guard animationTimer == nil else { return }
        let timer = Timer(timeInterval: 1.0 / 60.0, target: self, selector: #selector(handleAnimationTick), userInfo: nil, repeats: true)
        RunLoop.main.add(timer, forMode: .common)
        animationTimer = timer
    }

    private func stopTimerIfIdle() {
        let now = currentTime()
        let hasActivePulse = pulses.contains { (now - $0.startedAt) < $0.duration }
        let hasActiveAnnotationFade = !annotations.isEmpty && (now - annotationsStartedAt) < annotationFadeDuration
        if !hasActivePulse && !hasActiveAnnotationFade {
            animationTimer?.invalidate()
            animationTimer = nil
        }
    }

    @objc private func handleAnimationTick() {
        let now = currentTime()
        pulses.removeAll { (now - $0.startedAt) >= $0.duration }
        needsDisplay = true
        stopTimerIfIdle()
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        NSColor.clear.set()
        dirtyRect.fill()

        let now = currentTime()

        if !annotations.isEmpty {
            let fadeT = CGFloat((now - annotationsStartedAt) / annotationFadeDuration)
            let alpha = easeOutCubic(fadeT)
            if alpha > 0.005 {
                for shape in annotations {
                    drawAnnotation(shape, alphaScale: alpha)
                }
            }
        }

        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        for pulse in pulses {
            let elapsed = now - pulse.startedAt
            guard elapsed >= 0 && elapsed < pulse.duration else { continue }
            let progress = CGFloat(elapsed / pulse.duration)
            drawClickPulse(pulse, progress: progress, reduceMotion: reduceMotion)
        }
    }

    // MARK: - Liquid Glass Click Pulse

    private func drawClickPulse(_ pulse: ClickPulse, progress: CGFloat, reduceMotion: Bool) {
        let c = pulse.center
        let mintWave = NSColor(calibratedRed: 0.08, green: 0.72, blue: 0.65, alpha: 1.0) // #14B8A6
        let mintCore = NSColor(calibratedRed: 0.18, green: 0.83, blue: 0.75, alpha: 1.0) // #2DD4BF
        let slateHairline = NSColor(calibratedRed: 0.06, green: 0.09, blue: 0.16, alpha: 1.0)

        let waveMaxDiameter = max(46, pulse.baseSize + 14)

        if !reduceMotion {
            // 1. Expanding Liquid Wave Ring (16pt -> waveMaxDiameter)
            let waveProgress = max(0, min(1, progress / 0.88))
            let waveEase = easeOutCubic(waveProgress)
            let waveDiameter = 16.0 + (waveMaxDiameter - 16.0) * waveEase
            let waveAlpha: CGFloat
            if progress < 0.10 {
                waveAlpha = progress / 0.10
            } else if progress < 0.88 {
                waveAlpha = 1.0 - easeOutCubic((progress - 0.10) / 0.78)
            } else {
                waveAlpha = 0
            }

            if waveAlpha > 0.01 {
                let waveRect = CGRect(
                    x: c.x - waveDiameter / 2,
                    y: c.y - waveDiameter / 2,
                    width: waveDiameter,
                    height: waveDiameter
                )
                let wavePath = NSBezierPath(ovalIn: waveRect)
                mintWave.withAlphaComponent(0.90 * waveAlpha).setStroke()
                wavePath.lineWidth = 1.4
                wavePath.stroke()
            }
        }

        // 2. Inner Optical Glass Lens Ring
        let lensDiameter: CGFloat
        let lensAlpha: CGFloat
        if reduceMotion {
            lensDiameter = 26.0
            lensAlpha = 1.0 - easeOutCubic(progress)
        } else {
            let settleEase = easeOutCubic(min(1, progress / 0.35))
            lensDiameter = 22.0 + 4.0 * settleEase
            if progress < 0.45 {
                lensAlpha = 1.0
            } else {
                lensAlpha = 1.0 - easeOutCubic((progress - 0.45) / 0.55)
            }
        }

        guard lensAlpha > 0.01 else { return }

        let lensRadius = lensDiameter / 2
        let lensRect = CGRect(
            x: c.x - lensRadius,
            y: c.y - lensRadius,
            width: lensDiameter,
            height: lensDiameter
        )
        let lensPath = NSBezierPath(ovalIn: lensRect)

        // Real offset drop shadow (subtle physical elevation, not a muddy neon halo)
        NSGraphicsContext.saveGraphicsState()
        let shadow = NSShadow()
        shadow.shadowOffset = NSSize(width: 0, height: -1.5)
        shadow.shadowBlurRadius = 4.5
        shadow.shadowColor = slateHairline.withAlphaComponent(0.22 * lensAlpha)
        shadow.set()

        NSColor(calibratedRed: 0.18, green: 0.83, blue: 0.75, alpha: 0.10 * lensAlpha).setFill()
        lensPath.fill()

        slateHairline.withAlphaComponent(0.15 * lensAlpha).setStroke()
        lensPath.lineWidth = 2.3
        lensPath.stroke()
        NSGraphicsContext.restoreGraphicsState()

        // Crisp cyan-mint optical ring
        mintCore.withAlphaComponent(0.96 * lensAlpha).setStroke()
        lensPath.lineWidth = 1.75
        lensPath.stroke()

        // 10-o'clock top-left white specular arc echoing the Liquid Glass orb
        let specRadius = max(4, lensRadius - 1.5)
        let specArc = NSBezierPath()
        specArc.lineCapStyle = .round
        specArc.appendArc(
            withCenter: c,
            radius: specRadius,
            startAngle: 192,
            endAngle: 268,
            clockwise: false
        )
        NSColor.white.withAlphaComponent(0.85 * lensAlpha).setStroke()
        specArc.lineWidth = 1.05
        specArc.stroke()

        // 3. Delicate precision center dot
        let dotDiameter: CGFloat = 4.6
        let dotRect = CGRect(
            x: c.x - dotDiameter / 2,
            y: c.y - dotDiameter / 2,
            width: dotDiameter,
            height: dotDiameter
        )
        let dotPath = NSBezierPath(ovalIn: dotRect)

        slateHairline.withAlphaComponent(0.28 * lensAlpha).setStroke()
        dotPath.lineWidth = 1.2
        dotPath.stroke()

        mintWave.withAlphaComponent(0.98 * lensAlpha).setFill()
        dotPath.fill()

        let dotHighlight = NSBezierPath(
            ovalIn: CGRect(x: c.x - 1.0, y: c.y - 1.3, width: 1.8, height: 1.4)
        )
        NSColor.white.withAlphaComponent(0.75 * lensAlpha).setFill()
        dotHighlight.fill()
    }

    // MARK: - Refined Liquid Glass Annotations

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

    private func withShapeShadow(alphaScale: CGFloat, _ draw: () -> Void) {
        NSGraphicsContext.saveGraphicsState()
        let shadow = NSShadow()
        shadow.shadowOffset = NSSize(width: 0, height: -1.5)
        shadow.shadowBlurRadius = 5.0
        shadow.shadowColor = NSColor(calibratedRed: 0.06, green: 0.09, blue: 0.16, alpha: 0.28 * alphaScale)
        shadow.set()
        draw()
        NSGraphicsContext.restoreGraphicsState()
    }

    private func drawAnnotation(_ shape: OverlayShape, alphaScale: CGFloat) {
        let color = colorFromHex(shape.color)
        let hairline = NSColor(calibratedRed: 0.06, green: 0.09, blue: 0.16, alpha: 0.24 * alphaScale)

        switch shape.kind {
        case "rect":
            guard let x = shape.x, let y = shape.y else { return }
            let w = CGFloat(max(12, shape.width ?? 60))
            let h = CGFloat(max(12, shape.height ?? 40))
            let rect = CGRect(x: CGFloat(x), y: CGFloat(y), width: w, height: h)
            let radius: CGFloat = min(10.0, min(w, h) * 0.25)
            let path = NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius)

            withShapeShadow(alphaScale: alphaScale) {
                color.withAlphaComponent(0.09 * alphaScale).setFill()
                path.fill()
                hairline.setStroke()
                path.lineWidth = 3.2
                path.stroke()
            }
            color.withAlphaComponent(0.96 * alphaScale).setStroke()
            path.lineWidth = 2.2
            path.stroke()

            let innerRect = rect.insetBy(dx: 1.35, dy: 1.35)
            if innerRect.width > 6 && innerRect.height > 6 {
                let innerPath = NSBezierPath(roundedRect: innerRect, xRadius: max(2, radius - 1.35), yRadius: max(2, radius - 1.35))
                NSColor.white.withAlphaComponent(0.42 * alphaScale).setStroke()
                innerPath.lineWidth = 0.75
                innerPath.stroke()
            }

        case "circle":
            guard let x = shape.x, let y = shape.y else { return }
            let r = max(8, shape.radius ?? 36)
            let rect = CGRect(x: x - r, y: y - r, width: r * 2, height: r * 2)
            let path = NSBezierPath(ovalIn: rect)

            withShapeShadow(alphaScale: alphaScale) {
                color.withAlphaComponent(0.09 * alphaScale).setFill()
                path.fill()
                hairline.setStroke()
                path.lineWidth = 3.2
                path.stroke()
            }
            color.withAlphaComponent(0.96 * alphaScale).setStroke()
            path.lineWidth = 2.2
            path.stroke()

            if r > 6 {
                let innerPath = NSBezierPath(ovalIn: rect.insetBy(dx: 1.35, dy: 1.35))
                NSColor.white.withAlphaComponent(0.42 * alphaScale).setStroke()
                innerPath.lineWidth = 0.75
                innerPath.stroke()
            }

        case "arrow":
            guard let x1 = shape.x1, let y1 = shape.y1, let x2 = shape.x2, let y2 = shape.y2 else { return }
            let p1 = CGPoint(x: x1, y: y1)
            let p2 = CGPoint(x: x2, y: y2)
            let dx = p2.x - p1.x
            let dy = p2.y - p1.y
            let length = hypot(dx, dy)
            guard length > 2 else { return }

            let angle = atan2(dy, dx)
            let headLen: CGFloat = min(13.5, max(9.0, length * 0.42))
            let wingAngle: CGFloat = 0.48
            let notchBack = headLen * 0.74
            let shaftEnd = CGPoint(
                x: p2.x - notchBack * cos(angle),
                y: p2.y - notchBack * sin(angle)
            )

            let shaft = NSBezierPath()
            shaft.move(to: p1)
            shaft.line(to: shaftEnd)
            shaft.lineCapStyle = .round

            let wing1 = CGPoint(
                x: p2.x - headLen * cos(angle - wingAngle),
                y: p2.y - headLen * sin(angle - wingAngle)
            )
            let wing2 = CGPoint(
                x: p2.x - headLen * cos(angle + wingAngle),
                y: p2.y - headLen * sin(angle + wingAngle)
            )
            let notch = CGPoint(
                x: p2.x - headLen * 0.68 * cos(angle),
                y: p2.y - headLen * 0.68 * sin(angle)
            )
            let head = NSBezierPath()
            head.move(to: p2)
            head.line(to: wing1)
            head.line(to: notch)
            head.line(to: wing2)
            head.close()
            head.lineJoinStyle = .round

            withShapeShadow(alphaScale: alphaScale) {
                hairline.setStroke()
                shaft.lineWidth = 3.6
                shaft.stroke()
                head.lineWidth = 1.2
                head.stroke()
            }

            color.withAlphaComponent(0.96 * alphaScale).setStroke()
            shaft.lineWidth = 2.4
            shaft.stroke()

            color.withAlphaComponent(0.98 * alphaScale).setFill()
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

            withShapeShadow(alphaScale: alphaScale) {
                hairline.setStroke()
                path.lineWidth = 3.8
                path.stroke()
            }
            color.withAlphaComponent(0.96 * alphaScale).setStroke()
            path.lineWidth = 2.6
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
                anchor = CGPoint(x: x + w / 2, y: max(20, y - 24))
            case "circle":
                let x = shape.x ?? 0
                let y = shape.y ?? 0
                let r = max(8, shape.radius ?? 36)
                anchor = CGPoint(x: x, y: max(20, y - r - 24))
            case "arrow":
                let x1 = shape.x1 ?? 0
                let y1 = shape.y1 ?? 0
                anchor = CGPoint(x: x1, y: max(22, y1 - 28))
            case "polyline":
                let first = shape.points?.first ?? Point2D(x: 0, y: 0)
                if let second = shape.points?.dropFirst().first, second.y < first.y - 10 {
                    anchor = CGPoint(x: CGFloat(first.x), y: min(bounds.height - 22, CGFloat(first.y) + 26))
                } else {
                    anchor = CGPoint(x: CGFloat(first.x), y: max(22, CGFloat(first.y) - 28))
                }
            default:
                return
            }
            drawLabelPill(text: rawLabel, centeredAt: anchor, accent: color, alphaScale: alphaScale)
        }
    }

    private func drawLabelPill(text: String, centeredAt anchor: CGPoint, accent: NSColor, alphaScale: CGFloat) {
        let font = NSFont.systemFont(ofSize: 12.0, weight: .semibold)
        let attrs: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: NSColor.white.withAlphaComponent(alphaScale)
        ]
        let nsText = text as NSString
        let textSize = nsText.size(withAttributes: attrs)

        let dotSize: CGFloat = 6.0
        let dotGap: CGFloat = 6.0
        let padX: CGFloat = 11.0
        let padY: CGFloat = 5.5

        let pillW = padX + dotSize + dotGap + ceil(textSize.width) + padX
        let pillH = ceil(textSize.height) + padY * 2
        let pillRect = CGRect(
            x: max(8, min(bounds.width - pillW - 8, anchor.x - pillW / 2)),
            y: max(8, min(bounds.height - pillH - 8, anchor.y - pillH / 2)),
            width: pillW,
            height: pillH
        )
        let pillPath = NSBezierPath(roundedRect: pillRect, xRadius: pillH / 2, yRadius: pillH / 2)

        NSGraphicsContext.saveGraphicsState()
        let shadow = NSShadow()
        shadow.shadowOffset = NSSize(width: 0, height: -3.0)
        shadow.shadowBlurRadius = 10.0
        shadow.shadowColor = NSColor(calibratedRed: 0.06, green: 0.09, blue: 0.16, alpha: 0.30 * alphaScale)
        shadow.set()

        NSColor(calibratedRed: 0.07, green: 0.10, blue: 0.16, alpha: 0.86 * alphaScale).setFill()
        pillPath.fill()
        NSGraphicsContext.restoreGraphicsState()

        // Translucent glass edge border
        NSColor.white.withAlphaComponent(0.22 * alphaScale).setStroke()
        pillPath.lineWidth = 0.75
        pillPath.stroke()

        // Subtle top inner specular highlight hairline
        NSGraphicsContext.saveGraphicsState()
        pillPath.addClip()
        let topHighlight = NSBezierPath()
        topHighlight.move(to: CGPoint(x: pillRect.minX + pillH * 0.42, y: pillRect.minY + 0.9))
        topHighlight.line(to: CGPoint(x: pillRect.maxX - pillH * 0.42, y: pillRect.minY + 0.9))
        NSColor.white.withAlphaComponent(0.20 * alphaScale).setStroke()
        topHighlight.lineWidth = 0.85
        topHighlight.stroke()
        NSGraphicsContext.restoreGraphicsState()

        // Leading accent color dot
        let dotRect = CGRect(
            x: pillRect.minX + padX,
            y: pillRect.midY - dotSize / 2,
            width: dotSize,
            height: dotSize
        )
        accent.withAlphaComponent(alphaScale).setFill()
        NSBezierPath(ovalIn: dotRect).fill()

        // Text vertically centered beside dot
        let textOrigin = CGPoint(
            x: dotRect.maxX + dotGap,
            y: pillRect.midY - textSize.height / 2
        )
        nsText.draw(at: textOrigin, withAttributes: attrs)
    }
}

final class OverlayHUD {
    private struct ScreenOverlay {
        let screenFrame: NSRect
        let window: NSWindow
        let view: OverlayView
    }

    private var screenOverlays: [ScreenOverlay] = []

    private func primaryScreenHeight() -> CGFloat {
        let primary = NSScreen.screens.first(where: { $0.frame.origin == .zero }) ?? NSScreen.screens.first
        return primary?.frame.height ?? 900
    }

    private func toLocalPoint(cgX: Double, cgY: Double, screenFrame: NSRect, mainHeight: CGFloat) -> CGPoint {
        return CGPoint(
            x: CGFloat(cgX) - screenFrame.minX,
            y: CGFloat(cgY) - (mainHeight - screenFrame.maxY)
        )
    }

    private func screenContains(
        cgX: Double,
        cgY: Double,
        screenFrame: NSRect,
        mainHeight: CGFloat,
        margin: CGFloat = 120
    ) -> Bool {
        let pt = toLocalPoint(cgX: cgX, cgY: cgY, screenFrame: screenFrame, mainHeight: mainHeight)
        let localBounds = CGRect(origin: .zero, size: screenFrame.size).insetBy(dx: -margin, dy: -margin)
        return localBounds.contains(pt)
    }

    private func shapeIntersects(_ shape: OverlayShape, screenSize: CGSize, margin: CGFloat = 160) -> Bool {
        let bounds = CGRect(origin: .zero, size: screenSize).insetBy(dx: -margin, dy: -margin)
        switch shape.kind {
        case "rect":
            guard let x = shape.x, let y = shape.y else { return false }
            let rect = CGRect(
                x: CGFloat(x),
                y: CGFloat(y),
                width: CGFloat(max(12, shape.width ?? 60)),
                height: CGFloat(max(12, shape.height ?? 40))
            )
            return bounds.intersects(rect)
        case "circle":
            guard let x = shape.x, let y = shape.y else { return false }
            let r = CGFloat(max(8, shape.radius ?? 36))
            let rect = CGRect(x: CGFloat(x) - r, y: CGFloat(y) - r, width: r * 2, height: r * 2)
            return bounds.intersects(rect)
        case "arrow":
            guard let x1 = shape.x1, let y1 = shape.y1, let x2 = shape.x2, let y2 = shape.y2 else { return false }
            let minX = CGFloat(min(x1, x2))
            let maxX = CGFloat(max(x1, x2))
            let minY = CGFloat(min(y1, y2))
            let maxY = CGFloat(max(y1, y2))
            let rect = CGRect(x: minX, y: minY, width: max(1, maxX - minX), height: max(1, maxY - minY))
            return bounds.intersects(rect)
        case "polyline":
            guard let pts = shape.points, !pts.isEmpty else { return false }
            return pts.contains { bounds.contains(CGPoint(x: CGFloat($0.x), y: CGFloat($0.y))) }
        default:
            return false
        }
    }

    private func rebuildWindows() {
        for existing in screenOverlays {
            existing.view.clearAll()
            existing.window.orderOut(nil)
            existing.window.close()
        }
        screenOverlays.removeAll()

        let overlayLevel = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.statusWindow)) - 1)
        for screen in NSScreen.screens {
            let frame = screen.frame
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
            win.sharingType = .none
            win.level = overlayLevel
            win.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
            win.isReleasedWhenClosed = false

            let view = OverlayView(frame: NSRect(origin: .zero, size: frame.size))
            view.autoresizingMask = [.width, .height]
            win.contentView = view
            win.orderFrontRegardless()

            screenOverlays.append(ScreenOverlay(screenFrame: frame, window: win, view: view))
        }
    }

    func setup() {
        if Thread.isMainThread {
            rebuildWindows()
        } else {
            DispatchQueue.main.sync {
                self.rebuildWindows()
            }
        }
    }

    func updateScreenFrame() {
        DispatchQueue.main.async {
            self.rebuildWindows()
        }
    }

    func showTarget(x: Double, y: Double, width: Double, height: Double) {
        DispatchQueue.main.async {
            if self.screenOverlays.isEmpty {
                self.rebuildWindows()
            }
            guard !self.screenOverlays.isEmpty else { return }

            let mainHeight = self.primaryScreenHeight()
            let baseSize = CGFloat(max(30, min(52, max(width, height))))
            var matchedAny = false

            for entry in self.screenOverlays {
                if self.screenContains(cgX: x, cgY: y, screenFrame: entry.screenFrame, mainHeight: mainHeight) {
                    let localPt = self.toLocalPoint(cgX: x, cgY: y, screenFrame: entry.screenFrame, mainHeight: mainHeight)
                    entry.window.orderFrontRegardless()
                    entry.view.addClickPulse(at: localPt, baseSize: baseSize)
                    matchedAny = true
                }
            }

            if !matchedAny, let first = self.screenOverlays.first {
                let localPt = self.toLocalPoint(cgX: x, cgY: y, screenFrame: first.screenFrame, mainHeight: mainHeight)
                first.window.orderFrontRegardless()
                first.view.addClickPulse(at: localPt, baseSize: baseSize)
            }
        }
    }

    func showAnnotations(_ shapes: [OverlayShape]) {
        DispatchQueue.main.async {
            if self.screenOverlays.isEmpty {
                self.rebuildWindows()
            }
            guard !self.screenOverlays.isEmpty else { return }

            let mainHeight = self.primaryScreenHeight()
            let now = ProcessInfo.processInfo.systemUptime

            for entry in self.screenOverlays {
                let mapped: [OverlayShape] = shapes.compactMap { s in
                    let pXY = (s.x != nil && s.y != nil)
                        ? self.toLocalPoint(cgX: s.x!, cgY: s.y!, screenFrame: entry.screenFrame, mainHeight: mainHeight)
                        : nil
                    let p1 = (s.x1 != nil && s.y1 != nil)
                        ? self.toLocalPoint(cgX: s.x1!, cgY: s.y1!, screenFrame: entry.screenFrame, mainHeight: mainHeight)
                        : nil
                    let p2 = (s.x2 != nil && s.y2 != nil)
                        ? self.toLocalPoint(cgX: s.x2!, cgY: s.y2!, screenFrame: entry.screenFrame, mainHeight: mainHeight)
                        : nil
                    let pts = s.points?.map { pt -> Point2D in
                        let vp = self.toLocalPoint(cgX: pt.x, cgY: pt.y, screenFrame: entry.screenFrame, mainHeight: mainHeight)
                        return Point2D(x: Double(vp.x), y: Double(vp.y))
                    }
                    let localShape = OverlayShape(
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
                    return self.shapeIntersects(localShape, screenSize: entry.screenFrame.size) ? localShape : nil
                }

                if !mapped.isEmpty {
                    entry.window.orderFrontRegardless()
                }
                entry.view.setAnnotations(mapped, startedAt: now)
            }
        }
    }

    func clearClickTarget() {
        DispatchQueue.main.async {
            for entry in self.screenOverlays {
                entry.view.clearPulses()
            }
        }
    }

    func clearTarget() {
        DispatchQueue.main.async {
            for entry in self.screenOverlays {
                entry.view.clearAll()
            }
        }
    }
}
