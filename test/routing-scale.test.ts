import assert from 'node:assert/strict'
import test from 'node:test'
import { projectCanvas } from '../src/canvas-projection.ts'
import type { Box } from '../src/canvas-projection.ts'
import { compoundRoutes, cooperativeRoutes, dependencyPorts, detailedRouting, immediateRouting } from '../src/compound-routing.ts'
import type { Point, TaskTree } from '../src/graph.ts'

function fixture(n:number, maxEdges=Infinity):TaskTree {
  const nodes=Array.from({length:n},(_,i)=>({docId:'n'+i,title:String(i),x:i%5*320+i*11%17,y:Math.floor(i/5)*160+i*13%19}))
  const edges=nodes.flatMap(({docId:source},i)=>[1,6].filter(x=>i+x<n).map(x=>({source,target:nodes[i+x].docId,kind:i%2?'soft' as const:'hard' as const})))
  return {id:'bench',name:'bench',nodes,edges:edges.slice(0,maxEdges),composition:[{source:'n0',target:'n1'}]}
}
function hits(a:Point,b:Point,r:Box) {
  if (a.x===b.x && a.y===b.y) return false
  return Math.max(a.x,b.x)>r.x && Math.min(a.x,b.x)<r.x+r.width &&
    Math.max(a.y,b.y)>r.y && Math.min(a.y,b.y)<r.y+r.height
}
test('large offset grids and row-wrap edges use bounded obstacle-cleared routes, never all-grid search',()=>{
  for (const [n,max] of [[18,24],[64,121],[100,193]]) {
    const tree=fixture(n,max), v=projectCanvas(tree), p=dependencyPorts(v)
    assert.equal(detailedRouting(v),false)
    assert.equal(immediateRouting(v),false)
    const r=compoundRoutes(v,p)
    assert.equal(Object.keys(r).length,v.edgeGroups.length)
    assert.deepEqual(compoundRoutes(projectCanvas({...tree,edges:[...tree.edges].reverse(),nodes:[...tree.nodes].reverse()})),r)
    for (const g of v.edgeGroups) {
      const key=g.source+':'+g.target,port=p.get(key)!
      const path=[port.source,...r[key],port.target]
      const exempt=new Set([g.source,g.target])
      for (let id of [g.source,g.target]) while(v.parent.has(id)) {id=v.parent.get(id)!;exempt.add(id)}
      for (let i=1;i<path.length;i++) {
        const a=path[i-1],b=path[i]
        assert.ok(a.x===b.x || a.y===b.y,key)
        for (const [id,box] of v.boxes) if (!exempt.has(id)) assert.equal(hits(a,b,box),false,`${key} crosses ${id}`)
      }
    }
  }
})
test('medium detailed diagrams stay off the immediate canvas path; obsolete work cannot publish',async ()=>{
  const medium=projectCanvas(fixture(18,16))
  assert.equal(detailedRouting(medium),true)
  assert.equal(immediateRouting(medium),false)
  assert.deepEqual(await cooperativeRoutes(medium,dependencyPorts(medium)),compoundRoutes(medium))
  const large=projectCanvas(fixture(100)), ports=dependencyPorts(large)
  let turns=0,active=true
  const stopped=await cooperativeRoutes(large,ports,()=>active,async()=>{if(++turns===2)active=false})
  assert.equal(turns,2);assert.equal(stopped,undefined,'abandoned geometry must not reach the current canvas')
  assert.deepEqual(await cooperativeRoutes(large,ports),compoundRoutes(large))
})
test('sealed leads fall back without deleting real edges or losing dense/hidden provenance',()=>{
  const tree=fixture(28,0)
  for(let i=1;i<=8;i++) tree.edges.push({source:'n'+i,target:'n20',kind:i%2?'soft':'hard'})
  tree.edges.push({source:'n0',target:'n20',kind:'hard'})
  tree.collapsed=['n1']
  // n21 covers the entire incoming approach to n20 by manual overlap.
  Object.assign(tree.nodes[21],{x:tree.nodes[20].x-80,y:tree.nodes[20].y})
  const v=projectCanvas(tree), p=dependencyPorts(v), r=compoundRoutes(v,p)
  assert.equal(r['n1:n20'],undefined)
  assert.equal(p.get('n1:n20')!.bundledTarget?.edgeKeys.length,8)
  assert.deepEqual(v.edgeGroups.find(g=>g.source==='n1')!.ids,['n1:n20','n0:n20'])
  assert.deepEqual(v.edgeGroups.flatMap(g=>g.ids).sort(),tree.edges.map(g=>g.source+':'+g.target).sort())
})
