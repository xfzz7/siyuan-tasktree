import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { archivedInEveryMembership, completedArchiveIds, withoutArchived } from '../src/archive.ts'
import { aggregateTasks, dependenciesFor } from '../src/graph.ts'
import type { TaskDocument, TaskTree } from '../src/graph.ts'

const node = (docId: string) => ({ docId, title: docId, x: 0, y: 0 })
const doc = (id: string, status: TaskDocument['status'], ancestors?: string[]): TaskDocument =>
  ({ id, title: id, path: '', status, ancestors })

test('archiving is a rendering filter that leaves task counts and hard dependencies untouched', () => {
  const docs = { parent: doc('parent','todo'), a: doc('a','done',['parent']), b: doc('b','todo',['parent']), target: doc('target','todo') }
  const tree: TaskTree = {
    id: 'project', name: 'Project', archived: ['a', 'b', 'no-longer-a-member'],
    nodes: Object.keys(docs).map(node), edges: [{ source: 'a', target: 'target', kind: 'hard' }],
    composition: [{ source: 'a', target: 'parent' }, { source: 'b', target: 'parent' }],
  }
  const aggregates = aggregateTasks(docs)
  const hidden = completedArchiveIds(tree, id => aggregates[id]?.status)
  assert.deepEqual([...hidden], ['a'])
  const view = withoutArchived(tree, hidden)
  assert.deepEqual(view.nodes.map(n => n.docId), ['parent', 'b', 'target'])
  assert.equal(view.edges.length, 0)
  assert.equal(tree.nodes.length, 4)
  assert.equal(tree.edges.length, 1)
  assert.equal(aggregates.parent.done, 1)
  assert.equal(aggregates.parent.total, 2)
  assert.equal(dependenciesFor(tree, 'target', docs, aggregates).hard.length, 0)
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

test('an all-tasks projection only hides a completed archived task if archived in every membership', () => {
  const a: TaskTree = { id: 'a', name: 'A', nodes: ['both','only-a','reopened'].map(node), edges: [], archived: ['both','only-a','reopened'] }
  const b: TaskTree = { id: 'b', name: 'B', nodes: ['both'].map(node), edges: [] }
  const status = (id: string) => id === 'reopened' ? 'todo' as const : 'done' as const
  assert.deepEqual([...archivedInEveryMembership([a], status)], ['both','only-a'])
  assert.deepEqual([...archivedInEveryMembership([a,b], status)], ['only-a'])
  assert.deepEqual([...archivedInEveryMembership([a,{ ...b, archived: ['both'] }], status)], ['both','only-a'])
})
