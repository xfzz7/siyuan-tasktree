import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { calculateDecisions, effectiveDeadline, urgencyCoordinate } from '../src/decision.ts'

test('importance and deadline propagate once across redundant hard paths and revert on removal', () => {
  const tasks = [{ id: 'a', importance: '低' as const }, { id: 'b', importance: '高' as const, deadline: 123 }, { id: 'c' }]
  const edges = [{ source: 'a', target: 'b', kind: 'hard' as const }, { source: 'a', target: 'c', kind: 'hard' as const }, { source: 'c', target: 'b', kind: 'hard' as const }]
  const a = calculateDecisions(tasks, [...edges, edges[0]]).get('a')!
  assert.equal(a.importance, 88)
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

test('multilevel inheritance, saturation, unknown propagation, finished edges and low value fan-out', () => {
  const tasks = [{ id: 'root', importance: '高' as const }, { id: 'mid' }, { id: 'end', importance: '高' as const, deadline: 50 }, ...Array.from({ length: 40 }, (_, i) => ({ id: `l${i}`, importance: '低' as const, deadline: 100 + i }))]
  const edges = [{ source: 'root', target: 'mid', kind: 'hard' as const }, { source: 'mid', target: 'end', kind: 'hard' as const }, ...tasks.slice(3).map(t => ({ source: 'root', target: t.id, kind: 'hard' as const }))]
  const result = calculateDecisions(tasks, edges)
  assert.equal(result.get('mid')!.importance, 88)
  assert.equal(result.get('mid')!.deadline, 50)
  assert.equal(result.get('root')!.deadline, 50)
  assert.equal(result.get('root')!.weight, 11)
  assert.equal(result.get('root')!.importance, 96)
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

test('only original ratings contribute weight, including at reconverging forks', () => {
  const tasks = [{ id: 'a' }, { id: 'b', importance: '低' as const }, { id: 'c', importance: '中' as const, deadline: 5 },
    { id: 'd', importance: '高' as const, deadline: 10 }, { id: 'e' }]
  const edges = ['ab','ac','bd','cd','ea'].map(([source, target]) => ({ source, target, kind: 'hard' as const }))
  const result = calculateDecisions(tasks, edges)
  for (const id of ['a', 'e']) {
    const d = result.get(id)!
    assert.equal(d.weight, 1.75)
    assert.equal(d.downstreamCount, 3)
    assert.equal(d.importanceSource, 'd')
    assert.equal(d.deadlineSource, 'c')
    assert.equal(d.importance, 85 + 15 * 1.75 / 5.75)
  }
  assert.deepEqual(calculateDecisions(tasks.reverse(), edges.reverse()), result)
})

test('high persists along long chains, only rated unfinished successors add weight', () => {
  const tasks = Array.from({length: 5000}, (_, i) => ({id: String(i), importance: i === 4999 ? '高' as const : undefined}))
  const edges = tasks.slice(1).map(({id}, i) => ({source:String(i), target:id, kind:'hard' as const}))
  assert.equal(calculateDecisions(tasks, edges).get('0')!.importance, 88)
  assert.equal(calculateDecisions(tasks.map(t => ({...t, finished:t.id === '300'})), edges).get('0')!.importance, undefined)
})

test('half saturation at four high targets, monotone weighted reach, no promotion by volume', () => {
  function fan(base: '中'|'低'|'高', level: '低'|'高', n: number) {
    const leaves = Array.from({length:n}, (_, i) => ({id:String(i), importance:level}))
    return calculateDecisions([{id:'x', importance:base}, ...leaves],
      leaves.map(t => ({source:'x', target:t.id, kind:'hard'}))).get('x')!
  }
  assert.equal(fan('高','高',4).importance,92.5)
  assert.equal(fan('高','低',4).importance,88)
  assert.equal(fan('高','低',4).importanceSource,undefined)
  assert.ok(fan('中','低',1000).importance! < 50)
  assert.ok(fan('低','低',1000).importance! < 45)
  assert.ok(fan('中','低',5).importance! > fan('中','低',4).importance!)
})

test('visual bands are monotone, separate 72h neighbors and avoid label occlusion', async () => {
  const { importanceY, urgencyX } = await import('../src/matrix-frame.ts')
  const { groupDecisionPoints } = await import('../src/decision-layout.ts')
  const ys = [20,30,44.99,45,46,49.99,85,88,100].map(importanceY)
  assert.ok(ys.slice(1).every((y,i) => y < ys[i]))
  assert.ok(importanceY(85) < 390 && importanceY(49.99) > 390)
  assert.ok(Math.abs((importanceY(20) - importanceY(45)) * .8 - (importanceY(45) - importanceY(49))) < 1e-8)
  assert.ok(urgencyX(.5) - urgencyX(.4999999) >= 32)
  const groups = groupDecisionPoints([{id:'a',x:159,y:100,region:'a'}, {id:'b',x:200,y:105,region:'a'}, {id:'c',x:160,y:136,region:'a'}])
  assert.equal(groups[0].labelVisible,false)
  assert.equal(groups[1].labelVisible,false)
  assert.equal(groups[2].labelVisible,true)
})

test('fork bit 31 and subsequent batches agree with independent graph searches', () => {
  const levels = ['高', '中', '低', undefined] as const
  const tasks = Array.from({ length: 137 }, (_, i) => ({
    id: String(i), importance: levels[i % 4], finished: i % 31 === 0, deadline: i % 9 === 0 ? 200 - i : undefined,
  }))
  const edges = tasks.flatMap(({ id }, i) => [1, 2, 7, 11].flatMap(step =>
    i + step < tasks.length ? [{ source: id, target: String(i + step), kind: 'hard' as const }] : []))
  const values = calculateDecisions(tasks, edges)
  for (const task of tasks) {
    const reached = new Set([task.id])
    for (const key of reached) for (const edge of edges) {
      if (edge.source === key && !tasks[+key].finished && !tasks[+edge.target].finished) reached.add(edge.target)
    }
    const all = [...reached].map(id => tasks[+id])
    const rated = all.slice(1).filter(t => t.importance)
    const d = values.get(task.id)!
    assert.equal(d.downstreamCount, rated.length)
    assert.equal(d.weight, rated.reduce((w, t) => w + ({高:1, 中:.5, 低:.25})[t.importance!], 0))
    assert.equal(d.highest, Math.max(...all.map(t => ({高:85, 中:45, 低:20})[t.importance!] ?? 0)) || undefined)
    assert.equal(d.deadline, all.map(t => t.deadline).filter(v => v !== undefined).sort((a,b) => a-b)[0])
  }
})

test('source paths reuse the winning hard edges; ties, completion and unlinking cannot leave stale hops', async () => {
  const { decisionPath } = await import('../src/decision.ts')
  const tasks = [{ id: 'a', importance: '低' as const }, { id: 'b' }, { id: 'c', deadline: 1 },
    { id: 'd', importance: '高' as const, deadline: 2 }]
  const edges = ['ac', 'cd', 'ab', 'bd'].map(([source, target]) => ({ source, target, kind: 'hard' as const }))
  const result = calculateDecisions(tasks, [...edges, { source: 'a', target: 'd', kind: 'soft' }])
  assert.deepEqual(decisionPath(result, 'a', 'importance'), ['a', 'b', 'd'])
  assert.deepEqual(decisionPath(result, 'a', 'deadline'), ['a', 'c'])
  assert.equal(result.get('a')!.weight, 1)
  assert.deepEqual(calculateDecisions(tasks, edges.reverse()), result)
  const finished = calculateDecisions(tasks.map(t => ({ ...t, finished: t.id === 'b' })), edges)
  assert.deepEqual(decisionPath(finished, 'a', 'importance'), ['a', 'c', 'd'])
  const unlinked = calculateDecisions(tasks, edges.filter(e => e.source !== 'a'))
  assert.deepEqual(decisionPath(unlinked, 'a', 'importance'), [])
  assert.equal(unlinked.get('a')!.importance, 20)
  assert.deepEqual(decisionPath(unlinked, 'a', 'deadline'), [])
  assert.equal(unlinked.get('a')!.deadline, undefined)
})

test('composition supplies a floor before hard propagation without multiplying parent weights or feeding back', async () => {
  const { inheritDecisionAttributes, decisionExplanation } = await import('../src/decision-inheritance.ts')
  const tasks: import('../src/decision.ts').DecisionTask[] = [
    { id: 'root', importance: '高', deadline: 50 }, { id: 'parent', importance: '低', deadline: 40 },
    { id: 'other', importance: '中', deadline: 30 }, { id: 'child', deadline: 20 },
    { id: 'leaf' }, { id: 'prior' }, { id: 'soft' }, { id: 'closed', importance: '高', deadline: 1, finished: true },
  ]
  const composition = [{ source: 'parent', target: 'root' }, { source: 'child', target: 'parent' },
    { source: 'child', target: 'other' }, { source: 'leaf', target: 'child' }, { source: 'leaf', target: 'closed' }]
  const edges = [{ source: 'prior', target: 'leaf', kind: 'hard' as const },
    { source: 'leaf', target: 'root', kind: 'hard' as const }, { source: 'soft', target: 'leaf', kind: 'soft' as const }]
  const inheritance = inheritDecisionAttributes(tasks, [...composition, composition[1]])
  const result = calculateDecisions(tasks, edges, inheritance)
  assert.equal(result.get('leaf')?.importanceSource, 'root')
  assert.equal(result.get('leaf')?.ownDeadline, undefined)
  assert.equal(result.get('leaf')?.deadline, 20)
  assert.equal(result.get('root')?.deadline, 50) // no feedback to the parent
  assert.equal(result.get('root')?.importanceSource, undefined)
  assert.equal(result.get('prior')?.weight, 1) // only root has an original downstream rating
  assert.equal(result.get('soft')?.importance, undefined)
  assert.deepEqual(decisionExplanation(result, inheritance, 'prior', 'deadline'), { hard: ['prior', 'leaf'], ancestors: ['child'] })
  assert.equal(inheritance.get('child')?.deadline?.source, 'child')
  const removed = inheritDecisionAttributes(tasks, composition.filter(e => e.source !== 'child'))
  assert.equal(removed.get('leaf')?.importance, undefined)
  assert.equal(removed.get('leaf')?.deadline?.value, 20)
  assert.deepEqual(inheritDecisionAttributes(tasks, composition.reverse()), inheritance)
})

test('inheritance scope is independent of blockers and combines multi-tree memberships by ID', async () => {
  const { projectDecisions } = await import('../src/decision-projection.ts')
  const docs: Record<string, import('../src/graph.ts').TaskDocument> = Object.fromEntries(['grand', 'parent', 'child'].map(id =>
    [id, { id, title: id, path: '', status: 'todo' }]))
  docs.grand.attributes = { importance: '高', due: { timestamp: 1000, hasTime: true } }
  const tree = (id: string, child: string, parent: string) => ({
    id, name: id, nodes: [child, parent].map(docId => ({ docId, title: docId, x: 0, y: 0 })),
    edges: [], composition: [{ source: child, target: parent }],
  })
  const first = tree('one', 'child', 'parent'), second = tree('two', 'parent', 'grand')
  const all = [first, second]
  assert.equal(projectDecisions([first], all, docs).decisions.get('child')?.importance, undefined)
  const global = projectDecisions(all, all, docs)
  assert.equal(global.decisions.get('child')?.importance, 85)
  assert.equal(global.decisions.get('child')?.deadline, 1000)
  assert.equal(global.decisions.get('child')?.weight, 0)
  assert.equal(global.execution.child.global.status, 'executable')
  assert.equal(docs.child.attributes, undefined)
})
