import { test } from 'node:test'
import { strictEqual } from 'node:assert'
import { isDiscardableLegacyLayout } from '../src/legacy-layout.ts'

test('only known view data can be discarded from an old layout file', () => {
  strictEqual(isDiscardableLegacyLayout({ tree: { positions: { task: { x: 1, y: 2 } }, collapsed: ['task'], viewport: { x: 0, y: 0, zoom: 1 }, layout: { key: 'k', routes: { edge: [{ x: 1, y: 2 }] } } } }), true)
  strictEqual(isDiscardableLegacyLayout({ tree: { positions: {}, business: 'keep' } }), false)
  strictEqual(isDiscardableLegacyLayout({ tree: { positions: { task: { x: 1, y: 2, extra: 'keep' } } } }), false)
  strictEqual(isDiscardableLegacyLayout({ tree: { viewport: { x: 0, y: 0, zoom: 'bad' } } }), false)
  strictEqual(isDiscardableLegacyLayout(null), false)
})
