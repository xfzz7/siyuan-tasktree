// Run with node --experimental-strip-types scripts/graph-perf.mjs
import { hasExecutionDeadlock, withSubtasks } from '../src/graph.ts'
import { performance } from 'node:perf_hooks'

const nodes = Array.from({ length: 2000 }, (_, i) => ({ docId: String(i), title: String(i), x: 0, y: i * 108 }))
const edges = nodes.slice(1).map((node, i) => ({ source: String(i), target: node.docId, kind: 'hard' }))
const docs = Object.fromEntries(nodes.map(({docId:id}) => [id, {id, title:id, status:'todo'}]))
const cases = {
  deadlockCheck: () => hasExecutionDeadlock({nodes, edges}),
  reverseChain: () => withSubtasks({nodes, edges:[...edges].reverse()}, Object.values(docs)),
  siblings: () => withSubtasks({nodes:nodes.slice(0,1), edges:[]},
    Object.values(docs).map(d => d.id === '0' ? d : {...d, ancestors:['0']})),
}
for (const [name, run] of Object.entries(cases)) {
  const times = []
  for (let n = 0; n < 7; n++) {
    const start = performance.now()
    run()
    if (n >= 2) times.push(performance.now() - start)
  }
  console.log(name, times.sort((a,b)=>a-b)[2].toFixed(2), 'ms')
}
