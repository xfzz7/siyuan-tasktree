import assert from 'node:assert/strict'
import test from 'node:test'
import { rememberedUnderRoot } from '../src/recovery-membership.ts'
import { aggregateTasks, withSubtasks } from '../src/graph.ts'
import type { TaskDocument, TaskTree } from '../src/graph.ts'

test('an excluded unavailable descendant remains part of its enrolled ancestor', () => {
  const root: TaskDocument = { id: 'root', title: 'root', path: '/root', status: 'done' }
  const child: TaskDocument = { id: 'child', title: 'child', path: '', status: 'done', ancestors: ['root'], missing: true }
  const tree: TaskTree = { id: 't', name: 't', nodes: [{ docId: 'root', title: 'root', x: 0, y: 0 }], edges: [], excluded: ['child'], missingDocuments: [child] }
  assert.equal(rememberedUnderRoot(child.ancestors, tree.nodes.map(node => node.docId)), true)
  assert.equal(rememberedUnderRoot(child.ancestors, ['other']), false)
  assert.equal(rememberedUnderRoot(undefined, ['root']), false)
  assert.equal(withSubtasks(tree, [root]).nodes.some(node => node.docId === 'child'), false)
  assert.equal(withSubtasks({ ...tree, excluded: [] }, [root]).nodes.some(node => node.docId === 'child'), true)
  assert.equal(aggregateTasks({ root, child }).root.status, 'todo')
})
