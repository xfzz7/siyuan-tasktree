import test from 'node:test'
import assert from 'node:assert/strict'
import { attributeCell, readTaskAttributes } from '../src/task-attributes.ts'

const fields = { importance: 'i', scheduled: 's', due: 'd', duration: 'n', execution: 'e', blockers: 'b', urgency: 'u', composite: 'c' }
test('native fields preserve empty, zero, and a date range', () => {
  const scheduled = { timestamp: 1000, hasTime: true, end: 5000 }
  const cells = new Map([['s', attributeCell('scheduled', scheduled)], ['n', attributeCell('duration', 0)]])
  assert.deepEqual(readTaskAttributes({ id: 'r', cells }, fields), { importance: undefined, scheduled, due: undefined, duration: 0 })
  assert.equal(attributeCell('importance', undefined).mSelect?.length, 0)
  assert.throws(() => attributeCell('duration', -1), /非负/)
  assert.throws(() => attributeCell('due', { timestamp: 10, hasTime: false, end: 1 }), /日期/)
})
