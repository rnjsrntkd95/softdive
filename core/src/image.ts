import { unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Ensures screenshot base64 payload is PNG (`image/png`), which Gemini's
 * Computer Use API strictly requires inside `functionResponse.parts`.
 * Converts JPEG -> PNG (and optionally downscales longest edge to `maxWidth`)
 * using macOS built-in `/usr/bin/sips` without rebuilding Softdive.app.
 */
export async function ensurePngBase64(
  base64Input: string,
  maxWidth?: number,
): Promise<string> {
  if (!base64Input) return "";
  const shouldResize = typeof maxWidth === "number" && maxWidth > 0;
  // Already PNG magic header (`\x89PNG\r\n\x1a\n`) and no resize requested
  if (!shouldResize && base64Input.startsWith("iVBORw0KGgo")) {
    return base64Input;
  }

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ext = base64Input.startsWith("iVBORw0KGgo") ? "png" : "jpg";
  const inPath = join(tmpdir(), `softdive-in-${stamp}.${ext}`);
  const outPath = join(tmpdir(), `softdive-out-${stamp}.png`);

  try {
    writeFileSync(inPath, Buffer.from(base64Input, "base64"));
    const args = shouldResize
      ? ["/usr/bin/sips", "-Z", String(Math.round(maxWidth)), "-s", "format", "png", inPath, "--out", outPath]
      : ["/usr/bin/sips", "-s", "format", "png", inPath, "--out", outPath];
    const proc = Bun.spawn(args, { stdout: "ignore", stderr: "ignore" });
    const code = await proc.exited;
    if (code !== 0) {
      return base64Input;
    }
    const pngBytes = await Bun.file(outPath).arrayBuffer();
    if (pngBytes.byteLength === 0) {
      return base64Input;
    }
    return Buffer.from(pngBytes).toString("base64");
  } catch {
    return base64Input;
  } finally {
    try {
      unlinkSync(inPath);
    } catch {
      // ignore
    }
    try {
      unlinkSync(outPath);
    } catch {
      // ignore
    }
  }
}
