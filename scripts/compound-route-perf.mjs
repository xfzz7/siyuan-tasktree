// Node 22.13+. Same manual geometry on both revisions; no ELK or DOM in these numbers.
// For a comparison: cp this script to the older checkout's scripts/ directory.
import { projectCanvas } from '../src/canvas-projection.ts'
import { compoundRoutes, dependencyPorts, dependencyCrossingGaps } from '../src/compound-routing.ts'
const sizes=process.argv.slice(2).map(Number)
for (const n of sizes.length ? sizes : [18,64,100,256,1000]) {
  const nodes=Array.from({length:n},(_,i)=>({docId:'n'+i,title:String(i),x:i%5*320+i*11%17,y:Math.floor(i/5)*160+i*13%19}))
  const edges=nodes.flatMap(({docId:source},i)=>[1,6].filter(x=>i+x<n).map(x=>({source,target:nodes[i+x].docId,kind:i%2?'soft':'hard'})))
  const v=projectCanvas({id:'bench',name:'bench',nodes,edges,composition:[{source:'n0',target:'n1'}]})
  const ms=[],gaps=[]
  let routed=0
  for (let i=0;i<4;i++){
    const start=performance.now(), p=dependencyPorts(v), r=compoundRoutes(v,p), end=performance.now()
    dependencyCrossingGaps(p,r)
    if(i){ms.push(end-start);gaps.push(performance.now()-end)}
    routed=Object.keys(r).length
  }
  console.log(JSON.stringify({nodes:n,edges:v.edgeGroups.length,obstacleRouted:routed,routeMs:+ms.sort((a,b)=>a-b)[1].toFixed(2),crossingMs:+gaps.sort((a,b)=>a-b)[1].toFixed(2)}))
}
