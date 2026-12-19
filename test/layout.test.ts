import assert from 'node:assert/strict'
import test from 'node:test'
import { edgeId, layoutKey, withSubtasks } from '../src/graph.ts'
import type { Dependency, Point, TaskTree } from '../src/graph.ts'
import { layoutGraph, taskNodeSize } from '../src/layout.ts'

const node = (docId: string) => ({ docId, title: docId, x: 40, y: 40 })
const soft = (source: string, target: string): Dependency => ({ source, target, kind: 'soft' })

test('fits a fan-out/fan-in graph with shortcuts and keeps isolated nodes below', async () => {
  const tree: TaskTree = {
    id: 'layout', name: '交叉依赖',
    nodes: ['review', 'draft', 'finish', 'test', 'spec', 'mobile', 'desktop', 'isolatedA', 'isolatedB', 'isolatedC'].map(node),
    edges: [
      soft('spec', 'draft'), soft('draft', 'review'), soft('draft', 'test'),
      soft('review', 'desktop'), soft('test', 'mobile'), soft('mobile', 'finish'),
      soft('desktop', 'finish'), soft('spec', 'finish'), soft('review', 'mobile'),
    ],
  }

  const result = await layoutGraph(tree)
  const { positions, routes } = result
  assert.deepEqual(await layoutGraph(tree), result)
  assert.equal(positions.size, tree.nodes.length)
  const { width, height } = taskNodeSize

  for (const edge of tree.edges) {
    const start = positions.get(edge.source)!
    const end = positions.get(edge.target)!
    assert.ok(end.x >= start.x + width)
    const route = routes[edgeId(edge)]
    assert.ok(route)
    const points = [{x:start.x + width, y:start.y + height / 2}, ...route, {x:end.x,y:end.y + height / 2}]
    for (let index = 1; index < points.length; index++) {
      const a = points[index - 1]
      const b = points[index]
      assert.ok(a.x === b.x || a.y === b.y, 'routes stay orthogonal')
      for (const [id, p] of positions) {
        if (id === edge.source || id === edge.target) continue
        const crosses = a.x === b.x
          ? a.x > p.x && a.x < p.x + width && Math.max(a.y, b.y) > p.y && Math.min(a.y, b.y) < p.y + height
          : a.y > p.y && a.y < p.y + height && Math.max(a.x, b.x) > p.x && Math.min(a.x, b.x) < p.x + width
        assert.equal(crosses, false, edgeId(edge) + ' crosses ' + id)
      }
    }
  }

  const graphBottom = Math.max(...tree.nodes.filter(n => !n.docId.startsWith('isolated')).map(n => positions.get(n.docId)!.y + height))
  for (const id of ['isolatedA', 'isolatedB', 'isolatedC']) assert.ok(positions.get(id)!.y > graphBottom)
  const placed = [...positions.values()]
  for (let i = 0; i < placed.length; i++) {
    for (const other of placed.slice(i+1)) {
      const p = placed[i]
      assert.ok(Math.abs(p.x - other.x) >= width || Math.abs(p.y - other.y) >= height, 'cards do not overlap')
    }
  }
})

test('layout handles single-node trees and packs isolated cards deterministically', async () => {
  assert.deepEqual((await layoutGraph({ nodes: [node('a')], edges: [] })).positions.get('a'), { x: 0, y: 0 })
  const { positions } = await layoutGraph({ nodes: ['a', 'b', 'c', 'd', 'e'].map(node), edges: [] })
  assert.equal(positions.get('a')!.y, positions.get('c')!.y)
  assert.ok(positions.get('d')!.y > positions.get('a')!.y)
  assert.ok(positions.get('b')!.x > positions.get('a')!.x)
})

test('lays out composition as nested containers without creating composition routes', async () => {
  const relation = { source: 'a', target: 'b' }
  const { positions, routes } = await layoutGraph({
    nodes: ['a', 'b'].map(node), edges: [soft('a', 'b')], composition: [relation],
  })
  assert.equal(positions.size, 2)
  assert.ok(!('composition:a:b' in routes))
  assert.ok(positions.get('a')!.x > positions.get('b')!.x)
  assert.ok(positions.get('a')!.y > positions.get('b')!.y)
})

test('stored routes apply only to the positions and edges that produced them', () => {
  const tree: TaskTree = { id: 'routes', name: '布线', nodes: ['a', 'b'].map(node), edges: [soft('a','b')] }
  const routes: Record<string, Point[]> = { 'a:b': [{ x: 80, y: 30 }] }
  tree.layout = { key: layoutKey(tree), routes }
  assert.deepEqual(withSubtasks(tree, []).layout?.routes, routes)
  tree.nodes[0].y += 15
  assert.equal(withSubtasks(tree, []).layout, undefined)
})

test('nested layout orders sibling subtrees using dependencies between their descendants', async () => {
  const { positions } = await layoutGraph({
    nodes: ['root', 'later', 'earlier', 'leaf'].map(node),
    composition: [{ source: 'later', target: 'root' }, { source: 'earlier', target: 'root' }, { source: 'leaf', target: 'earlier' }],
    edges: [{ source: 'leaf', target: 'later' }],
  })
  assert.ok(positions.get('earlier')!.x < positions.get('later')!.x)
})

test('nested layout packs sibling groups, respects cross-container edges and is stable', async () => {
  const nodes = ['root', 'A', 'B', ...Array.from({length: 8}, (_, i) => `a${i}`), 'b0', 'b1'].map(node)
  const composition = [{source:'A',target:'root'},{source:'B',target:'root'},
    ...Array.from({length: 8}, (_, i) => ({source:`a${i}`,target:'A'})),
    {source:'b0',target:'B'},{source:'b1',target:'B'}]
  const tree = {nodes, composition, edges:[soft('a0','a1'),soft('a1','b0'),soft('b0','b1')]}
  const first = await layoutGraph(tree)
  assert.deepEqual(await layoutGraph(tree), first)
  assert.ok(first.positions.get('A')!.x < first.positions.get('B')!.x)
  assert.ok(first.positions.get('a0')!.x < first.positions.get('a1')!.x)
  const coords = Array.from({length: 8}, (_, i) => first.positions.get(`a${i}`)!)
  assert.ok(new Set(coords.map(p => p.y)).size > 1, 'unconnected tasks are packed into rows')
})

test('folded layout moves hidden descendants together without using their expanded size', async () => {
  const tree = {nodes: [node('root'), node('group'), node('leaf'), node('other')],
    composition: [{source:'group',target:'root'},{source:'leaf',target:'group'}],
    edges:[soft('leaf','other')], collapsed:['group']}
  tree.nodes[1].x = 100; tree.nodes[1].y = 100
  tree.nodes[2].x = 150; tree.nodes[2].y = 200
  const result = await layoutGraph(tree)
  assert.equal(result.positions.size, 4)
  assert.ok(result.positions.get('group')!.x < result.positions.get('other')!.x)
  assert.equal(result.positions.get('leaf')!.x - result.positions.get('group')!.x, 50)
  assert.equal(result.positions.get('leaf')!.y - result.positions.get('group')!.y, 100)
})

test('five levels of nesting retain valid geometry and sibling separation', async () => {
  const { projectCanvas } = await import('../src/canvas-projection.ts')
  const nodes = Array.from({length: 5}, (_, i) => node(`g${i}`)).concat(Array.from({length: 12}, (_, i) => node(`n${i}`)))
  const composition = Array.from({length: 4}, (_, i) => ({source:`g${i+1}`,target:`g${i}`}))
    .concat(Array.from({length: 12}, (_, i) => ({source:`n${i}`,target:'g4'})))
  const tree: TaskTree = {id:'deep',name:'deep',nodes,composition,edges:[soft('n0','n1'),soft('n1','n2')]}
  const result = await layoutGraph(tree)
  const arranged = {...tree, nodes:tree.nodes.map(n => ({...n,...result.positions.get(n.docId)}))}
  const view = projectCanvas(arranged)
  for (const [id, parent] of view.parent) {
    const child = view.boxes.get(id)!, box = view.boxes.get(parent)!
    assert.ok(child.x >= box.x + 24 && child.y >= box.y + 72)
    assert.ok(child.x + child.width <= box.x + box.width - 24)
    assert.ok(child.y + child.height <= box.y + box.height - 24)
  }
  for (const siblings of view.children.values()) for (let i = 0; i < siblings.length; i++) for (const other of siblings.slice(i + 1)) {
    const a = view.boxes.get(siblings[i])!, b = view.boxes.get(other)!
    assert.ok(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y)
  }
})
