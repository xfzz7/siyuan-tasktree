import type { Box } from './canvas-projection'
import type { Point, Viewport } from './graph'

type Size = Pick<Box, 'width' | 'height'>
const gap = 18
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(n, hi))

/** Screen gutters are in CSS pixels; positions and dimensions are in graph units. */
export function visibleRegion(size: Size, view: Viewport): Box {
  const inset = Math.min(16, size.width / 8)
  const top = Math.min(72, size.height / 4), bottom = Math.min(46, size.height / 6)
  return { x: (inset - view.x) / view.zoom, y: (top - view.y) / view.zoom,
    width: (size.width - inset * 2) / view.zoom, height: (size.height - top - bottom) / view.zoom }
}

/** Nearest free top-left, preferring full visibility. Oversized groups anchor by their header.
 * For a fixed x, each colliding obstacle forbids an open interval of y coordinates.
 * Availability changes only at the obstacle edges; no huge grid walks or tail-node bias. */
export function initialPlacement(area: Box, size: Size, obstacles: readonly Box[]): Point {
  const maxX = area.x + Math.max(0, area.width - size.width)
  const maxY = area.y + Math.max(0, area.height - size.height)
  const cx = (area.x + maxX) / 2, cy = (area.y + maxY) / 2
  function search(boxes: readonly Box[], inside: boolean) {
    let best: Point | undefined, score = Infinity
    const xs = new Set([cx, area.x, maxX])
    for (const box of boxes) {
      xs.add(box.x - size.width - gap)
      xs.add(box.x + box.width + gap)
    }
    for (const x of xs) {
      const dx = (x - cx) ** 2
      if ((inside && (x < area.x || x > maxX)) || dx >= score) continue
      const spans = boxes.filter(b => x > b.x - size.width - gap && x < b.x + b.width + gap)
        .map(b => [b.y - size.height - gap, b.y + b.height + gap]).sort((a, b) => a[0] - b[0])
      const consider = (y: number) => {
        if (inside && (y < area.y || y > maxY)) return
        const distance = dx + (y - cy) ** 2
        if (distance < score) { score = distance; best = { x, y } }
      }
      let lo = -Infinity, hi = -Infinity
      for (const [start, end] of spans) {
        if (start >= hi) {
          if (hi > lo) consider(hi)
          consider(start)
          lo = start; hi = end
        } else hi = Math.max(hi, end)
      }
      if (hi > lo) consider(hi)
      if (!spans.some(([a, b]) => cy > a && cy < b)) consider(cy)
    }
    return best
  }
  const nearby = obstacles.filter(b => b.x - gap <= maxX + size.width && b.x + b.width + gap >= area.x &&
    b.y - gap <= maxY + size.height && b.y + b.height + gap >= area.y)
  return search(nearby, true) ?? search(obstacles, false)!
}

/** Minimal screen pan to reveal a card (or the header of an oversized container). */
export function revealPan(area: Box, card: Box, zoom: number): Point {
  const x = clamp(card.x, area.x, area.x + Math.max(0, area.width - card.width))
  const y = clamp(card.y, area.y, area.y + Math.max(0, area.height - card.height))
  return { x: (x - card.x) * zoom, y: (y - card.y) * zoom }
}
