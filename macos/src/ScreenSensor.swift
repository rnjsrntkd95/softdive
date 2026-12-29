import AppKit
import CoreGraphics
import Foundation
import ImageIO

struct CapturedFrame {
    let base64Jpeg: String
    let frameHash: String
    let activeApp: String
    let windowId: String
    let screenWidth: Int
    let screenHeight: Int
    let displayIndex: Int
    let originX: Int
    let originY: Int
    let displays: [DisplayInfo]
}

final class ScreenSensor {
    private let queue = DispatchQueue(label: "com.smallstudio.softdive.screen", qos: .userInitiated)
    private let axSensor: AXSensor

    init(axSensor: AXSensor) {
        self.axSensor = axSensor
    }

    func listDisplays() -> [DisplayInfo] {
        var displayIDs = [CGDirectDisplayID](repeating: 0, count: 16)
        var count: UInt32 = 0
        let err = CGGetActiveDisplayList(16, &displayIDs, &count)
        let mainID = CGMainDisplayID()
        if err == .success && count > 0 {
            var result: [DisplayInfo] = []
            for i in 0..<Int(count) {
                let id = displayIDs[i]
                let bounds = CGDisplayBounds(id)
                result.append(DisplayInfo(
                    index: i + 1,
                    width: max(1, Int(round(bounds.width))),
                    height: max(1, Int(round(bounds.height))),
                    originX: Int(round(bounds.origin.x)),
                    originY: Int(round(bounds.origin.y)),
                    isMain: id == mainID
                ))
            }
            return result
        }
        guard let screen = NSScreen.screens.first else {
            return [DisplayInfo(index: 1, width: 1440, height: 900, originX: 0, originY: 0, isMain: true)]
        }
        return [DisplayInfo(
            index: 1,
            width: Int(round(screen.frame.width)),
            height: Int(round(screen.frame.height)),
            originX: 0,
            originY: 0,
            isMain: true
        )]
    }

    func screenDimensions() -> (width: Int, height: Int, scale: Double) {
        guard let screen = NSScreen.screens.first else {
            return (1440, 900, 2.0)
        }
        return (
            Int(round(screen.frame.width)),
            Int(round(screen.frame.height)),
            Double(screen.backingScaleFactor)
        )
    }

    private func displayId(forIndex index: Int) -> CGDirectDisplayID? {
        var displayIDs = [CGDirectDisplayID](repeating: 0, count: 16)
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(16, &displayIDs, &count) == .success, count > 0 else {
            return nil
        }
        let clamped = max(1, min(Int(count), index))
        return displayIDs[clamped - 1]
    }

    private func defaultDisplayIndex(in displays: [DisplayInfo], followFocusedWindow: Bool) -> Int {
        guard displays.count > 1 else { return displays.first?.index ?? 1 }
        let windowFrame = followFocusedWindow ? axSensor.focusedWindowFrame() : nil
        let windowCenter = windowFrame.map { CGPoint(x: $0.midX, y: $0.midY) }
        for point in [windowCenter, CGEvent(source: nil)?.location].compactMap({ $0 }) {
            for d in displays {
                let rect = CGRect(
                    x: CGFloat(d.originX),
                    y: CGFloat(d.originY),
                    width: CGFloat(d.width),
                    height: CGFloat(d.height)
                )
                if rect.contains(point) {
                    return d.index
                }
            }
        }
        return displays.first(where: { $0.isMain })?.index ?? 1
    }

    func capture(
        displayIndex: Int? = nil,
        followFocusedWindow: Bool = false,
        completion: @escaping (CapturedFrame?) -> Void
    ) {
        queue.async {
            let displays = self.listDisplays()
            let requested = displayIndex
                ?? self.defaultDisplayIndex(in: displays, followFocusedWindow: followFocusedWindow)
            let clamped = max(1, min(displays.count, requested))
            let target = displays.first(where: { $0.index == clamped }) ?? displays[0]

            var resizedData: Data?

            // Fast path: in-process CGDisplayCreateImage + ImageIO JPEG (~45ms vs ~215ms CLI)
            if let did = self.displayId(forIndex: target.index),
               let cgImage = CGDisplayCreateImage(did) {
                resizedData = self.resizeAndCompressImageIO(cgImage: cgImage, maxWidth: 1280, quality: 0.75)
            }

            // Fallback: /usr/sbin/screencapture CLI
            if resizedData == nil {
                let tmpURL = URL(fileURLWithPath: NSTemporaryDirectory())
                    .appendingPathComponent("softdive-shot-\(UUID().uuidString).jpg")

                let proc = Process()
                proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
                if displays.count > 1 {
                    proc.arguments = ["-x", "-t", "jpg", "-D", String(target.index), tmpURL.path]
                } else {
                    proc.arguments = ["-x", "-t", "jpg", "-m", tmpURL.path]
                }

                do {
                    try proc.run()
                    proc.waitUntilExit()
                } catch {
                    completion(nil)
                    return
                }

                defer {
                    try? FileManager.default.removeItem(at: tmpURL)
                }

                guard proc.terminationStatus == 0,
                      let rawData = try? Data(contentsOf: tmpURL),
                      let image = NSImage(data: rawData) else {
                    completion(nil)
                    return
                }

                resizedData = self.resizeAndCompress(image: image, maxWidth: 1280, quality: 0.75) ?? rawData
            }

            guard let finalData = resizedData else {
                completion(nil)
                return
            }

            let hash = self.fnv1a64Hex(data: finalData)
            let winInfo = self.axSensor.activeWindowInfo()

            completion(CapturedFrame(
                base64Jpeg: finalData.base64EncodedString(),
                frameHash: hash,
                activeApp: winInfo.appName,
                windowId: winInfo.windowId,
                screenWidth: target.width,
                screenHeight: target.height,
                displayIndex: target.index,
                originX: target.originX,
                originY: target.originY,
                displays: displays
            ))
        }
    }

    private func resizeAndCompressImageIO(cgImage: CGImage, maxWidth: CGFloat, quality: Double) -> Data? {
        let srcW = CGFloat(cgImage.width)
        let srcH = CGFloat(cgImage.height)
        guard srcW > 0, srcH > 0 else { return nil }

        let targetW: Int
        let targetH: Int
        if srcW > maxWidth {
            let ratio = maxWidth / srcW
            targetW = Int(round(maxWidth))
            targetH = max(1, Int(round(srcH * ratio)))
        } else {
            targetW = Int(srcW)
            targetH = Int(srcH)
        }

        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil,
            width: targetW,
            height: targetH,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            return nil
        }

        ctx.interpolationQuality = .medium
        ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: targetW, height: targetH))

        guard let scaled = ctx.makeImage() else { return nil }
        let outData = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(outData, "public.jpeg" as CFString, 1, nil) else {
            return nil
        }
        let props: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: quality]
        CGImageDestinationAddImage(dest, scaled, props as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return outData as Data
    }

    private func resizeAndCompress(image: NSImage, maxWidth: CGFloat, quality: Double) -> Data? {
        var rect = CGRect(origin: .zero, size: image.size)
        guard let cgImage = image.cgImage(forProposedRect: &rect, context: nil, hints: nil) else {
            return nil
        }

        let srcW = CGFloat(cgImage.width)
        let srcH = CGFloat(cgImage.height)
        guard srcW > 0, srcH > 0 else { return nil }

        let targetW: Int
        let targetH: Int
        if srcW > maxWidth {
            let ratio = maxWidth / srcW
            targetW = Int(round(maxWidth))
            targetH = max(1, Int(round(srcH * ratio)))
        } else {
            targetW = Int(srcW)
            targetH = Int(srcH)
        }

        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil,
            width: targetW,
            height: targetH,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            return nil
        }

        ctx.interpolationQuality = .high
        ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: targetW, height: targetH))

        guard let scaled = ctx.makeImage() else { return nil }
        let rep = NSBitmapImageRep(cgImage: scaled)
        return rep.representation(using: .jpeg, properties: [.compressionFactor: quality])
    }

    private func fnv1a64Hex(data: Data) -> String {
        var hash: UInt64 = 14695981039346656037
        let prime: UInt64 = 1099511628211
        data.withUnsafeBytes { rawBuffer in
            let bytes = rawBuffer.bindMemory(to: UInt8.self)
            // Sample every byte for small/medium JPEGs or stride if huge
            let step = max(1, bytes.count / 32768)
            var idx = 0
            while idx < bytes.count {
                hash ^= UInt64(bytes[idx])
                hash = hash &* prime
                idx += step
            }
        }
        return String(format: "%016llx", hash)
    }
}
