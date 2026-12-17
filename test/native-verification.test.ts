import { test } from 'node:test'
import assert from 'node:assert/strict'
import { verifyOperations } from '../src/native-verification.ts'

test('acknowledging only a prefix of the AV transaction cannot count as success', () => {
  const data = { type: 'relation', relation:{ blockIDs:['t', 'u'] } }
  const operations = [
    { avID:'db', action:'insertAttrViewBlock', srcs:[{itemID:'new'}] },
    { avID:'db', action:'updateAttrViewCell', rowID:'new', keyID:'trees', data },
    { avID:'db', action:'removeAttrViewBlock', srcIDs:['old'] },
  ]
  const old = {id:'old', cells:new Map()}
  const rows = new Map([['old',old]])
  const verify = () => verifyOperations(operations, new Map([['db',rows]]))
  assert.throws(verify)
  const fresh = {id:'new', cells:new Map()}
  rows.set('new', fresh)
  assert.throws(verify)
  fresh.cells.set('trees',{ type:'relation',relation:{blockIDs:['u','t']} })
  assert.throws(verify)
  rows.delete('old')
  assert.doesNotThrow(verify)
  fresh.cells.set('trees',{ type:'relation',relation:{blockIDs:['u','u']} })
  assert.throws(verify)
})
