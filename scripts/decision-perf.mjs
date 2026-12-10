// Run with: node --experimental-strip-types scripts/decision-perf.mjs
import { performance } from 'node:perf_hooks'
import { projectDecisions } from '../src/decision-projection.ts'
for (const count of [100, 500, 1000]) {
  const documents = Object.fromEntries(Array.from({ length: count }, (_, i) => [`${i}`, { id: `${i}`, title: `任务 ${i}`, path: '', status: 'todo', attributes: { importance: i % 5 ? '低' : '高' } }]))
  const nodes = Object.keys(documents).map(docId => ({ docId, title: docId, x: 0, y: 0 }))
  const edges = nodes.slice(1).map((node, i) => ({ source: `${i}`, target: node.docId, kind: 'hard' }))
  const trees = [{ id: 't', name: '模拟', nodes, edges }]
  const start = performance.now()
  const result = projectDecisions(trees, trees, documents)
  console.log(`${count} tasks: ${(performance.now() - start).toFixed(1)} ms; ${result.tasks.length} results`)
}
