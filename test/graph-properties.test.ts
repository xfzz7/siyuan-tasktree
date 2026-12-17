import test from 'node:test'
import assert from 'node:assert/strict'
import { aggregateTasks, hasExecutionDeadlock, withSubtasks } from '../src/graph.ts'
import type { TaskDocument, TaskTree } from '../src/graph.ts'
import { executionByTree } from '../src/execution.ts'
import { projectDecisions } from '../src/decision-projection.ts'
import { calculateDecisions } from '../src/decision.ts'
import type { DecisionTask, DecisionEdge } from '../src/decision.ts'
import { removedMemberships } from '../src/membership.ts'

function random(seed: number) {
  return (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor(seed / 2 ** 32 * limit)
  }
}
const node = (docId: string) => ({docId, title:docId, x:0, y:0})
const tree = (id: string, ids: string[]): TaskTree => ({id, name:id, nodes:ids.map(node), edges:[]})
const doc = (id: string): TaskDocument => ({id, title:id, path:id, status:'todo'})

test('native hard cycles block every member regardless of row order, even with a hidden line', () => {
  const t = tree('t',['a','b'])
  t.edges = [{source:'a',target:'b',kind:'hard'}, {source:'b',target:'a',kind:'hard'}]
  const docs = {a:doc('a'), b:doc('b')}
  for (const edges of [t.edges, [...t.edges].reverse()]) {
    const graph = withSubtasks({...t,edges}, Object.values(docs))
    assert.equal(graph.hiddenEdgeCount, 1)
    assert.ok(hasExecutionDeadlock(graph))
    const result = executionByTree([graph],docs)
    assert.deepEqual([result.a.global.status,result.b.global.status],['blocked','blocked'])
    assert.throws(() => projectDecisions([graph],[graph],docs), /循环/)
    assert.equal(edges.length,2)
  }
})

test('deep composition is stack safe, but a real cycle is rejected', () => {
  const ids = Array.from({length:12000}, (_, i) => String(i))
  const t = tree('deep',ids)
  t.composition = ids.slice(1).map((source,i) => ({source,target:ids[i]}))
  const docs = Object.fromEntries(ids.map(id => [id,doc(id)]))
  docs[ids.at(-1)!].status = 'archived'
  assert.equal(aggregateTasks(docs,[t])['0'].done,1)
  t.composition.push({source:'0',target:ids.at(-1)!})
  assert.throws(() => aggregateTasks(docs,[t]), /循环/)
})

const seeds = process.env.TASKTREE_SEED ? [Number(process.env.TASKTREE_SEED)] : [7, 41, 1663, 0xdeadbeef]
for (const seed of seeds) {
  test(`seed=${seed} DAGs agree with a forward search including duplicates and finished barriers`, () => {
    const pick = random(seed)
    for (let sample=0; sample<24; sample++) {
      const levels = [undefined,'低','中','高'] as const
      const tasks: DecisionTask[] = Array.from({length:8+pick(42)}, (_,i) => ({
        id:String(i), importance:levels[pick(4)], finished:pick(7)===0, deadline:pick(2) ? pick(12) : undefined,
      }))
      const edges: DecisionEdge[] = []
      const links = tasks.map(() => new Set<number>())
      for (let i=0;i<tasks.length;i++) for (let j=i+1;j<tasks.length;j++) if (!pick(5)) {
        const kind = pick(3) ? 'hard' : 'soft'
        edges.push({source:String(i),target:String(j),kind})
        if (kind==='hard' && !tasks[i].finished && !tasks[j].finished) links[i].add(j)
      }
      const scored = calculateDecisions(tasks,edges)
      assert.deepEqual(scored,calculateDecisions([...tasks].reverse(),[...edges,...edges].reverse()))
      for (const [i,t] of tasks.entries()) {
        const reachable = new Set([i])
        for (const id of reachable) for (const j of links[id]) reachable.add(j)
        const all = [...reachable].map(id => tasks[id])
        const best = Math.max(...all.map(d => d.importance ? levels.indexOf(d.importance) : 0))
        const weight = all.slice(1).reduce((sum,d) => sum+[0,.25,.5,1][levels.indexOf(d.importance)],0)
        const base = [0,20,45,85][best]
        const expected = base ? base + ([0,45,50,100][best]-base)*weight/(4+weight) : undefined
        const got = scored.get(t.id)!
        assert.equal(got.importance,expected,`sample=${sample}, task=${i}`)
        assert.equal(got.deadline,all.map(d=>d.deadline).filter(d=>d!==undefined).sort((a,b)=>a-b)[0])
        if (got.importanceSource) assert.ok(reachable.has(+got.importanceSource))
      }
    }
  })
  test(`seed=${seed} model: explicit membership, exclusions and cross-tree leaf totals`, () => {
    const pick = random(seed)
    const docs = [doc('root'),{...doc('child'),ancestors:['root']},{...doc('leaf'),ancestors:['root','child']}]
    let state = {version:1 as const, trees:[tree('t1',[]),tree('t2',[])]}
    function members(t: TaskTree) {
      const ids = new Set(t.nodes.map(n=>n.docId))
      if (ids.has('root') && !t.excluded?.includes('child')) ids.add('child')
      if (ids.has('child') && !t.excluded?.includes('leaf')) ids.add('leaf')
      return ids
    }
    for (let step=0;step<120;step++) {
      const next = structuredClone(state)
      const t = next.trees[pick(2)], id = docs[pick(3)].id
      if (pick(2)) {
        if (!t.nodes.some(n=>n.docId===id)) t.nodes.push(node(id))
        t.excluded = t.excluded?.filter(key=>key!==id)
      } else {
        t.nodes = t.nodes.filter(n=>n.docId!==id)
        t.excluded = [...new Set([...(t.excluded ?? []),id])]
      }
      const lost = removedMemberships(state,next,docs)
      const projected = next.trees.map(tree=>withSubtasks(tree,docs))
      for (const [i,graph] of projected.entries()) {
        const before = members(state.trees[i]), after = members(next.trees[i])
        assert.deepEqual(new Set(graph.nodes.map(n=>n.docId)),after)
        for (const key of before) assert.equal(!!lost.get(key)?.has(graph.id),!after.has(key),`step=${step}`)
      }
      const totals = aggregateTasks(Object.fromEntries(docs.map(d=>[d.id,d])),projected)
      assert.equal(totals.root.composite,next.trees.some(tree=>members(tree).has('root') && members(tree).size>1))
      // The child and leaf may each be directly connected to root in
      // disjoint trees, with no active child-to-leaf composition anywhere.
      const together = (a:string,b:string) => next.trees.some(t => members(t).has(a) && members(t).has(b))
      const separate = together('root','child') && together('root','leaf') && !together('child','leaf')
      assert.equal(totals.root.total,separate ? 2 : 1)
      state = next
    }
  })
}
