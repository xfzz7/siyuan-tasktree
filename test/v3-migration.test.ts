import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'

const moduleBytes = await build({ entryPoints: ['src/av-schema.ts'], write: false, bundle: true, platform: 'node', format: 'esm' })
const { parseSchema, taskFieldSpecs } = await import('data:text/javascript;base64,' + Buffer.from(moduleBytes.outputFiles[0].contents).toString('base64'))

let n = 0
const id = () => '20261209000000-' + String(++n).padStart(7, '0')
const fields = (...keys: string[]) => Object.fromEntries(keys.map(key => [key, id()]))
function v2() {
  return {
    version: 1, docID: id(), ready: true, nativeStorage: 2,
    tasks: fields('avID', 'blockID', 'document', 'status', 'explicit', 'effective'),
    trees: fields('avID', 'blockID', 'legacyID'),
    edges: fields('avID', 'blockID', 'tree', 'source', 'target', 'kind', 'origin', 'effective', 'status'),
    edgeDocuments: fields('source', 'target'), taskFields: fields(...Object.keys(taskFieldSpecs)),
  }
}
const parse = (schema: any) => parseSchema(schema.docID, JSON.stringify(schema))

test('V2 cannot smuggle a calculation target into source storage', () => {
  const schema = v2()
  assert.deepEqual(parse(schema), schema)
  assert.throws(() => parse({ ...schema, calculation: { ...schema.tasks, fields: schema.taskFields } }))
  assert.throws(() => parse({ ...schema, edgeTreeID: schema.edges.kind }))
  assert.throws(() => parse({ ...schema, nativeStorage: 3 }))
  assert.throws(() => parse({ ...schema, nativeStorage: 4 }))
})

test('clean master identity is explicit, not inferred from an incomplete legacy sync', () => {
  const schema = v2()
  delete schema.tasks.effective
  for (const key of ['execution','board','blockers','urgency']) delete schema.taskFields[key]
  assert.throws(() => parse(schema))
  assert.doesNotThrow(() => parse({ ...schema, sourceProfile: 'clean' }))
  assert.throws(() => parse({ ...schema, sourceProfile: 'unknown' }))
  assert.throws(() => parse({ ...schema, sourceProfile: 'clean', presentationRevision: 1 }))
  const { composite, ...missingReservedKey } = schema.taskFields
  assert.throws(() => parse({ ...schema, taskFields: missingReservedKey, sourceProfile: 'clean' }))
})

async function migration() {
  const bundle = await build({
    stdin: { contents: "export { migrateV3 } from './src/v3-migration'; export { calcSpecs } from './src/calculation'", resolveDir: process.cwd() },
    write: false, bundle: true, platform: 'node', format: 'esm',
    plugins: [{ name: 'without-mcp', setup(build) {
      build.onResolve({ filter: /native-views$/ }, () => ({ path: 'views', namespace: 'test' }))
      build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: 'export const initializeDefaultViews = async schema => schema' }))
    } }],
  })
  return import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
}

function fixture(t: any) {
  const schema = v2()
  const treeRow = id(), edgeRow = id(), task = id()
  const block = (blockID = id()) => ({ key: { id: id(), type: 'block' }, values: [{ blockID, block: { content: 'title' } }] })
  const views = [{ id: id(), name: 'custom', type: 'table' }]
  const trees = { views, keyValues: [block(treeRow), { key: { id: schema.trees.legacyID, type: 'text' }, values: [{ blockID: treeRow, text: { content: 'legacy' } }] }] }
  const tasks = { views, keyValues: [block(task), { key: { id: schema.tasks.status, type: 'select' }, values: [{ blockID: task, mSelect: [{ content: '已归档' }] }] }] }
  const edges = { views, keyValues: [block(edgeRow), { key: { id: schema.edges.tree, type: 'relation' }, values: [{ blockID: edgeRow, relation: { blockIDs: [treeRow] } }] }] }
  const db: any = { [schema.trees.avID]: trees, [schema.tasks.avID]: tasks, [schema.edges.avID]: edges }
  const state: any = { schema, db, writes: 0, fail: '', changeStatus: false }
  const previous = globalThis.fetch
  t.after(() => { globalThis.fetch = previous })
  globalThis.fetch = async (url, opts) => {
    const path = String(url).slice('/api/'.length)
    if (state.fail === path) throw new Error('interrupt')
    const args = JSON.parse(String(opts?.body))
    let data: any = null
    if (path === 'attr/getBlockAttrs') data = { 'custom-tasktree-databases': JSON.stringify(state.schema) }
    else if (path === 'attr/setBlockAttrs') {
      state.schema = JSON.parse(args.attrs['custom-tasktree-databases'])
      state.writes++
    } else if (path === 'av/getAttributeView') {
      if (state.detached && args.blockID === state.schema.calculation.blockID) throw new Error('carrier not found')
      data = { av: db[args.id] }
    } else if (path === 'file/readDir') data = Object.keys(db).map(key => ({ name: key + '.json', isDir: false }))
    else if (path === 'block/checkBlocksExist') data = { [args.ids[0]]: !state.detached && !!db[state.schema.calculation.avID] }
    else if (path === 'query/sql') data = []
    else if (path === 'block/appendBlock') { state.writes++; state.detached = false }
    else if (path === 'av/renderAttributeView') db[args.id] ??= { views: [], keyValues: [{ key: { id: id(), type: 'block' }, values: [] }] }
    else if (path === 'av/addAttributeViewKey') {
      if (args.avID === schema.edges.avID && state.raceTree) {
        db[args.avID].keyValues[1].values[0].relation.blockIDs = []
      }
      db[args.avID].keyValues.push({ key: { id: args.keyID, name: args.keyName, type: args.keyType }, values: [] })
      state.writes++
    } else if (path === 'transactions') {
      state.writes++
      for (const op of args.transactions[0].doOperations) {
        if (op.action === 'updateAttrViewCell') {
          assert.equal(op.avID, schema.edges.avID)
          assert.equal(op.keyID, state.schema.edgeTreeID)
          db[op.avID].keyValues.find((field: any) => field.key.id === op.keyID).values.push({ ...op.data, blockID: op.rowID })
          const primary = db[op.avID].keyValues[0].values[0].block
          primary.updated = Date.now()
          if (state.rename) primary.content = 'edited'
          if (state.changeStatus) db[schema.tasks.avID].keyValues[1].values[0].mSelect[0].content = '待办'
        } else if (op.action === 'setAttrViewName') db[op.id].name = op.data
        else if (op.action === 'updateAttrViewColOptions') db[op.avID].keyValues.find((field: any) => field.key.id === op.id).key.options = op.data
        else throw new Error(op.action)
      }
    } else if (path !== 'sqlite/flushTransaction') throw new Error('Unexpected endpoint ' + path)
    return Response.json({ code: 0, data })
  }
  return state
}

test('V3 resumes interrupted migration, preserves intent and views, validates addresses and stays idle on retry', async t => {
  const { migrateV3 } = await migration()
  const f = fixture(t)
  const tasks = structuredClone(f.db[f.schema.tasks.avID])
  f.fail = 'av/addAttributeViewKey'
  await assert.rejects(migrateV3(f.schema), /interrupt/)
  assert.equal(f.schema.nativeStorage, 3)
  assert.equal(f.schema.v3Pending, true)
  const planned = f.schema.calculation
  f.fail = ''
  const done = await migrateV3(f.schema)
  assert.equal(done.v3Pending, undefined)
  assert.deepEqual(done.calculation, planned)
  assert.deepEqual(f.db[done.tasks.avID], tasks)
  assert.equal(f.db[done.edges.avID].keyValues.at(-1).values[0].text.content, 'legacy')
  assert.throws(() => parse({ ...done, calculation: { ...planned, avID: done.tasks.avID } }))
  assert.throws(() => parse({ ...done, calculation: { ...planned, fields: { ...planned.fields, manual: planned.fields.status } } }))
  const writes = f.writes
  assert.deepEqual(await migrateV3(done), done)
  assert.equal(f.writes, writes)
})

test('concurrent source edits prevent finalizing migration', async t => {
  const { migrateV3 } = await migration()
  const f = fixture(t)
  f.changeStatus = true
  await assert.rejects(migrateV3(f.schema), /变化|校验/)
  assert.ok(f.schema.v3Pending)
})


test('tree ID backfill can touch block.updated but cannot change a dependency title', async t => {
  const { migrateV3 } = await migration()
  const f = fixture(t)
  f.rename = true
  await assert.rejects(migrateV3(f.schema), /校验/)
  assert.equal(f.schema.v3Pending, true)
})

test('explicit maintenance reattaches an isolated calculation AV only after checking its contents', async t => {
  const { migrateV3 } = await migration()
  const f = fixture(t)
  const schema = await migrateV3(f.schema)
  const calc = f.db[schema.calculation.avID]
  const writes = f.writes
  f.detached = true
  calc.keyValues.push({ key: { id: id(), type: 'relation' } })
  await assert.rejects(migrateV3(schema), /关联/)
  assert.equal(f.writes, writes)
  calc.keyValues.pop()
  assert.deepEqual(await migrateV3(schema), schema)
  assert.equal(f.detached, false)
  assert.equal(f.writes, writes + 1)
})

test('only explicit replacement of completed V3 allocates a fresh calculation AV and leaves the original intact', async t => {
  const { migrateV3 } = await migration()
  const f = fixture(t)
  await assert.rejects(migrateV3(f.schema, true), /V3/)
  assert.equal(f.writes, 0)
  const initial = await migrateV3(f.schema)
  const { avID, blockID } = initial.calculation
  const original = f.db[avID]
  original.id = initial.tasks.avID
  const writes = f.writes
  await assert.rejects(migrateV3(initial), /不匹配/)
  assert.equal(f.writes, writes)
  original.keyValues = null
  const before = structuredClone(f.db)
  const replaced = await migrateV3(initial, true)
  assert.notEqual(replaced.calculation.avID, avID)
  assert.notEqual(replaced.calculation.blockID, blockID)
  assert.equal(replaced.edgeTreeID, initial.edgeTreeID)
  assert.equal(replaced.v3Pending, undefined)
  for (const key of Object.keys(before)) assert.deepEqual(f.db[key], before[key])
  assert.deepEqual(await migrateV3(replaced), replaced)
})

test('replacement cannot bypass an unfinished upgrade and interrupted rebuild never backfills source IDs', async t => {
  const { migrateV3 } = await migration()
  const f = fixture(t)
  const initial = await migrateV3(f.schema)
  const edge = f.db[initial.edges.avID]
  edge.keyValues.at(-1).values = []
  const before = structuredClone(edge)
  f.fail = 'av/addAttributeViewKey'
  await assert.rejects(migrateV3(initial, true), /interrupt/)
  assert.equal(f.schema.v3Pending, 'rebuild')
  const target = f.schema.calculation
  f.fail = ''
  await assert.rejects(migrateV3(f.schema, true), /V3/)
  const checked = await migrateV3(f.schema)
  assert.deepEqual(checked.calculation, target)
  assert.deepEqual(edge, before)
})

test('changed tree relation during column setup cancels stale identity backfill', async t => {
  const { migrateV3 } = await migration()
  const f = fixture(t)
  f.raceTree = true
  await assert.rejects(migrateV3(f.schema), /变化|校验/)
  assert.equal(f.schema.v3Pending, true)
  assert.deepEqual(f.db[f.schema.edges.avID].keyValues.at(-1).values, [])
})
