import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { matrixFrame, matrixViewport } from '../src/matrix-frame.ts'

test('matrix first-fit contains all four quadrants including in a narrow canvas', () => {
  for (const [width, height] of [[960, 760], [350, 650], [1440, 450], [220, 300]]) {
    const v = matrixViewport(width, height)!
    assert.ok(v.x >= 0 && v.y >= 0)
    assert.ok(v.x + matrixFrame.width * v.zoom <= width)
    assert.ok(v.y + matrixFrame.height * v.zoom <= height)
  }
  assert.equal(matrixViewport(0, 600), undefined)
})
