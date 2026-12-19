import assert from 'node:assert/strict'
import test from 'node:test'
import { projectCanvas } from '../src/canvas-projection.ts'
import type { Box } from '../src/canvas-projection.ts'
import { compoundRoutes, dependencyCrossingGaps, dependencyPorts } from '../src/compound-routing.ts'
import type { Point, TaskTree } from '../src/graph.ts'
import { layoutGraph } from '../src/layout.ts'
import { readingLanes } from '../src/reading-lanes.ts'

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
  const ports = dependencyPorts(view)
  for (const {source,target} of view.edgeGroups) {
    const port = ports.get(source+':'+target)!
    const path = [port.source,...routes[source+':'+target],port.target]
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
  const result = await layoutGraph(tree)
  const view = projectCanvas({...tree,nodes:tree.nodes.map(n=>({...n,...result.positions.get(n.docId)}))})
  const ports = dependencyPorts(view)
  assert.ok(routes['A:D'] && routes['C:D'])
  assert.notEqual(ports.get('A:D')!.target.y,ports.get('C:D')!.target.y,
    'the bypass and the chain have separate arrows')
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

function place(tree: TaskTree, positions: Record<string, [number, number]>) {
  for (const {docId} of tree.nodes) assert.ok(positions[docId])
  tree.nodes = tree.nodes.map(node => ({ ...node, x: positions[node.docId][0], y: positions[node.docId][1] }))
  return projectCanvas(tree)
}

test('distinct entrances and exits on both sides of the screenshot-like graph', async () => {
  const tree = graph('ASPBDE', ['AB','AD','SD','PE','DE'], ['BP'])
  const view = place(tree, {A:[0,58], S:[0,203], P:[268,0], B:[292,72], D:[284,192.5], E:[584,58]})
  const original = JSON.stringify(tree)
  const routes = compoundRoutes(view)
  const ports = dependencyPorts(view)
  const sourceAB = ports.get('A:B')!.sharedSource!
  const sourceAD = ports.get('A:D')!.sharedSource!
  assert.equal(sourceAB,sourceAD)
  assert.equal(sourceAB.outer.x-sourceAB.inner.x,24)
  for (const [first, second, side] of [['A:D','S:D','target'], ['P:E','D:E','target']] as const) {
    const a = ports.get(first)![side], b = ports.get(second)![side]
    assert.equal(a.x,b.x)
    assert.ok(b.y-a.y >= 12, 'two dependencies need separately traceable endpoints')
    const end = side === 'source' ? 0 : -1
    assert.equal(routes[first].at(end)!.y, a.y)
    assert.equal(routes[second].at(end)!.y, b.y)
  }
  assert.equal(JSON.stringify(tree),original)
  const reordered = projectCanvas({...tree,edges: [...tree.edges].reverse()})
  assert.deepEqual(compoundRoutes(reordered),routes)
  await verify(tree)
})

test('manual movement, nested child and collapsed proxy anchors never rewrite dependencies', () => {
  const tree = graph('APQBD', ['AB','BD','PD'], ['QP','BQ'])
  const view = place(tree, {A:[0,95], P:[268,0], Q:[292,72], B:[316,144], D:[650,95]})
  const original = JSON.stringify(tree.edges)
  const ports = dependencyPorts(view)
  assert.equal(ports.get('B:D')!.source.x,view.boxes.get('B')!.x+view.boxes.get('B')!.width)
  assert.equal(ports.get('P:D')!.source.x,view.boxes.get('P')!.x+view.boxes.get('P')!.width)
  assert.ok(compoundRoutes(view)['B:D'])
  tree.nodes.find(n=>n.docId==='D')!.y += 250
  const moved = projectCanvas(tree)
  assert.notDeepEqual(compoundRoutes(moved)['B:D'],compoundRoutes(view)['B:D'])
  tree.collapsed=['P']
  const collapsed=projectCanvas(tree)
  assert.deepEqual(collapsed.edgeGroups.find(e=>e.source==='P' && e.target==='D')!.ids,['B:D','P:D'])
  assert.ok(compoundRoutes(collapsed)['P:D'] && !compoundRoutes(collapsed)['B:D'])
  assert.equal(JSON.stringify(tree.edges), original)
})

test('an unavoidable crossing is visibly not a junction and has no overlapping tracks', () => {
  const tree = graph('ABPXCD', ['AD','BC'], ['XP'])
  const view = place(tree, {A:[0,0], B:[0,104], P:[265,0], X:[290,72], C:[560,0], D:[560,113]})
  const routes = compoundRoutes(view)
  const gaps = dependencyCrossingGaps(dependencyPorts(view),routes)
  assert.deepEqual([...gaps.values()].flatMap(gap=>Object.values(gap).flat()),[31])
  assert.ok(routes['B:C'][0].x!==routes['B:C'][1].x, 'stay clear of a false junction at the other task’s exit')
})

test('a simple flat chain still uses straight single ports', async () => {
  const { positions,routes } = await layoutGraph(graph('ABC',['AB','BC'],[]))
  assert.deepEqual(Object.values(routes),[[],[]])
  assert.equal(positions.get('A')!.y,positions.get('C')!.y)
})

test('2/5/8 dependents share an exit, while only saturated incoming sides bundle', () => {
  for (const count of [2,5,8]) {
    const positions: Record<string,[number,number]> = {P:[360,180], X:[384,252]}
    const edges: TaskTree['edges'] = []
    for (let i=0; i<count; i++) {
      const kind = i % 2 ? 'soft' : 'hard'
      positions['L'+i]=[0,80*i]; positions['R'+i]=[800,80*i]
      edges.push({source:'L'+i,target:'X',kind},{source:'X',target:'R'+i,kind})
    }
    const tree = graph('',[],['XP'])
    tree.nodes = Object.keys(positions).map(docId=>({docId,title:docId,x:0,y:0}))
    tree.edges=edges
    const view=place(tree,positions), original=JSON.stringify(tree)
    const ports=dependencyPorts(view), routes=compoundRoutes(view)
    assert.equal(Object.keys(routes).length, 2*count)
    const incoming = ports.get('L0:X')!
    const outgoing = ports.get('X:R0')!
    assert.equal(outgoing.sharedSource!.edgeKeys.length,count)
    assert.equal(incoming.bundledTarget?.edgeKeys.length,count===2 ? undefined : count)
    if (count===2) assert.notEqual(incoming.target.y,ports.get('L1:X')!.target.y)
    for (let i=1;i<count;i++) {
      assert.equal(ports.get('X:R'+i)!.sharedSource,outgoing.sharedSource)
      assert.equal(ports.get('L'+i+':X')!.bundledTarget,incoming.bundledTarget)
    }
    assert.equal(JSON.stringify(tree),original)
    const folded=projectCanvas({...tree,collapsed:['P']})
    assert.equal(dependencyPorts(folded).get('P:R0')!.sharedSource!.edgeKeys.length,count)
    assert.deepEqual(folded.edgeGroups.find(edge=>edge.source==='L0')!.ids,['L0:X'])
  }
})

test('auto layout gives the exact three-way example a chain lane, a bypass above and a real branch below', async () => {
  for (const source of ['P','B']) {
    const tree = graph('ADESPB',['AD','DE','AE','AB','SB',source+'E'],['BP'])
    tree.edges.find(edge=>edge.source==='S')!.kind='hard'
    const original = JSON.stringify(tree)
    const result = await layoutGraph(tree)
    assert.deepEqual(await layoutGraph(tree),result)
    await verify(tree)
    const {positions,routes}=result
    const canvas = projectCanvas({...tree,nodes:tree.nodes.map(n=>({...n,...positions.get(n.docId)}))})
    const ports = dependencyPorts(canvas), y=positions.get('A')!.y+31
    assert.equal(positions.get('D')!.y+31,y)
    assert.equal(positions.get('E')!.y+31,y)
    assert.equal(canvas.boxes.get('P')!.y>y,true)
    assert.deepEqual(routes['A:D'],[])
    assert.deepEqual(routes['D:E'],[])
    assert.ok(routes['A:E'].some(point=>point.y<positions.get('D')!.y),'bypass above main task')
    const targets=['A:E','D:E',source+':E'].map(key=>ports.get(key)!.target)
    assert.deepEqual(targets.map(p=>p.y),[y-12,y,y+12])
    for (const key of ['A:E',source+':E']) {
      const last = routes[key].at(-1)!, end=ports.get(key)!.target
      assert.equal(last.y,end.y)
      assert.ok(end.x-last.x>=40,'approach before arrow leaves room to trace it')
    }
    assert.notEqual(routes['A:E'].at(-1)!.x,routes[source+':E'].at(-1)!.x)
    assert.equal(canvas.edgeGroups.filter(e=>e.target==='E').length,3)
    assert.equal(JSON.stringify(tree),original)
    const folded = projectCanvas({...tree,collapsed:['P'],nodes:tree.nodes.map(n=>({...n,...positions.get(n.docId)}))})
    assert.deepEqual(folded.edgeGroups.find(e=>e.source==='P'&&e.target==='E')!.ids,[source+':E'])
  }
})

test('reading lanes do not invent a backbone for ties, cycles or unrelated components', () => {
  const tree = graph('ABCDEFGHIJ', ['AB','BD','AC','CD','EF','FG','GH','HE','IJ'], [])
  const view=place(tree,{A:[0,0],B:[270,0],C:[270,130],D:[540,0],E:[0,400],F:[270,400],
    G:[540,400],H:[810,400],I:[0,700],J:[270,700]})
  assert.deepEqual(readingLanes(view),[])
  tree.edges=tree.edges.filter(edge=>edge.source!=='C')
  const [lane,...others]=readingLanes(projectCanvas({...tree,nodes:tree.nodes.map(n=>n.docId==='D'?{...n,y:80}:n)}))
  assert.deepEqual(lane.chain,['A','B','D'])
  assert.deepEqual([...lane.shifts.keys()].sort(),['A','B','C','D'])
  assert.deepEqual(others,[])
})
