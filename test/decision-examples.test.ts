import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { calculateDecisions, urgencyCoordinate } from '../src/decision.ts'
import { projectDecisions } from '../src/decision-projection.ts'
import type { TaskDocument, TaskTree } from '../src/graph.ts'

const hour = 3_600_000
const now = Date.UTC(2026, 0, 1)
const hard = (source: string, target: string) => ({ source, target, kind: 'hard' as const })

test('README: a low prerequisite protects a high goal due in 36 hours, not a soft reminder', () => {
  const tasks = [{ id: 'privacy', importance: '低' as const }, { id: 'review', importance: '高' as const, deadline: now + 36 * hour }]
  const edge = hard('privacy', 'review')
  const result = calculateDecisions(tasks, [edge]).get('privacy')!
  assert.equal(result.base, 20)
  assert.equal(result.ownDeadline, undefined)
  assert.equal(result.importance, 88)
  assert.equal(result.deadline, tasks[1].deadline)
  assert.equal(urgencyCoordinate(result.deadline!, now), .65)
  assert.deepEqual(calculateDecisions(tasks, [{ ...edge, kind: 'soft' }]), calculateDecisions(tasks, []))
})

test('decision guide: exact anchors and both compressed tails', () => {
  for (const [h, x] of [[-24, .95], [0, .9], [24, .7], [72, .5], [168, .35], [720, .15], [1440, .15 / (1 + Math.log(2))]]) {
    assert.ok(Math.abs(urgencyCoordinate(now + h * hour, now) - x) < 1e-12)
  }
})

test('decision guide: a shared diamond, a soft shortcut, an archived branch and a scope change', () => {
  const docs: Record<string, TaskDocument> = {}
  for (const id of 'ABCDE') docs[id] = { id, title: id, path: '', status: 'todo' }
  const due = (h: number) => ({ timestamp: now + h * hour, hasTime: true })
  docs.C.attributes = { importance: '中', due: due(24) }
  docs.D.attributes = { importance: '高', due: due(72) }
  docs.E.attributes = { importance: '高', due: due(1) }
  docs.E.status = 'archived'
  const tree = (id: string, members: string, edges: TaskTree['edges']): TaskTree => ({
    id, name: id, nodes: [...members].map(docId => ({ docId, title: docId, x: 0, y: 0 })), edges,
  })
  const one = tree('1', 'ABDE', [hard('A', 'B'), hard('A', 'E'), { source: 'A', target: 'D', kind: 'soft' }])
  const two = tree('2', 'ABCD', [hard('B', 'D'), hard('A', 'C'), hard('C', 'D')])
  const trees = [one, two]
  const local = projectDecisions([one], trees, docs).decisions.get('A')!
  assert.equal(local.importance, undefined)
  assert.equal(local.deadline, undefined)
  const all = projectDecisions(trees, trees, docs).decisions.get('A')!
  assert.equal(all.weight, 1.5)
  assert.equal(all.downstreamCount, 2)
  assert.equal(all.importance?.toFixed(2), '89.09')
  assert.equal(all.importanceSource, 'D')
  assert.equal(all.deadlineSource, 'C')
  assert.equal(all.deadline, due(24).timestamp)
})
