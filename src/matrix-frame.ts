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
