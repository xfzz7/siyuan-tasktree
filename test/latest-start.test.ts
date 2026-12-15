// Design experiment for #10 only. Not imported by the plugin or persisted.
import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { calculateDecisions, urgencyCoordinate } from '../src/decision.ts'
import type { DecisionEdge, DecisionTask } from '../src/decision.ts'
import { topologicalOrder } from '../src/topology.ts'
import { projectDecisionInputs } from '../src/decision-projection.ts'
import type { TaskDocument, TaskTree } from '../src/graph.ts'

type Estimate = DecisionTask & { remainingMinutes?: number; composite?: boolean }
const minute = 60_000
const hour = 60 * minute

// Input is the expanded hard graph. Composite milestones have zero own cost.
// An unknown on a dated path produces an optimistic bound, never a firm start.
function experiment(tasks: Estimate[], edges: DecisionEdge[]) {
  const active = new Map(tasks.filter(t => !t.finished).map(t => [t.id, t]))
  const next = new Map([...active.keys()].map(id => [id, new Set<string>()]))
  for (const edge of edges) if (edge.kind === 'hard' && active.has(edge.target)) next.get(edge.source)?.add(edge.target)
  const order = topologicalOrder(active.keys(), next)
  if (!order) throw new Error('循环依赖')
  const bounds = new Map<string, { finish: number; start: number; partial: boolean }>()
  for (const id of order.reverse()) {
    const t = active.get(id)!
    let finish = t.deadline ?? Infinity
    const remaining = t.composite ? 0 : t.remainingMinutes
    let partial = remaining === undefined
    for (const child of next.get(id)!) {
      const bound = bounds.get(child)
      if (!bound) continue
      finish = Math.min(finish, bound.start)
      partial ||= bound.partial
    }
    if (Number.isFinite(finish)) bounds.set(id, { finish, start: finish - (remaining ?? 0) * minute, partial })
  }
  return bounds
}

const hard = (source: string, target: string) => ({ source, target, kind: 'hard' as const })
const due = 80 * hour
const chain = [hard('a', 'b'), hard('b', 'd')]

test('serial: allow 10 hours, not just the first task; compare with the unchanged 72 h boundary', () => {
  const tasks = [{ id: 'a', remainingMinutes: 120 }, { id: 'b', remainingMinutes: 300 }, { id: 'd', deadline: due, remainingMinutes: 180 }]
  const a = experiment(tasks, chain).get('a')!
  assert.deepEqual(a, { finish: 72 * hour, start: 70 * hour, partial: false })
  const current = calculateDecisions(tasks, chain).get('a')!
  assert.equal(current.deadline, due)
  assert.ok(urgencyCoordinate(current.deadline!, 0) < .5 && urgencyCoordinate(a.start, 0) > .5)
})

test('fork/join: parallel paths compete, not sum; respect earlier own dates and ignore finished or soft edges', () => {
  const tasks = [{ id: 'a', remainingMinutes: 120 }, { id: 'b', remainingMinutes: 300 }, { id: 'c', remainingMinutes: 240 },
    { id: 'd', deadline: due, remainingMinutes: 180 }, { id: 'e', deadline: 1, finished: true }, { id: 'f', deadline: 2 }]
  const edges: DecisionEdge[] = [...chain, hard('a','c'), hard('c','d'), hard('a','e'), {source: 'a', target: 'f', kind: 'soft'}]
  assert.equal(experiment(tasks, edges).get('a')!.start, 70 * hour)
  assert.equal(experiment([...tasks.slice(1), { ...tasks[0], deadline: 60 * hour }], edges).get('a')!.start, 58 * hour)
})

test('missing duration differs from zero, no deadline means no bound, all unknown reproduces the current dates', () => {
  const tasks = [{ id: 'a' }, { id: 'b' }, { id: 'd', deadline: due }, { id: 'loose' }]
  const unknown = experiment(tasks, chain)
  for (const [id, current] of calculateDecisions(tasks, chain)) assert.equal(unknown.get(id)?.start, current.deadline)
  assert.equal(unknown.has('loose'), false)
  const withMinutes = [{ id: 'a', remainingMinutes: 60 }, { id: 'b' }, { id: 'd', deadline: due, remainingMinutes: 180 }]
  assert.deepEqual(experiment(withMinutes, chain).get('a'), { finish: 77 * hour, start: 76 * hour, partial: true })
  assert.equal(experiment(withMinutes.map(t => ({...t, remainingMinutes: t.remainingMinutes ?? 0})), chain).get('a')!.partial, false)
})

test('cross-tree shared task counted once; a composite estimate must not double its leaf effort', () => {
  const docs: Record<string, TaskDocument> = {}
  for (const id of 'apbd') docs[id] = { id, title: id, path: '', status: 'todo' }
  docs.d.attributes = { due: { timestamp: due, hasTime: true } }
  const nodes = (ids: string) => [...ids].map(docId => ({ docId, title: docId, x: 0, y: 0 }))
  const trees: TaskTree[] = [
    { id: '1', name: '1', nodes: nodes('apb'), composition: [{source: 'b', target: 'p'}], edges: [hard('a','p')] },
    { id: '2', name: '2', nodes: nodes('bd'), edges: [hard('b','d')] },
  ]
  const minutes: Record<string, number> = { a: 120, p: 9999, b: 300, d: 180 }
  const run = (scope: TaskTree[]) => {
    const { tasks, effective } = projectDecisionInputs(scope, trees, docs)
    return experiment(tasks.map(t => ({ ...t, composite: t.id === 'p', remainingMinutes: minutes[t.id] })), effective)
  }
  assert.equal(run([trees[0]]).has('a'), false)
  assert.equal(run(trees).get('a')!.start, 70 * hour)
})
