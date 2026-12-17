import assert from 'node:assert/strict'
import test from 'node:test'
import { addDependency, dependenciesFor, parseWorkspace, removeMember } from '../src/graph.ts'
import type { TaskDocument, TaskTree } from '../src/graph.ts'

function fixture(): TaskTree {
  return {
    id: 'first', name: '产品开发',
    nodes: ['a', 'b', 'c', 'd'].map(docId => ({ docId, title: docId, x: 0, y: 0 })),
    edges: [],
  }
}

test('rejects self loops, duplicate edges, missing endpoints and indirect cycles', () => {
  const tree = fixture()
  addDependency(tree, { source: 'a', target: 'b', kind: 'soft' })
  addDependency(tree, { source: 'b', target: 'c', kind: 'hard' })
  assert.throws(() => addDependency(tree, { source: 'c', target: 'a', kind: 'soft' }), /循环/)
  assert.throws(() => addDependency(tree, { source: 'a', target: 'a', kind: 'hard' }), /循环/)
  assert.throws(() => addDependency(tree, { source: 'a', target: 'b', kind: 'hard' }), /已存在/)
  assert.throws(() => addDependency(tree, { source: 'x', target: 'c', kind: 'hard' }), /两端/)
  assert.equal(tree.edges.length, 2)
})

test('all hard predecessors must be complete, with independent soft warnings and tree membership', () => {
  const first = fixture()
  const second = { ...fixture(), id: 'second' }
  addDependency(first, { source: 'a', target: 'd', kind: 'hard' })
  addDependency(first, { source: 'b', target: 'd', kind: 'hard' })
  addDependency(first, { source: 'c', target: 'd', kind: 'soft' })
  addDependency(second, { source: 'a', target: 'd', kind: 'soft' })
  const documents: Record<string, TaskDocument> = {}
  assert.equal(dependenciesFor(first, 'd', documents).hard.length, 2)
  assert.equal(dependenciesFor(second, 'd', documents).hard.length, 0)
  documents.a = { id: 'a', title: 'A', path: '/A', status: 'done' }
  assert.deepEqual(dependenciesFor(first, 'd', documents).hard.map(edge => edge.source), ['b'])
  assert.equal(dependenciesFor(second, 'd', documents).soft.length, 0)
  documents.b = { id: 'b', title: 'B', path: '/B', status: 'done' }
  assert.deepEqual(dependenciesFor(first, 'd', documents).hard, [])
  assert.deepEqual(dependenciesFor(first, 'd', documents).soft.map(edge => edge.source), ['c'])
})

test('removes only edges incident to the removed member', () => {
  const tree = fixture()
  addDependency(tree, { source: 'a', target: 'b', kind: 'soft' })
  addDependency(tree, { source: 'b', target: 'd', kind: 'hard' })
  addDependency(tree, { source: 'c', target: 'd', kind: 'hard' })
  removeMember(tree, 'b')
  assert.deepEqual(tree.nodes.map(node => node.docId), ['a', 'c', 'd'])
  assert.deepEqual(tree.edges, [{ source: 'c', target: 'd', kind: 'hard' }])
})

test('rejects malformed persisted workspace instead of replacing it with empty data', () => {
  assert.deepEqual(parseWorkspace(null), { version: 1, trees: [] })
  assert.throws(() => parseWorkspace({ version: 2, trees: [] }), /格式/)
  assert.throws(() => parseWorkspace({ version: 1, trees: [{ ...fixture(), viewport: { x: 0, y: 0, zoom: 0 } }] }), /配置/)
  assert.throws(() => parseWorkspace({ version: 1, trees: [fixture(), fixture()] }), /配置/)
  assert.throws(() => parseWorkspace({ version: 1, trees: [{ ...fixture(), edges: [{ source: 'a', target: 'x', kind: 'hard' }] }] }), /依赖/)
})

test('explicit removal does not resurrect legacy overrides when the member rejoins', () => {
  const t = fixture()
  t.childKinds = {'a:b':'hard','c:a':'soft','c:d':'hard'}
  removeMember(t,'a')
  assert.deepEqual(t.childKinds,{'c:d':'hard'})
})
