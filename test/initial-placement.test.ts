import test from 'node:test'
import assert from 'node:assert/strict'
import { initialPlacement, revealPan, visibleRegion } from '../src/initial-placement.ts'

const card = { width: 192, height: 62 }
const box = (x: number, y: number, width = 192, height = 62) => ({ x, y, width, height })
const intersects = (a: ReturnType<typeof box>, b: ReturnType<typeof box>) =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y

test('panned and zoomed views ignore an outlier; no pan when visible', () => {
  for (const screen of [{ width: 1280, height: 720 }, { width: 375, height: 620 }]) {
    const view = { x: -1000, y: 750, zoom: .8 }
    const area = visibleRegion(screen, view)
    const center = initialPlacement(area, card, [])
    const near = { ...center, ...card }, far = box(4800, 2000)
    for (const blocks of [[near, far], [far, near]]) {
      const placed = { ...card, ...initialPlacement(area, card, blocks) }
      assert(!intersects(placed, near))
      assert.deepEqual(revealPan(area, placed, view.zoom), { x: 0, y: 0 })
    }
  }
})

test('when full, find the closest free edge then pan only enough to reveal', () => {
  const area = box(0, 0, 375, 300)
  const placed = { ...card, ...initialPlacement(area, card, [area, box(4800, 2000)]) }
  assert.equal(placed.x, (375 - card.width) / 2)
  assert([300 + 18, -card.height - 18].includes(placed.y))
  const delta = revealPan(area, placed, 0.5)
  assert.equal(delta.x, 0)
  assert.equal(Math.abs(delta.y), (card.height + 18) / 2)
})

test('uses the actual container footprint and leaves visible header for oversized group', () => {
  const area = box(120, -380, 320, 480), obstacle = box(140, -370)
  const size = { width: 740, height: 180 }
  const placed = { ...initialPlacement(area, size, [obstacle]), ...size }
  assert.equal(placed.x, area.x)
  assert(!intersects(placed, obstacle))
  assert.deepEqual(revealPan(area, placed, 1), { x: 0, y: 0 })
})

test('uses a narrow free gap between neighboring cards instead of an offscreen grid slot', () => {
  const area = box(0, 0, 611, 62)
  const blocks = [box(-15, 0), box(418, 0)]
  const placed = { ...card, ...initialPlacement(area, card, blocks) }
  assert(blocks.every(b => !intersects(b, placed)))
  assert.deepEqual(revealPan(area, placed, 1), { x: 0, y: 0 })
})
