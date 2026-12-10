import assert from 'node:assert/strict'
import test from 'node:test'
import { addDependency, aggregateTasks, dependenciesFor, hasExecutionDeadlock, withSubtasks } from '../src/graph.ts'
import type { TaskDocument, TaskTree } from '../src/graph.ts'

const doc = (id: string, status: TaskDocument['status'], ...ancestors: string[]): TaskDocument => ({ id, title: id, path: id, status, ancestors })
const fixture = () => Object.fromEntries([
  doc('root', 'done'), doc('small', 'todo', 'root'), doc('a', 'done', 'root', 'small'), doc('b', 'done', 'root', 'small'),
  doc('large', 'done', 'root'), ...Array.from({ length: 8 }, (_, i) => doc(`n${i}`, 'todo', 'root', 'large')),
].map(item => [item.id, item]))
const tree = (): TaskTree => ({ id: 't', name: 't', nodes: ['root', 'small', 'a', 'b', 'large', 'n0', 'other'].map(docId => ({docId, title: docId, x: 0, y: 0})), edges: [], composition: [{source:'small',target:'root'}, {source:'large',target:'root'}, {source:'a',target:'small'}, {source:'b',target:'small'}, {source:'n0',target:'large'}] })

test('recursive aggregates count leaves equally and revert when a leaf reopens', () => {
  const docs = fixture()
  assert.deepEqual(aggregateTasks(docs).root, { total: 10, done: 2, doing: 0, percent: 20, status: 'doing', composite: true })
  docs.a.status = 'todo'; docs.b.status = 'todo'
  assert.equal(aggregateTasks(docs).root.status, 'todo')
  docs.n0.status = 'doing'
  assert.equal(aggregateTasks(docs).root.status, 'doing')
  for (const value of Object.values(docs)) if (value.id === 'a' || value.id === 'b' || value.id.startsWith('n')) value.status = 'done'
  assert.equal(aggregateTasks(docs).root.status, 'done')
  docs.n0.status = 'todo'
  assert.equal(aggregateTasks(docs).root.status, 'doing')
})

test('structure changes reclassify tasks and use the atomic stored status when empty', () => {
  const docs = { p: doc('p', 'doing'), c: doc('c', 'done', 'p') }
  assert.equal(aggregateTasks(docs).p.status, 'done')
  delete (docs as Partial<typeof docs>).c
  assert.deepEqual(aggregateTasks(docs).p, { total: 1, done: 0, doing: 1, percent: 0, status: 'doing', composite: false })
})

test('hard and soft constraints inherit recursively and stay in tree context', () => {
  const docs = fixture()
  docs.other = doc('other', 'todo')
  const graph = tree()
  graph.edges = [{ source: 'other', target: 'root', kind: 'hard' }, { source: 'n0', target: 'small', kind: 'soft' }]
  assert.deepEqual(dependenciesFor(graph, 'a', docs).hard.map(e => e.source), ['other'])
  assert.deepEqual(dependenciesFor(graph, 'a', docs).soft.map(e => e.source), ['n0'])
  docs.other.status = 'done'
  assert.equal(dependenciesFor(graph, 'a', docs).hard.length, 0)
  assert.equal(dependenciesFor({ ...graph, edges: [] }, 'a', docs).soft.length, 0)
})

test('detects implicit hard deadlocks while retaining existing records', () => {
  const graph = tree()
  assert.throws(() => addDependency(graph, {source:'a', target:'root', kind:'hard'}), /死锁/)
  assert.throws(() => addDependency(graph, {source:'root', target:'a', kind:'hard'}), /死锁/)
  addDependency(graph, {source:'a', target:'root', kind:'soft'})
  assert.equal(hasExecutionDeadlock(graph), false)
  graph.edges.push({source:'root', target:'a', kind:'hard'})
  assert.equal(hasExecutionDeadlock(graph), true)
  assert.equal(graph.edges.length, 2)
})

test('excluding the last child unlocks the parent even while its native row remains', () => {
  const docs = { p: doc('p', 'doing'), c: doc('c', 'done', 'p') }
  const root = { docId: 'p', title: 'p', x: 0, y: 0 }
  const first: TaskTree = { id: 'first', name: 'first', nodes: [root], edges: [], excluded: ['c'] }
  const project = (...trees: TaskTree[]) => trees.map(tree => withSubtasks(tree, Object.values(docs)))
  assert.equal(aggregateTasks(docs, project(first)).p.composite, false)
  // Another effective parent-child relationship keeps the same shared status.
  const second = { ...first, id: 'second', excluded: [], collapsed: ['p'] }
  docs.c.status = 'archived'
  assert.equal(aggregateTasks(docs, project(first, second)).p.status, 'done')
  // A separately tracked child is not a composition edge without its parent.
  const independent = { ...second, nodes: [{ ...root, docId: 'c', title: 'c' }] }
  assert.equal(aggregateTasks(docs, project(first, independent)).p.composite, false)
  // Removing and re-adding the parent does not cancel a child's explicit exclusion.
  first.nodes = []
  first.nodes.push(root)
  assert.equal(aggregateTasks(docs, project(first)).p.composite, false)
  first.excluded = []
  assert.equal(aggregateTasks(docs, project(first)).p.composite, true)
  assert.equal(aggregateTasks({ p: docs.p }, project(first)).p.composite, false)
})

test('counts the same descendant only once across direct and nested tree relationships', () => {
  const docs = { p: doc('p', 'todo'), c: doc('c', 'todo', 'p'), g: doc('g', 'done', 'p', 'c') }
  const nodes = Object.keys(docs).map(docId => ({ docId, title: docId, x: 0, y: 0 }))
  const first: TaskTree = { id: 'first', name: 'first', nodes: nodes.slice(0, 1), edges: [] }
  const second: TaskTree = { ...first, id: 'second', nodes: [nodes[0], nodes[2]], excluded: ['c'] }
  const trees = [first, second].map(tree => withSubtasks(tree, Object.values(docs)))
  assert.deepEqual(aggregateTasks(docs, trees).p, { total: 1, done: 1, doing: 0, percent: 100, status: 'done', composite: true })
})
