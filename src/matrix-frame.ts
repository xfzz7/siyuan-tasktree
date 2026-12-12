import { DECISION } from './decision.ts'
import type { Viewport } from './graph'

export const matrixFrame = { width: 1360, height: 850, left: 230, top: 80, plotWidth: 1100, plotHeight: 620 }

/** Fit the actual axes, not Vue Flow's asynchronously measured node bounds. */
export function matrixViewport(width: number, height: number): Viewport | undefined {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return
  const side = Math.min(28, width * .05)
  const top = Math.min(76, height * .2)
  const bottom = Math.min(44, height * .13)
  const zoom = Math.max(.15, Math.min(1.1, (width - side * 2) / matrixFrame.width, (height - top - bottom) / matrixFrame.height))
  return { x: (width - matrixFrame.width * zoom) / 2, y: top + (height - top - bottom - matrixFrame.height * zoom) / 2, zoom }
}

// Leave room for a 28px marker on either side of the divider, even at 72h ± 1ms.
export function urgencyX(value: number) {
  const half = matrixFrame.plotWidth / 2
  const offset = value >= .5 ? half : 0
  const fraction = value >= .5 ? 2 * value - 1 : 2 * value
  return matrixFrame.left + offset + 18 + fraction * (half - 36)
}

// Scores in [50,85) cannot occur. Compress that gap and use the upper
// half for high, one quarter each for medium and low. Insets clear headers.
export function importanceY(score: number) {
  const { 高: high, 中: medium, 低: low } = DECISION.importance
  const split = DECISION.importanceBoundary
  const { top, plotHeight } = matrixFrame
  const mid = top + plotHeight / 2
  const usable = plotHeight / 2 - 106
  if (score >= split) return mid - 52 - usable * Math.max(0, score - high) / (100 - high)
  const fraction = score >= medium ? 1 + (score - medium) / (split - medium) : (score - low) / (medium - low)
  return top + plotHeight - 52 - usable * fraction / 2
}
