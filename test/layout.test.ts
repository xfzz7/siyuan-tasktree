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
  assert.deepEqual(routes, {})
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
