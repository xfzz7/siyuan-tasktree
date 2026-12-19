import assert from 'node:assert/strict'
import test from 'node:test'
import { projectCanvas } from '../src/canvas-projection.ts'
import type { Box } from '../src/canvas-projection.ts'
import { compoundRoutes } from '../src/compound-routing.ts'
import type { Point, TaskTree } from '../src/graph.ts'
import { layoutGraph } from '../src/layout.ts'

function graph(ids: string, edges: string[], composition: string[]): TaskTree {
  return { id:'tree',name:'tree',nodes:[...ids].map(docId => ({docId,title:docId,x:0,y:0})),
    edges:edges.map(([source,target]) => ({source,target,kind:'soft'})),
    composition:composition.map(([source,target]) => ({source,target})) }
}

function crosses(a: Point,b: Point,r: Box) {
  return a.x === b.x ? a.x > r.x && a.x < r.x+r.width && Math.min(a.y,b.y)<r.y+r.height && Math.max(a.y,b.y)>r.y
    : a.y > r.y && a.y < r.y+r.height && Math.min(a.x,b.x)<r.x+r.width && Math.max(a.x,b.x)>r.x
}

async function verify(tree: TaskTree) {
  const data = JSON.stringify([tree.edges,tree.composition])
  const {positions,routes} = await layoutGraph(tree)
  const view = projectCanvas({...tree,nodes:tree.nodes.map(n=>({...n,...positions.get(n.docId)}))})
  assert.deepEqual(routes,compoundRoutes(view))
  assert.deepEqual(Object.keys(routes).sort(),view.edgeGroups.map(g=>g.source+':'+g.target).sort())
  for (const {source,target} of view.edgeGroups) {
    const from = view.boxes.get(source)!, to = view.boxes.get(target)!
    const path = [{x:from.x+from.width,y:from.y+from.height/2},...routes[source+':'+target],{x:to.x,y:to.y+to.height/2}]
    const allowed = new Set([source,target])
    for (let id of [source,target]) while (view.parent.has(id)) {id=view.parent.get(id)!; allowed.add(id)}
    for (let i=1;i<path.length;i++) {
      const a=path[i-1], b=path[i]
      assert.ok(a.x===b.x || a.y===b.y)
      for (const {docId} of view.visible) if (!allowed.has(docId)) {
        assert.equal(crosses(a,b,view.boxes.get(docId)!),false,source+'→'+target+' crosses '+docId)
      }
    }
  }
  assert.equal(JSON.stringify([tree.edges,tree.composition]),data)
  return routes
}

test('#17: actual A→D route avoids P, B and C and stays distinct from C→D', async () => {
  const tree=graph('ACDPB',['AB','AC','AD','CD'],['BP'])
  const routes=await verify(tree)
  assert.deepEqual(routes['A:D'], [], 'the shortcut is an unobstructed horizontal backbone')
  const result = await layoutGraph(tree)
  const y = result.positions.get('A')!.y + 31
  assert.equal(result.positions.get('D')!.y + 31, y)
  assert.ok(result.positions.get('B')!.y + 62 < y && result.positions.get('C')!.y > y)
  const cd = routes['C:D']
  assert.ok(cd.at(-1)!.x >= result.positions.get('D')!.x - 20, 'short join into the shared target')
  tree.collapsed=['P']
  const folded=await verify(tree)
  assert.ok(folded['A:P'] && !folded['A:B'])
  tree.collapsed=[]
  assert.deepEqual(await verify(tree),routes)
})

test('cross-group, inside-group and aggregated proxy routes use visible endpoints', async () => {
  const tree=graph('PQBWXY',['BW','BX','WX','XY'],['BP','WP','XQ','YQ'])
  await verify(tree)
  tree.collapsed=['P','Q']
  assert.deepEqual(Object.keys(await verify(tree)),['P:Q'])
})


test('an occupied corridor never moves or expands unrelated containers to force alignment', async () => {
  const tree = graph('ACDPBGHE', ['AB','AC','AD','CD','AE','ED','EG'], ['BP','HG'])
  const first = await layoutGraph(tree)
  assert.deepEqual(first, await layoutGraph(tree))
  await verify(tree)
  tree.collapsed = ['P','G']
  await verify(tree)
})
