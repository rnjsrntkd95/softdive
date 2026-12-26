import AppKit
import CoreGraphics
import Foundation

struct CapturedFrame {
    let base64Jpeg: String
    let frameHash: String
    let activeApp: String
    let windowId: String
    let screenWidth: Int
    let screenHeight: Int
}

final class ScreenSensor {
    private let queue = DispatchQueue(label: "com.smallstudio.softdive.screen", qos: .userInitiated)
    private let axSensor: AXSensor

    init(axSensor: AXSensor) {
        self.axSensor = axSensor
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

    func capture(completion: @escaping (CapturedFrame?) -> Void) {
        queue.async {
            let tmpURL = URL(fileURLWithPath: NSTemporaryDirectory())
                .appendingPathComponent("softdive-shot-\(UUID().uuidString).jpg")

            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
            proc.arguments = ["-x", "-t", "jpg", "-m", tmpURL.path]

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

            let resizedData = self.resizeAndCompress(image: image, maxWidth: 1280, quality: 0.75) ?? rawData
            let hash = self.fnv1a64Hex(data: resizedData)
            let dims = self.screenDimensions()
            let winInfo = self.axSensor.activeWindowInfo()

            completion(CapturedFrame(
                base64Jpeg: resizedData.base64EncodedString(),
                frameHash: hash,
                activeApp: winInfo.appName,
                windowId: winInfo.windowId,
                screenWidth: dims.width,
                screenHeight: dims.height
            ))
        }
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
