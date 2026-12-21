import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = await mkdtemp(join(tmpdir(), 'tt-document-repair-'))
after(() => rm(dir, { recursive: true, force: true }))
const outfile = join(dir, 'repair.mjs')
await build({
  stdin: { contents: "export { planDocumentReplacement } from './src/document-repair.ts'; export { readWorkspace } from './src/av-workspace.ts'; export { verifyOperations } from './src/native-verification.ts'", resolveDir: process.cwd() },
  outfile, bundle: true, platform: 'node', format: 'esm',
})
const { planDocumentReplacement, readWorkspace, verifyOperations } = await import(pathToFileURL(outfile).href)

const id = (c: string) => '20261221000000-' + c.repeat(7)
const [old, next, successor, child, tree, otherTree, taskA, taskB, taskC, edge, otherEdge] = [...'abcdefghijk'].map(id)
const schema = {
  nativeStorage: 3,
  tasks: { avID: 'tasks', blockID: 'taskBlock', document: 'doc', status: 'status', explicit: 'explicit', effective: 'effective' },
  trees: { avID: 'trees', blockID: 'treeBlock', legacyID: 'legacy' },
  edges: { avID: 'edges', blockID: 'edgeBlock', tree: 'tree', source: 'source', target: 'target', kind: 'kind', origin: 'origin' },
  edgeTreeID: 'treeID',
  edgeDocuments: { source: 'sourceDoc', target: 'targetDoc' },
}
const rel = (blockID: string, ...blockIDs: string[]) => ({ blockID, type: 'relation', relation: { blockIDs } })
const txt = (blockID: string, content: string) => ({ blockID, type: 'text', text: { content } })
const choice = (blockID: string, content: string) => ({ blockID, type: 'select', mSelect: [{ content }] })
const primary = (blockID: string, content: string, doc?: string) => ({ blockID, type: 'block', block: { id: doc, content } })
type Value = ReturnType<typeof rel> | ReturnType<typeof txt> | ReturnType<typeof choice> | ReturnType<typeof primary>
const field = (key: string, type: string, ...values: Value[]) => ({ key: { id: key, type }, values })
const doc = (id: string, ancestors: string[] = []) => ({ id, path: id, title: id, status: 'todo', ancestors })

function fixture({ oldBound = true, existingNew = true } = {}) {
  const data = {
    trees: { keyValues: [field('primary', 'block', primary(tree, 'Repair'), primary(otherTree, 'Other'))] },
    tasks: { keyValues: [
      field('primary', 'block', primary(taskB, 'successor', successor),
        ...(oldBound ? [primary(taskA, 'old', old)] : []),
        ...(existingNew ? [primary(taskC, 'replacement', next)] : [])),
      field('doc', 'text', txt(taskB, successor), ...(oldBound ? [txt(taskA, old)] : []), ...(existingNew ? [txt(taskC, next)] : [])),
      field('explicit', 'relation', rel(taskB, tree), ...(oldBound ? [rel(taskA, tree, otherTree)] : []), ...(existingNew ? [rel(taskC, otherTree)] : [])),
      field('status', 'select', ...(oldBound ? [choice(taskA, '进行中')] : []), ...(existingNew ? [choice(taskC, '已完成')] : [])),
      field('custom', 'text', ...(oldBound ? [txt(taskA, 'keep my task notes')] : [])),
    ] },
    edges: { keyValues: [
      field('primary', 'block', primary(edge, 'manual'), primary(otherEdge, 'other manual')),
      field('treeID', 'text', txt(edge, tree), txt(otherEdge, otherTree)),
      field('tree', 'relation', rel(edge, tree), rel(otherEdge, otherTree)),
      field('sourceDoc', 'text', txt(edge, old), txt(otherEdge, old)),
      field('targetDoc', 'text', txt(edge, successor), txt(otherEdge, next)),
      field('source', 'relation', rel(edge, ...(oldBound ? [taskA] : [])), rel(otherEdge, ...(oldBound ? [taskA] : []))),
      field('target', 'relation', rel(edge, taskB), rel(otherEdge, ...(existingNew ? [taskC] : []))),
      field('kind', 'select', choice(edge, '硬依赖'), choice(otherEdge, '软依赖')),
      field('origin', 'select', choice(edge, '手动'), choice(otherEdge, '手动')),
      field('custom', 'text', txt(edge, 'keep my edge notes')),
    ] },
  }
  const replacement = doc(next)
  const docs = new Map([[next, replacement], [successor, doc(successor)]])
  const snapshot = () => {
    const current = readWorkspace(schema, data, {})
    current.workspace.trees[0].missingDocuments = [{ ...doc(old), missing: true }]
    return current
  }
  const plan = () => planDocumentReplacement(schema, snapshot(), tree, old, replacement, docs)
  return { data, docs, plan, snapshot }
}

test('repair replaces one explicit membership and exact endpoint cells without touching authorship', () => {
  const { plan, snapshot } = fixture()
  const current = snapshot()
  const before = structuredClone(current)
  const operations = plan()
  assert.deepEqual(operations.map(({ avID, rowID, keyID, data }: any) =>
    [avID, rowID, keyID, data.text?.content ?? data.relation?.blockIDs]), [
    ['tasks', taskC, 'explicit', [otherTree, tree]],
    ['edges', edge, 'sourceDoc', next],
    ['edges', edge, 'source', [taskC]],
    ['tasks', taskA, 'explicit', [otherTree]],
  ])
  const edgeRows = new Map([...current.edges.values()].map((row: any) => [row.id, row]))
  const tables = new Map([['tasks', current.allTaskRows], ['edges', edgeRows]])
  for (const { avID, rowID, keyID, data } of operations) tables.get(avID).get(rowID).cells.set(keyID, data)
  verifyOperations(operations, tables)
  assert.deepEqual(current.tasks.get(old).cells.get('custom'), before.tasks.get(old).cells.get('custom'))
  assert.deepEqual(current.tasks.get(next).cells.get('status'), before.tasks.get(next).cells.get('status'))
  assert.deepEqual(edgeRows.get(edge).cells.get('custom'), before.edges.get(JSON.stringify([tree, old, successor, 'manual'])).cells.get('custom'))
  assert.deepEqual(edgeRows.get(otherEdge), before.edges.get(JSON.stringify([otherTree, old, next, 'manual'])))
})

test('a durable dependency alone can be repaired when the old native row and both display links are missing', () => {
  const { data, plan } = fixture({ oldBound: false, existingNew: false })
  data.edges.keyValues.find(f => f.key.id === 'target')!.values.shift()
  const operations = plan()
  const [row] = operations[0].srcs
  assert.equal(row.id, next)
  assert.equal(row.isDetached, false)
  assert.ok(operations.slice(1).every((op: any) => op.action === 'updateAttrViewCell'))
  assert.deepEqual(operations.slice(1).map((op: any) => [op.rowID, op.keyID]), [
    [row.itemID, 'doc'], [row.itemID, 'status'], [row.itemID, 'explicit'], [edge, 'sourceDoc'], [edge, 'source'],
  ])
  assert.deepEqual(operations.at(-1).data.relation.blockIDs, [row.itemID])
})

test('repair refuses recovered original, unproved identity, existing membership and related orphan', () => {
  const a = fixture()
  a.docs.set(old, doc(old))
  assert.throws(a.plan, /已可用/)
  const b = fixture({ oldBound: false })
  b.data.edges.keyValues.find(f => f.key.id === 'sourceDoc')!.values[0] = txt(edge, child)
  assert.throws(b.plan, /无法确认/)
  const c = fixture()
  c.data.tasks.keyValues.find(f => f.key.id === 'explicit')!.values.push(rel(taskC, tree, otherTree))
  assert.throws(c.plan, /已有节点/)
  const d = fixture()
  d.data.edges.keyValues.find(f => f.key.id === 'source')!.values[0] = rel(edge, taskB)
  assert.throws(d.plan, /关联有冲突/)
})

test('repair refuses ambiguous detached identities and legacy composition overrides', () => {
  const a = fixture()
  a.data.tasks.keyValues.find(f => f.key.id === 'doc')!.values[0] = txt(taskB, old)
  assert.throws(a.plan, /关联有冲突/)
  const b = fixture()
  b.data.edges.keyValues.find(f => f.key.id === 'origin')!.values[0] = choice(edge, '父子覆盖')
  assert.throws(b.plan, /父子关系覆盖/)
})

test('repair rejects execution deadlock introduced by expanding the replacement subtree', () => {
  const { docs, plan } = fixture()
  docs.set(successor, doc(successor, [next]))
  assert.throws(plan, /循环依赖或执行死锁/)
})
