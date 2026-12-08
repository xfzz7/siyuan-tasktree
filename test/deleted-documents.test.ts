import { test } from 'node:test'
import { deepStrictEqual, strictEqual } from 'node:assert'
import { pruneDeletedDocuments } from '../src/deleted-documents.ts'
import type { Workspace } from '../src/graph.ts'

test('confirmed deletions remove membership and references across trees without deleting related tasks', () => {
  const tree = (id: string) => ({ id, name: id, nodes: [
    { docId: 'parent', title: 'parent', x: 0, y: 0 },
    { docId: 'child', title: 'child', x: 0, y: 0 },
    { docId: 'survivor', title: 'survivor', x: 0, y: 0 },
  ], edges: [{ source: 'child', target: 'survivor', kind: 'hard' as const }],
  composition: [{ source: 'parent', target: 'survivor' }], excluded: ['child', 'survivor'],
  collapsed: ['parent', 'survivor'], childPositions: { child: { x: 1, y: 2 }, survivor: { x: 3, y: 4 } },
  childKinds: { 'parent:child': 'soft' as const }, layout: { key: 'old', routes: {} } })
  const workspace: Workspace = { version: 1, trees: [tree('one'), tree('two')] }
  const deleted = new Set(['parent', 'child'])
  pruneDeletedDocuments(workspace, deleted)
  for (const item of workspace.trees) {
    deepStrictEqual(item.nodes.map(node => node.docId), ['survivor'])
    deepStrictEqual(item.edges, [])
    deepStrictEqual(item.composition, [])
    deepStrictEqual(item.excluded, ['survivor'])
    deepStrictEqual(item.collapsed, ['survivor'])
    deepStrictEqual(item.childPositions, { survivor: { x: 3, y: 4 } })
    deepStrictEqual(item.childKinds, {})
    strictEqual(item.layout, undefined)
  }
  const snapshot = JSON.stringify(workspace)
  pruneDeletedDocuments(workspace, deleted)
  strictEqual(JSON.stringify(workspace), snapshot)
})

test('validity distinguishes a complete empty query from unavailable or partial data', async () => {
  const { classifyDocuments } = await import('../src/document-validity.ts')
  const ids = ['live', 'gone']
  const source = (complete: boolean, query: () => Promise<string[]>) => ({ prepare: async () => complete, query })
  deepStrictEqual(Object.fromEntries(await classifyDocuments(ids, source(true, async () => ['live']))), { live: 'exists', gone: 'deleted' })
  deepStrictEqual(Object.fromEntries(await classifyDocuments(ids, source(false, async () => ['live']))), { live: 'exists', gone: 'unknown' })
  deepStrictEqual(Object.fromEntries(await classifyDocuments(ids, source(true, async () => { throw Error('offline') }))), { live: 'unknown', gone: 'unknown' })
  deepStrictEqual(Object.fromEntries(await classifyDocuments(ids, { prepare: async () => { throw Error('timeout') }, query: async () => [] })), { live: 'unknown', gone: 'unknown' })
  deepStrictEqual(Object.fromEntries(await classifyDocuments(ids, source(true, async () => ['unexpected']))), { live: 'unknown', gone: 'unknown' })
})

test('failed batches do not prevent a subsequent successful check', async () => {
  const { classifyDocuments } = await import('../src/document-validity.ts')
  const ids = Array.from({ length: 251 }, (_, i) => `doc${i}`)
  const first = await classifyDocuments(ids, { prepare: async () => true, query: async batch => {
    if (batch.length === 1) throw Error('query failed')
    return [batch[0]]
  } })
  strictEqual(first.get('doc0'), 'exists')
  strictEqual(first.get('doc1'), 'deleted')
  strictEqual(first.get('doc250'), 'unknown')
  const next = await classifyDocuments(ids, { prepare: async () => true, query: async () => [] })
  strictEqual(next.get('doc250'), 'deleted')
})
