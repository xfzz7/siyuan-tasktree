import assert from 'node:assert/strict'
import test from 'node:test'
import { childProgress, withSubtasks } from '../src/graph.ts'
import type { TaskDocument, TaskTree } from '../src/graph.ts'

test('a remembered unavailable explicit child still contributes to parent progress', () => {
  const parent: TaskDocument = { id: 'p', title: 'parent', path: '/p', status: 'todo', ancestors: ['box'] }
  const child: TaskDocument = { id: 'c', title: 'child', path: '', status: 'done', ancestors: ['box', 'p'] }
  const tree: TaskTree = { id: 't', name: 'tree', nodes: [
    { docId: 'p', title: 'parent', x: 0, y: 0 },
    { docId: 'c', title: 'child', x: 0, y: 100 },
  ], edges: [], missingDocuments: [child] }
  const graph = withSubtasks(tree, [parent])
  assert.deepEqual(graph.composition, [{ source: 'c', target: 'p' }])
  assert.deepEqual(childProgress(graph, 'p', { p: parent }), { done: 0, total: 1 })
  // A live moved document takes precedence over stale recovery data.
  assert.deepEqual(withSubtasks(tree, [parent, { ...child, ancestors: ['box'] }]).composition, [])
})

test('unavailable completed children do not falsely complete their aggregate', async () => {
  const { aggregateTasks } = await import('../src/graph.ts')
  const parent: TaskDocument = { id: 'p', title: 'parent', path: '/p', status: 'done' }
  const child: TaskDocument = { id: 'c', title: 'child', path: '', status: 'done', ancestors: ['p'], missing: true }
  assert.equal(aggregateTasks({ p: parent, c: child }).p.status, 'todo')
  assert.equal(aggregateTasks({ p: parent, c: { ...child, missing: undefined, path: '/c' } }).p.status, 'done')
})

test('a missing composite prerequisite cannot be certified done by a visible completed child', async () => {
  const { aggregateTasks, dependenciesFor } = await import('../src/graph.ts')
  const p: TaskDocument = { id:'p', title:'parent', path:'', missing:true, status:'todo' }
  const c: TaskDocument = { id:'c', title:'child', path:'/p/c', ancestors:['p'], status:'done' }
  const b: TaskDocument = { id:'b', title:'next', path:'/b', status:'todo' }
  const tree: TaskTree = { id:'t', name:'T', nodes:[p,c,b].map(d=>({docId:d.id,title:d.title,x:0,y:0})),
    missingDocuments:[p], edges:[{source:'p',target:'b',kind:'hard'}] }
  const projected=withSubtasks(tree,[c,b]), docs={p,c,b}
  const summary=aggregateTasks(docs,[projected])
  assert.equal(summary.p.done,0)
  assert.equal(dependenciesFor(projected,'b',docs,summary).hard.length,1)
})

test('a retained but unplaceable hard child override prevents false completion from unlocking successors', async()=>{
  const { aggregateTasks, dependenciesFor }=await import('../src/graph.ts')
  const task=(id:string,status:TaskDocument['status'],ancestors:string[]=[]):TaskDocument=>({id,title:id,path:'/'+id,status,ancestors})
  const parent=task('p','done'), child=task('c','done',['p']), next=task('n','todo')
  const missing={...task('lost','todo'),missing:true as const}
  const tree=withSubtasks({id:'t',name:'t',nodes:[parent,next].map(d=>({docId:d.id,x:0,y:0,title:d.title})),
    edges:[{source:'p',target:'n',kind:'hard'}],childKinds:{'p:lost':'hard'},missingDocuments:[missing]},[parent,child,next])
  const docs={p:parent,c:child,n:next,lost:missing}, summary=aggregateTasks(docs,[tree])
  assert.ok(!tree.nodes.some(n=>n.docId==='lost'))
  assert.deepEqual([summary.p.done,summary.p.total],[1,2])
  assert.notEqual(summary.p.status,'done')
  assert.equal(dependenciesFor(tree,'n',docs,summary).hard.length,1)
})
