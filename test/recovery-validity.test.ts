// Exercise the actual AV recovery transaction with a mocked SiYuan API.
import { test, after } from 'node:test'
import { strictEqual, deepStrictEqual, rejects } from 'node:assert'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = await mkdtemp(join(tmpdir(), 'tasktree-test-'))
after(() => rm(dir, { recursive: true, force: true }))
await build({ entryPoints: ['src/av-workspace.ts'], outfile: join(dir, 'recovery.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' })
const { restoreMissingRows } = await import(pathToFileURL(join(dir, 'recovery.mjs')).href)
const id = '20260101000000-aaaaaaa'
const task = '20260101000000-bbbbbbb'
const tree = '20260101000000-ccccccc'
const schema = {
  tasks: { avID: 'tasks', blockID: 'tasks-block', document: 'doc', status: 'status', explicit: 'explicit', effective: 'effective' },
  trees: { avID: 'trees', blockID: 'trees-block' },
  edges: { avID: 'edges', blockID: 'edges-block', tree: 'tree', source: 'source', target: 'target' },
}
const database = (ids: string[]) => ({ keyValues: [{ key: { id: 'primary', type: 'block' }, values: ids.map(blockID => ({ blockID, type: 'block' })) }] })
const data = { tasks: database([]), trees: database([tree]), edges: database([]) }
const recovery = { tasks: [{ id: task, docID: id, title: 'task', status: 'doing', treeItems: [tree] }], edges: [] }

function api(state: 'exists' | 'deleted' | 'error') {
  const writes: any[] = []
  globalThis.fetch = async (input, init) => {
    const path = String(input)
    if (path.endsWith('query/sql') && state === 'error') throw Error('network failure')
    let data: unknown = null
    if (path.endsWith('notebook/lsNotebooks')) data = { notebooks: [{ closed: false, encrypted: false }] }
    if (path.endsWith('query/sql')) data = [{ count: state === 'exists' ? 1 : 0, ids: state === 'exists' ? id : null }]
    if (path.endsWith('transactions')) writes.push(JSON.parse(String(init?.body)))
    return new Response(JSON.stringify({ code: 0, data, msg: '' }), { status: 200 })
  }
  return writes
}

test('restores a positively confirmed document with its original row and tree membership', async () => {
  const writes = api('exists')
  strictEqual(await restoreMissingRows(schema, data, recovery), true)
  strictEqual(writes.length, 1)
  const operations = writes[0].transactions[0].doOperations
  deepStrictEqual(operations[0].srcs, [{ id, itemID: task, isDetached: false }])
  strictEqual(operations.some((op: any) => op.keyID === 'explicit' && op.data.relation.blockIDs[0] === tree), true)
})

test('never restores a deleted or unknown document', async () => {
  let writes = api('deleted')
  strictEqual(await restoreMissingRows(schema, data, recovery), false)
  strictEqual(writes.length, 0)
  writes = api('error')
  await rejects(restoreMissingRows(schema, data, recovery))
  strictEqual(writes.length, 0)
})

test('does not restore a stale backup when the same document already has a different row', async () => {
  const writes = api('exists')
  const replacement = '20260101000000-ddddddd'
  const rebound = { ...data, tasks: { keyValues: [{ key: { id: 'primary', type: 'block' }, values: [
    { blockID: replacement, type: 'block', block: { id } },
  ] }] } }
  strictEqual(await restoreMissingRows(schema, rebound, recovery), false)
  strictEqual(writes.length, 0)
})
