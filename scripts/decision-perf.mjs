// Run with: node --experimental-strip-types scripts/decision-perf.mjs
import { performance } from 'node:perf_hooks'
import { projectDecisions } from '../src/decision-projection.ts'

for (const [count, width] of [[100,1], [500,1], [1000,1], [1000,2], [500,20]]) {
  const documents = {}, nodes = [], edges = []
  for (let i = 0; i < count; i++) {
    const id = String(i)
    documents[id] = { id, title: id, path: '', status: 'todo', attributes: { importance: i % 5 ? '低' : '高' } }
    nodes.push({ docId: id, title: id, x: 0, y: 0 })
    for (let j = 1; j <= width && j <= i; j++) edges.push({ source: String(i - j), target: id, kind: 'hard' })
  }
  const trees = [{ id: 't', name: '模拟', nodes, edges }]
  const samples = []
  for (let run = 0; run < 9; run++) {
    const start = performance.now()
    const result = projectDecisions(trees, trees, documents)
    if (run >= 2) samples.push(performance.now() - start)
    if (result.decisions.get('0').downstreamCount !== count - 1) throw Error('Incorrect reach')
  }
  console.log(`${count} tasks, ${edges.length} edges: median ${samples.sort((a,b) => a-b)[3].toFixed(2)} ms`)
}
