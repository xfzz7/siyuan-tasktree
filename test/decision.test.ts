import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { calculateDecisions, effectiveDeadline, urgencyCoordinate } from '../src/decision.ts'

test('importance and deadline propagate once by shortest hard path and revert on removal', () => {
  const tasks = [{ id: 'a', importance: '低' as const }, { id: 'b', importance: '高' as const, deadline: 123 }, { id: 'c' }]
  const edges = [{ source: 'a', target: 'b', kind: 'hard' as const }, { source: 'a', target: 'c', kind: 'hard' as const }, { source: 'c', target: 'b', kind: 'hard' as const }]
  const a = calculateDecisions(tasks, [...edges, edges[0]]).get('a')!
  assert.ok(Math.abs(a.importance! - (72.25 + 3 * Math.log(2))) < 1e-8)
  assert.equal(a.downstreamCount, 1); assert.equal(a.deadline, 123); assert.equal(a.deadlineSource, 'b')
  assert.equal(calculateDecisions(tasks, []).get('a')!.importance, 20)
})
test('unknown, completed, soft and cycles retain their semantics', () => {
  const tasks = [{ id: 'a' }, { id: 'b', importance: '高' as const, finished: true }, { id: 'c', importance: '中' as const }]
  const edge = (target: string, kind: 'hard' | 'soft' = 'hard') => ({ source: 'a', target, kind })
  assert.equal(calculateDecisions(tasks, [edge('b'), edge('c', 'soft')]).get('a')!.importance, undefined)
  assert.throws(() => calculateDecisions(tasks, [edge('c'), { source: 'c', target: 'a', kind: 'hard' }]), /循环/)
})
test('continuous monotonic urgency mapping and local date end', () => {
  const now = Date.now(), hours = [-100, -1, 0, 1, 24, 72, 168, 720, 10000]
  const points = hours.map(h => urgencyCoordinate(now + h * 3600000, now))
  for (let i = 1; i < points.length; i++) assert.ok(points[i] < points[i - 1])
  assert.ok(Math.abs(points[5] - 0.5) < 1e-12)
  for (const h of [0, 24, 72, 168, 720]) assert.ok(Math.abs(urgencyCoordinate(now + h * 3600000 - 1, now) - urgencyCoordinate(now + h * 3600000 + 1, now)) < 1e-6)
  const date = new Date(2026, 11, 10, 0, 0, 0)
  assert.equal(effectiveDeadline({ timestamp: date.getTime(), hasTime: false }), new Date(2026, 11, 10, 23, 59, 59, 999).getTime())
})

test('projection deduplicates shared tasks and relations, retains trees and inherits aggregate blockers', async () => {
  const { projectDecisions } = await import('../src/decision-projection.ts')
  const docs = Object.fromEntries(['a', 'parent', 'child'].map(id => [id, { id, title: id, path: '', status: 'todo', ...(id === 'child' ? { ancestors: ['parent'], attributes: { importance: '高' } } : {}) }]))
  const nodes = Object.keys(docs).map(docId => ({ docId, title: docId, x: 0, y: 0 }))
  const tree = { id: 'one', name: 'one', nodes, edges: [{ source: 'a', target: 'parent', kind: 'hard' as const }], composition: [{ source: 'child', target: 'parent' }] }
  const two = { ...tree, id: 'two' }
  const p = projectDecisions([tree, two], [tree, two], docs)
  assert.equal(p.tasks.length, 3)
  assert.deepEqual(p.relations[0].treeIds, ['one', 'two'])
  assert.equal(p.effective.filter(e => e.source === 'a' && e.target === 'child').length, 1)
  assert.equal(p.execution.child.global.status, 'blocked')
  assert.equal(p.decisions.get('a')!.downstreamCount, 1)
})

test('nearby points group deterministically without crossing regions', async () => {
  const { groupDecisionPoints } = await import('../src/decision-layout.ts')
  const points = [{ id: 'a', x: 779, y: 389, region: 'later:important' }, { id: 'b', x: 778, y: 389, region: 'later:important' }, { id: 'c', x: 781, y: 389, region: 'urgent:important' }]
  const groups = groupDecisionPoints(points)
  assert.deepEqual(groups.map(g => g.ids), [['a', 'b'], ['c']])
  assert.deepEqual(groupDecisionPoints([...points].reverse()), groups)
})

test('multilevel decay, cap, unknown propagation, finished edges and low value fan-out', () => {
  const tasks = [{ id: 'root', importance: '高' as const }, { id: 'mid' }, { id: 'end', importance: '高' as const, deadline: 50 }, ...Array.from({ length: 40 }, (_, i) => ({ id: `l${i}`, importance: '低' as const, deadline: 100 + i }))]
  const edges = [{ source: 'root', target: 'mid', kind: 'hard' as const }, { source: 'mid', target: 'end', kind: 'hard' as const }, ...tasks.slice(3).map(t => ({ source: 'root', target: t.id, kind: 'hard' as const }))]
  const result = calculateDecisions(tasks, edges)
  assert.equal(result.get('mid')!.importance, 85 * 0.85 + 3 * Math.log(2))
  assert.equal(result.get('mid')!.deadline, 50)
  assert.equal(result.get('root')!.deadline, 50)
  assert.equal(result.get('root')!.reachBonus, 10)
  assert.equal(result.get('root')!.importance, 95)
  assert.equal(calculateDecisions([{ id: 'only', importance: '高' }], []).get('only')!.importance, 85)
  assert.equal(calculateDecisions([{ id: 'a' }, { id: 'b', importance: '高', finished: true }], [{ source: 'a', target: 'b', kind: 'hard' }]).get('a')!.importance, undefined)
})

test('full network scoring precedes display filters and global hard blocker remains visible in local scope', async () => {
  const { projectDecisions } = await import('../src/decision-projection.ts')
  const docs = { a: { id:'a', title:'privacy',path:'',status:'todo' as const,attributes:{importance:'低' as const} }, b: {id:'b',title:'review',path:'',status:'todo' as const,attributes:{importance:'高' as const}}, c:{id:'c',title:'other',path:'',status:'todo' as const} }
  const nodes = (ids: string[]) => ids.map(docId => ({docId,title:docId,x:0,y:0}))
  const local = {id:'local',name:'local',nodes:nodes(['a','b']),edges:[{source:'a',target:'b',kind:'hard' as const}]}
  const other = {id:'other',name:'other',nodes:nodes(['a','c']),edges:[{source:'c',target:'a',kind:'hard' as const}]}
  const p = projectDecisions([local], [local,other], docs)
  assert.equal(p.execution.a.global.status, 'blocked')
  assert.ok(p.decisions.get('a')!.importance! > 70)
  assert.equal(p.tasks.length, 2)
})

test('aggregate prerequisite transmits the explicit constraint to its child, not composition alone', async () => {
  const { projectDecisions } = await import('../src/decision-projection.ts')
  const docs = { parent:{id:'parent',title:'parent',path:'',status:'todo' as const}, child:{id:'child',title:'child',path:'',status:'todo' as const,ancestors:['parent']}, target:{id:'target',title:'target',path:'',status:'todo' as const,attributes:{importance:'高' as const}} }
  const nodes = Object.keys(docs).map(docId => ({docId,title:docId,x:0,y:0}))
  const tree = {id:'t',name:'t',nodes,edges:[{source:'parent',target:'target',kind:'hard' as const}],composition:[{source:'child',target:'parent'}]}
  const p = projectDecisions([tree], [tree], docs)
  assert.ok(p.decisions.get('child')!.importance! > 70)
  const noDependency = { ...tree, edges: [] }
  assert.equal(projectDecisions([noDependency], [noDependency], docs).decisions.get('child')!.importance, undefined)
})

test('cross-tree cycle aborts suggestions without losing original data or blocker details', async () => {
  const { projectDecisionInputs, projectDecisions } = await import('../src/decision-projection.ts')
  const due = { timestamp: Date.UTC(2026, 11, 12, 5), hasTime: true }
  const docs = {
    a: { id: 'a', title: 'A', path: '', status: 'todo' as const, attributes: { importance: '低' as const } },
    b: { id: 'b', title: 'B', path: '', status: 'todo' as const },
    c: { id: 'c', title: 'Unrelated', path: '', status: 'todo' as const, attributes: { importance: '高' as const, due } },
  }
  const tree = (id: string, source: string, target: string) => ({
    id, name: id, nodes: [source, target, 'c'].map(docId => ({ docId, title: docId, x: 0, y: 0 })),
    edges: [{ source, target, kind: 'hard' as const }],
  })
  const trees = [tree('one', 'a', 'b'), tree('two', 'b', 'a')]
  for (const t of trees) assert.doesNotThrow(() => projectDecisions([t], trees, docs))
  assert.throws(() => projectDecisions(trees, trees, docs), /循环/)
  const projection = projectDecisionInputs(trees, trees, docs)
  assert.equal(projection.tasks.length, 3)
  assert.equal(projection.relations.length, 2)
  assert.equal(projection.execution.a.global.status, 'blocked')
  assert.equal(projection.execution.b.global.status, 'blocked')
  assert.equal(projection.execution.c.global.status, 'executable')
  const raw = calculateDecisions(projection.tasks, [])
  assert.equal(raw.get('a')?.base, 20)
  assert.equal(raw.get('a')?.ownDeadline, undefined)
  assert.equal(raw.get('c')?.base, 85)
  assert.equal(raw.get('c')?.ownDeadline, due.timestamp)
})
