import assert from 'node:assert/strict'
import test from 'node:test'
import { addDependency, childProgress, dependenciesFor, parseWorkspace, removeDependency, replaceMember, saveNodePosition, withSubtasks } from '../src/graph.ts'
import type { TaskDocument, TaskTree } from '../src/graph.ts'

const doc = (id: string, ...ancestors: string[]): TaskDocument => ({
  id, ancestors, title: id, path: '/' + [...ancestors, id].join('/'), status: 'todo',
})
const parent = doc('parent', 'notebook')
const child = doc('child', 'notebook', 'parent')
const grandchild = doc('grandchild', 'notebook', 'parent', 'child')
const next = doc('next', 'notebook', 'parent')
const unrelated = doc('unrelated', 'notebook')
const tree = (): TaskTree => ({
  id: 'tree', name: '任务树', nodes: [{ docId: 'parent', title: 'parent', x: 0, y: 0 }], edges: [],
})

test('all descendants join exactly once, through immediate parents, including later additions', () => {
  const saved = tree()
  saved.nodes.push({ docId: 'child', title: 'child', x: 276, y: 0 })
  const one = withSubtasks(saved, [parent, grandchild, child, unrelated])
  const two = withSubtasks(saved, [parent, grandchild, child, unrelated, next])
  assert.deepEqual(one.nodes.map(node => node.docId), ['parent', 'child', 'grandchild'])
  assert.deepEqual(two.nodes.map(node => node.docId), ['parent', 'child', 'next', 'grandchild'])
  assert.deepEqual(two.composition!.map(({ source, target }) => [source, target]), [
    ['child', 'parent'], ['next', 'parent'], ['grandchild', 'child'],
  ])
  assert.equal(two.nodes.find(node => node.docId === 'child')?.automatic, undefined)
  assert.equal(two.nodes.find(node => node.docId === 'next')?.automatic, true)
  assert.equal(saved.nodes.length, 2)
  assert.deepEqual(saved.edges, [])
  const pending = dependenciesFor(two, 'parent', { child, next })
  assert.equal(pending.hard.length, 0)
  assert.deepEqual(pending.soft, [])
  assert.deepEqual(childProgress(two, 'parent', { child: { ...child, status: 'done' } }), { done: 1, total: 2 })
  assert.deepEqual(dependenciesFor(two, 'next', { parent }), { hard: [], soft: [] })
})

test('moving a child follows the new hierarchy, preserving explicit membership and saved positions', () => {
  const saved = tree()
  saveNodePosition(saved, 'child', { x: 12, y: 31 })
  saved.childKinds = { 'parent:child': 'hard' }
  const before = withSubtasks(saved, [parent, child])
  assert.deepEqual(before.nodes[1], { docId: 'child', title: 'child', x: 12, y: 31, automatic: true })
  assert.deepEqual(before.edges[0], { source: 'child', target: 'parent', kind: 'hard', hierarchy: true })
  assert.equal(dependenciesFor(before, 'parent', { child }).hard.length, 1)
  assert.equal(dependenciesFor(before, 'parent', { child: { ...child, status: 'done' } }).hard.length, 0)
  // The retained legacy override is inherited by the child and is therefore
  // an existing deadlock; it remains visible rather than being discarded.
  assert.equal(dependenciesFor(before, 'child', { parent }).hard.length, 1)
  const moved = doc('child', 'notebook', 'unrelated')
  assert.deepEqual(withSubtasks(saved, [parent, moved]).nodes.map(node => node.docId), ['parent'])
  saved.nodes.push({ docId: 'child', title: 'child', x: 3, y: 4 })
  const after = withSubtasks(saved, [parent, moved])
  assert.equal(after.nodes.length, 2)
  assert.equal(after.edges.length, 0)
})

test('manual dependencies coexist with composition in either direction', () => {
  const saved = tree()
  saved.nodes.push({ docId: 'child', title: 'child', x: 0, y: 108 })
  const reverse = { source: 'parent', target: 'child', kind: 'hard' as const }
  saved.edges.push(reverse)
  const graph = withSubtasks(saved, [parent, child])
  assert.deepEqual(graph.edges, [reverse])
  assert.equal(graph.composition?.length, 1)
  assert.equal(dependenciesFor(graph, 'child', { parent }).hard.length, 1)
  saved.edges = [{ source: 'child', target: 'parent', kind: 'hard' }]
  assert.equal(dependenciesFor(withSubtasks(saved, [parent, child]), 'parent', { child }).hard.length, 1)
})

test('legacy hierarchy overrides retain precedence over matching manual edges', () => {
  const saved = tree()
  saved.edges = [{ source: 'child', target: 'parent', kind: 'soft' }]
  saved.childKinds = { 'parent:child': 'hard' }
  const graph = withSubtasks(saved, [parent, child])
  assert.deepEqual(graph.edges, [{ source: 'child', target: 'parent', kind: 'hard', hierarchy: true }])
  assert.equal(dependenciesFor(graph, 'parent', { child }).hard.length, 1)
  saved.edges[0].kind = 'hard'
  saved.childKinds['parent:child'] = 'soft'
  const soft = withSubtasks(saved, [parent, child])
  assert.equal(dependenciesFor(soft, 'parent', { child }).hard.length, 0)
  assert.equal(dependenciesFor(soft, 'parent', { child }).soft.length, 1)
})

test('removing a projected dependency removes its matching manual edge and legacy override', () => {
  const saved = tree()
  saved.nodes.push({ docId: 'child', title: 'child', x: 0, y: 108 })
  saved.edges = [{ source: 'child', target: 'parent', kind: 'soft' }]
  saved.childKinds = { 'parent:child': 'hard' }
  removeDependency(saved, 'child:parent')
  assert.deepEqual(withSubtasks(saved, [parent, child]).edges, [])
  assert.deepEqual(saved.childKinds, {})
  assert.deepEqual(saved.edges, [])

  // A moved child can expose the manual record while the old override is
  // dormant. Removing that edge must not resurrect it if the child moves back.
  saved.edges = [{ source: 'child', target: 'parent', kind: 'soft' }]
  saved.childKinds = { 'parent:child': 'hard' }
  assert.equal(withSubtasks(saved, [parent, doc('child', 'notebook')]).edges[0].kind, 'soft')
  removeDependency(saved, 'child:parent')
  assert.deepEqual(withSubtasks(saved, [parent, child]).edges, [])
})

test('accepts a saved manual edge whose endpoint is an automatic SiYuan document', () => {
  const saved = tree()
  saved.edges.push({ source: 'parent', target: '20261123000000-abcdefg', kind: 'soft' })
  assert.deepEqual(parseWorkspace({ version: 1, trees: [saved] }).trees[0].edges, saved.edges)
})

test('excluded branches stay hidden while explicit descendants remain and can be restored', () => {
  const saved = tree()
  saved.excluded = ['child']
  assert.deepEqual(withSubtasks(saved, [parent, child, grandchild, next]).nodes.map(node => node.docId), ['parent', 'next'])
  saved.nodes.push({ docId: 'grandchild', title: 'grandchild', x: 3, y: 4 })
  const kept = withSubtasks(saved, [parent, child, grandchild, next])
  assert.deepEqual(kept.nodes.map(node => node.docId), ['parent', 'grandchild', 'next'])
  assert.equal(kept.nodes.find(node => node.docId === 'grandchild')?.automatic, undefined)
  saved.excluded = []
  const restored = withSubtasks(saved, [parent, child, grandchild, next])
  assert.deepEqual(restored.nodes.map(node => node.docId), ['parent', 'grandchild', 'child', 'next'])
  assert.ok(restored.composition!.some(edge => edge.source === 'grandchild' && edge.target === 'child'))
})


test('replacing a missing explicit task rejects an existing automatic child without changing edges', () => {
  const saved = tree()
  saved.nodes.push({ docId: 'missing', title: 'missing', x: 20, y: 40 })
  saved.edges.push({ source: 'missing', target: 'parent', kind: 'hard' })
  const graph = withSubtasks(saved, [parent, child])
  assert.throws(() => replaceMember(saved, graph, 'missing', child), /当前树中的节点/)
  assert.equal(saved.nodes[1].docId, 'missing')
  assert.equal(saved.edges[0].source, 'missing')
  const replacement = doc('replacement', 'notebook')
  replaceMember(saved, graph, 'missing', replacement)
  assert.equal(saved.nodes[1].docId, 'replacement')
  assert.equal(saved.edges[0].source, 'replacement')
  assert.equal(saved.edges[0].kind, 'hard')
})


test('replacing a task cannot turn hidden dependencies into self loops or duplicates', () => {
  const saved = tree()
  saved.nodes.push({ docId: 'missing', title: 'missing', x: 1, y: 2 })
  saved.edges = [
    { source: 'missing', target: 'parent', kind: 'soft' },
    { source: 'replacement', target: 'parent', kind: 'hard' },
  ]
  assert.throws(() => replaceMember(saved, withSubtasks(saved, [parent]), 'missing', doc('replacement')), /依赖会重复/)
  assert.equal(saved.nodes[1].docId, 'missing')
  assert.equal(saved.edges[0].source, 'missing')
  saved.edges = [{ source: 'missing', target: 'replacement', kind: 'soft' }]
  assert.throws(() => replaceMember(saved, withSubtasks(saved, [parent]), 'missing', doc('replacement')), /指向自身/)
  assert.equal(saved.nodes[1].docId, 'missing')
})


test('unavailable automatic children retain hierarchy without replacing live moved documents', () => {
  const saved = tree()
  saved.missingDocuments = [child, grandchild]
  const graph = withSubtasks(saved, [parent])
  assert.deepEqual(graph.nodes.map(node => node.docId), ['parent', 'child', 'grandchild'])
  assert.equal(graph.nodes.find(node => node.docId === 'child')?.automatic, true)
  assert.deepEqual(graph.composition!.map(edge => [edge.source, edge.target]), [['child', 'parent'], ['grandchild', 'child']])
  const moved = doc('child', 'notebook', 'unrelated')
  assert.deepEqual(withSubtasks(saved, [parent, moved]).nodes.map(node => node.docId), ['parent'])
  saved.excluded = ['child']
  assert.deepEqual(withSubtasks(saved, [parent]).nodes.map(node => node.docId), ['parent'])
})


test('replacing an unavailable automatic child preserves its position and manual links', () => {
  const saved = tree()
  saved.missingDocuments = [child]
  saved.edges = [{ source: 'child', target: 'parent', kind: 'hard' }]
  const graph = withSubtasks(saved, [parent])
  const position = graph.nodes.find(node => node.docId === 'child')!
  replaceMember(saved, graph, 'child', doc('replacement'))
  assert.deepEqual(saved.nodes.find(node => node.docId === 'replacement'), {
    docId: 'replacement', title: 'replacement', x: position.x, y: position.y,
  })
  assert.ok(saved.excluded?.includes('child'))
  assert.deepEqual(saved.edges, [{ source: 'replacement', target: 'parent', kind: 'hard' }])
  assert.deepEqual(withSubtasks(saved, [parent, doc('replacement')]).nodes.map(node => node.docId), ['parent', 'replacement'])
})

test('an explicitly included descendant retains visible ancestor constraints across an excluded parent', () => {
  const saved = tree()
  saved.nodes.push({ docId: 'grandchild', title: 'grandchild', x: 3, y: 4 }, { docId: 'unrelated', title: 'unrelated', x: 8, y: 9 })
  saved.excluded = ['child']
  saved.edges = [{ source: 'unrelated', target: 'parent', kind: 'hard' }]
  const graph = withSubtasks(saved, [parent, child, grandchild, unrelated])
  assert.deepEqual(graph.composition, [{ source: 'grandchild', target: 'parent' }])
  assert.equal(dependenciesFor(graph, 'grandchild', { parent, child, grandchild, unrelated }).hard.length, 1)
  assert.throws(() => addDependency(graph, { source: 'grandchild', target: 'parent', kind: 'hard' }), /死锁/)
})
