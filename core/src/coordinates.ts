export interface ScreenPoint {
  x: number;
  y: number;
}

/**
 * Converts Gemini Computer Use normalized coordinates (0..1000) into
 * clamped macOS screen points (0..screenWidth-1, 0..screenHeight-1).
 */
export function normalizedToScreen(
  xNorm: number,
  yNorm: number,
  screenWidth: number,
  screenHeight: number,
): ScreenPoint {
  const safeW = Math.max(1, Math.round(screenWidth));
  const safeH = Math.max(1, Math.round(screenHeight));
  const clampedXNorm = Math.min(1000, Math.max(0, Number.isFinite(xNorm) ? xNorm : 0));
  const clampedYNorm = Math.min(1000, Math.max(0, Number.isFinite(yNorm) ? yNorm : 0));

  const x = Math.min(safeW - 1, Math.max(0, Math.round((clampedXNorm / 1000) * safeW)));
  const y = Math.min(safeH - 1, Math.max(0, Math.round((clampedYNorm / 1000) * safeH)));

  return { x, y };
}
