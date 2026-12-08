import assert from 'node:assert/strict'
import test from 'node:test'
import { childProgress, withSubtasks } from '../src/graph.ts'
import type { TaskDocument, TaskTree } from '../src/graph.ts'

test('a remembered unavailable explicit child still contributes to parent progress', () => {
  const parent: TaskDocument = { id: 'p', title: 'parent', path: '/p', status: 'todo', ancestors: ['box'] }
  const child: TaskDocument = { id: 'c', title: 'child', path: '', status: 'done', ancestors: ['box', 'p'] }
  const tree: TaskTree = { id: 't', name: 'tree', nodes: [
    { docId: 'p', title: 'parent', x: 0, y: 0 },
    { docId: 'c', title: 'child', x: 0, y: 100 },
  ], edges: [], missingDocuments: [child] }
  const graph = withSubtasks(tree, [parent])
  assert.deepEqual(graph.composition, [{ source: 'c', target: 'p' }])
  assert.deepEqual(childProgress(graph, 'p', { p: parent }), { done: 0, total: 1 })
  // A live moved document takes precedence over stale recovery data.
  assert.deepEqual(withSubtasks(tree, [parent, { ...child, ancestors: ['box'] }]).composition, [])
})

test('unavailable completed children do not falsely complete their aggregate', async () => {
  const { aggregateTasks } = await import('../src/graph.ts')
  const parent: TaskDocument = { id: 'p', title: 'parent', path: '/p', status: 'done' }
  const child: TaskDocument = { id: 'c', title: 'child', path: '', status: 'done', ancestors: ['p'], missing: true }
  assert.equal(aggregateTasks({ p: parent, c: child }).p.status, 'todo')
  assert.equal(aggregateTasks({ p: parent, c: { ...child, missing: undefined, path: '/c' } }).p.status, 'done')
})
