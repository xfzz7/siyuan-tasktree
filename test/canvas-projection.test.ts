import assert from 'node:assert/strict'
import test from 'node:test'
import { projectCanvas, containerHeader, containerPadding } from '../src/canvas-projection.ts'
import type { TaskTree } from '../src/graph.ts'

const tree: TaskTree = {
  id: 't', name: 't', nodes: [
    { docId: 'root', title: 'root', x: 0, y: 0 },
    { docId: 'group', title: 'group', x: 30, y: 80 },
    { docId: 'leaf', title: 'leaf', x: 60, y: 160 },
    { docId: 'outside', title: 'outside', x: 500, y: 0 },
  ], composition: [{source: 'leaf', target: 'group'}, {source: 'group', target: 'root'}],
  edges: [{source: 'leaf', target: 'outside', kind: 'soft'}, {source: 'group', target: 'outside', kind: 'hard'}],
}

test('nested boxes enclose their children and reserve their headers', () => {
  const projection = projectCanvas(tree)
  for (const [child, parent] of projection.parent) {
    const c = projection.boxes.get(child)!, p = projection.boxes.get(parent)!
    assert.ok(c.x >= p.x + containerPadding && c.y >= p.y + containerHeader)
    assert.ok(c.x + c.width <= p.x + p.width - containerPadding)
  }
})

test('folding projects external edges without changing real dependencies', () => {
  const projection = projectCanvas({ ...tree, collapsed: ['root', 'group'] })
  assert.deepEqual(projection.visible.map(n => n.docId), ['root', 'outside'])
  assert.deepEqual(projection.edgeGroups, [{source: 'root', target: 'outside', ids: ['leaf:outside', 'group:outside']}])
  assert.equal(tree.edges[0].source, 'leaf')
})

test('new automatic subtrees get non-overlapping initial positions while saved positions remain fixed', () => {
  const fresh: TaskTree = {
    id: 'fresh', name: 'fresh', nodes: [
      {docId:'root', title:'root', x:0, y:0},
      {docId:'a', title:'a', x:-276, y:0, automatic:true},
      {docId:'b', title:'b', x:-276, y:108, automatic:true},
      {docId:'a1', title:'a1', x:-552, y:0, automatic:true},
      {docId:'b1', title:'b1', x:-552, y:108, automatic:true},
    ], edges: [], composition: [
      {source:'a',target:'root'}, {source:'b',target:'root'},
      {source:'a1',target:'a'}, {source:'b1',target:'b'},
    ],
  }
  const projected = projectCanvas(fresh)
  const a = projected.boxes.get('a')!, b = projected.boxes.get('b')!
  assert.ok(a.x + a.width <= b.x, 'sibling containers do not overlap')
  assert.ok(projected.boxes.get('a1')!.y >= a.y + containerHeader)
  const saved = projectCanvas({...fresh, childPositions: {a: {x:-276,y:0}, a1: {x:-552,y:0}}})
  assert.deepEqual(saved.positions.get('a'), {x:-276,y:0})
  assert.deepEqual(saved.positions.get('a1'), {x:-552,y:0})
})
