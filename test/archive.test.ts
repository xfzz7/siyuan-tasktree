import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { archivedTaskIds, withoutArchived } from '../src/archive.ts'
import { aggregateTasks, childProgress, dependenciesFor } from '../src/graph.ts'
import { boardStatus, executionByTree } from '../src/execution.ts'
import type { TaskDocument, TaskTree } from '../src/graph.ts'

const node = (docId: string) => ({ docId, title: docId, x: 0, y: 0 })
const doc = (id: string, status: TaskDocument['status'], ancestors?: string[]): TaskDocument =>
  ({ id, title: id, path: '', status, ancestors })

test('an archived task is hidden in all trees while still completing prerequisites and progress', () => {
  const docs: Record<string, TaskDocument> = { parent: doc('parent','todo'), a: doc('a','archived',['parent']), b: doc('b','todo',['parent']), target: doc('target','todo') }
  const tree: TaskTree = {
    id: 'project', name: 'Project', nodes: Object.keys(docs).map(node), edges: [{ source: 'a', target: 'target', kind: 'hard' }],
    composition: [{ source: 'a', target: 'parent' }, { source: 'b', target: 'parent' }],
  }
  const other: TaskTree = { id: 'other', name: 'Other', nodes: [node('a')], edges: [] }
  const hidden = archivedTaskIds(tree, id => docs[id]?.status)
  assert.deepEqual([...hidden], ['a'])
  assert.deepEqual([...archivedTaskIds(other, id => docs[id]?.status)], ['a'])
  const view = withoutArchived(tree, hidden)
  assert.deepEqual(view.nodes.map(n => n.docId), ['parent', 'b', 'target'])
  assert.equal(view.edges.length, 0)
  assert.equal(tree.nodes.length, 4)
  assert.equal(tree.edges.length, 1)
  assert.deepEqual(childProgress(tree, 'parent', docs), { total: 2, done: 1 })
  assert.equal(aggregateTasks(docs).parent.percent, 50)
  assert.equal(dependenciesFor(tree, 'target', docs).hard.length, 0)
  assert.equal(executionByTree([tree, other], docs).target.global.status, 'executable')
  assert.equal(boardStatus('archived', 'not-applicable'), '已归档')
  docs.a.status = 'done'
  assert.equal(archivedTaskIds(tree, id => docs[id]?.status).size, 0)
  assert.equal(archivedTaskIds(other, id => docs[id]?.status).size, 0)
})

test('hiding a completed container does not hide a separately visible child', () => {
  const tree: TaskTree = {
    id: 'project', name: 'Project', nodes: ['root', 'container', 'child'].map(node), edges: [],
    composition: [{ source: 'container', target: 'root' }, { source: 'child', target: 'container' }],
  }
  const visual = withoutArchived(tree, new Set(['container']))
  assert.deepEqual(visual.composition, [{ source: 'child', target: 'root' }])
  assert.deepEqual(tree.composition, [{ source: 'container', target: 'root' }, { source: 'child', target: 'container' }])
})
