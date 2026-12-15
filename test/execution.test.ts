import assert from 'node:assert/strict'
import test from 'node:test'
import { boardStatus, executionByTree, urgency } from '../src/execution.ts'
import type { TaskDocument, TaskTree } from '../src/graph.ts'

const document = (id: string, status: TaskDocument['status'] = 'todo'): TaskDocument => ({ id, title: id, path: id, status })
const tree = (id: string, edges: TaskTree['edges']): TaskTree => ({ id, name: id, nodes: ['a', 'b'].map(docId => ({ docId, title: docId, x: 0, y: 0 })), edges })

test('board status gives completed and hard blockers precedence', () => {
  assert.equal(boardStatus('done', 'blocked'), '已完成')
  assert.equal(boardStatus('doing', 'blocked'), '被阻塞')
  assert.equal(boardStatus('todo', 'blocked'), '被阻塞')
  assert.equal(boardStatus('doing', 'executable'), '进行中')
  assert.equal(boardStatus('todo', 'executable'), '可开始')
  assert.equal(boardStatus('todo', 'not-applicable'), undefined)
})

test('global execution respects all tree scopes and ignores soft dependencies', () => {
  const docs = { a: document('a'), b: document('b') }
  const result = executionByTree([tree('x', [{source:'a', target:'b', kind:'soft'}]), tree('y', [{source:'a', target:'b', kind:'hard'}])], docs)
  assert.equal(result.b.local.x.status, 'executable')
  assert.equal(result.b.global.status, 'blocked')
  assert.deepEqual(result.b.global.blockers.map(item => [item.treeId, item.taskId]), [['y', 'a']])
  docs.a.status = 'done'
  assert.equal(executionByTree([tree('y', [{source:'a', target:'b', kind:'hard'}])], docs).b.global.status, 'executable')
  assert.equal(executionByTree([tree('y', [])], docs).a.global.status, 'not-applicable')
})

test('date-only deadline remains valid throughout the local calendar day', () => {
  const day = new Date(2026, 11, 8).getTime()
  assert.equal(urgency({ timestamp: day, hasTime: false }, new Date(2026, 11, 8, 23, 30).getTime()), 'urgent')
  assert.equal(urgency({ timestamp: day, hasTime: false }, new Date(2026, 11, 9).getTime()), 'overdue')
  assert.equal(urgency(null), 'unset')
  assert.equal(urgency({ timestamp: NaN, hasTime: true }), 'unset')
  assert.equal(urgency({ timestamp: day + 72 * 3600000, hasTime: true }, day), 'approaching')
})

test('composition inherits hard dependencies without itself blocking a parent', () => {
  const docs = { a: document('a'), b: document('b'), child: { ...document('child'), ancestors: ['b'] } }
  const graph = tree('x', [{ source: 'a', target: 'b', kind: 'hard' }])
  graph.nodes.push({ docId: 'child', title: 'child', x: 0, y: 0 })
  graph.composition = [{ source: 'child', target: 'b' }]
  assert.equal(executionByTree([graph], docs).child.global.status, 'blocked')
  graph.edges = []
  assert.equal(executionByTree([graph], docs).b.global.status, 'executable')
  docs.child.missing = true
  assert.equal(executionByTree([graph], docs).child.global.status, 'not-applicable')
})
