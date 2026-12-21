import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = await mkdtemp(join(tmpdir(), 'tt-migration-'))
after(() => rm(dir, { recursive: true, force: true }))
await build({ entryPoints: ['src/av-schema.ts'], outfile: join(dir, 'schema.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' })
const { migrateTaskFields, taskFieldSpecs } = await import(pathToFileURL(join(dir, 'schema.mjs')).href)
const base = () => ({ docID: 'doc', tasks: { avID: 'av', blockID: 'block' } })
function mock(conflict = false, interrupted = false) {
  let saved: any, adds = 0, failed = false
  const insertedAfter: string[] = []
  const db: any = { name: 'tasks', views: [], keyValues: [{ key: { id: 'primary', type: 'block', name: 'task' } }] }
  if (conflict) db.keyValues.push({ key: { id: 'user-field', type: 'text', name: '重要性' } })
  globalThis.fetch = async (input, init) => {
    const path = String(input), body = JSON.parse(String(init?.body)), result: any = { code: 0, msg: '', data: null }
    if (path.endsWith('attr/setBlockAttrs')) saved = JSON.parse(body.attrs['custom-tasktree-databases'])
    if (path.endsWith('av/getAttributeView')) result.data = { av: structuredClone(db) }
    if (path.endsWith('av/addAttributeViewKey')) {
      assert.equal(body.blockID, 'block', 'migration must address the database block')
      if (interrupted && adds === 2 && !failed) { failed = true; result.code = 1; result.msg = 'interrupted' }
      else { adds++; insertedAfter.push(body.previousKeyID); db.keyValues.push({ key: { id: body.keyID, name: body.keyName, type: body.keyType } }) }
    }
    if (path.endsWith('transactions')) for (const op of body.transactions[0].doOperations) {
      if (op.action === 'updateAttrViewColOptions') db.keyValues.find((f: any) => f.key.id === op.id).key.options = op.data
    }
    return new Response(JSON.stringify(result), { status: 200 })
  }
  return { db, insertedAfter, get saved() { return saved }, get adds() { return adds } }
}
test('field migration resumes with stable IDs and is idempotent', async () => {
  const fixture = mock(false, true)
  await assert.rejects(migrateTaskFields(base()), /interrupted/)
  const ids = fixture.saved.taskFields
  const schema = await migrateTaskFields(fixture.saved)
  assert.deepEqual(schema.taskFields, ids)
  assert.equal(fixture.adds, Object.keys(taskFieldSpecs).length)
  await migrateTaskFields(schema)
  assert.equal(fixture.adds, Object.keys(taskFieldSpecs).length)
})
test('same-name user fields are never bound or changed', async () => {
  const fixture = mock(true)
  await assert.rejects(migrateTaskFields(base()), /同名/)
  assert.equal(fixture.adds, 0)
  assert.equal(fixture.db.keyValues[1].key.id, 'user-field')
})

test('existing v1.1 schemas gain a board field without changing other IDs', async () => {
  const fixture = mock()
  const schema = await migrateTaskFields(base())
  const original = { ...schema.taskFields }
  const old = { ...schema, taskFields: { ...schema.taskFields } }
  delete old.taskFields.board
  fixture.db.keyValues = fixture.db.keyValues.filter((field: any) => field.key.id !== original.board)
  const upgraded = await migrateTaskFields(old)
  for (const key of Object.keys(original).filter(key => key !== 'board')) assert.equal(upgraded.taskFields[key], original[key])
  assert.ok(upgraded.taskFields.board)
})

test('explicit and effective relations may not share one AV key', async () => {
  const { parseSchema } = await import(pathToFileURL(join(dir, 'schema.mjs')).href)
  let n = 0
  const address = () => '20261209000000-' + String(++n).padStart(7,'0')
  const fields = (...names:string[]) => Object.fromEntries(['avID','blockID',...names].map(name => [name,address()]))
  const schema = { version:1, docID:address(), ready:true, trees:fields('legacyID'),
    tasks:fields('document','status','explicit','effective'), edges:fields('tree','source','target','kind','origin','effective','status') }
  assert.doesNotThrow(()=>parseSchema(schema.docID, JSON.stringify(schema)))
  schema.tasks.effective = schema.tasks.explicit
  assert.throws(()=>parseSchema(schema.docID,JSON.stringify(schema)), /重复地址/)
})


test('fresh V3 creates only authored knobs and reserved composition, retaining IDs after interruption', async () => {
  const fixture = mock(false, true)
  fixture.db.keyValues.push({ key: { id:'explicit', type:'relation', name:'显式归属' } })
  await assert.rejects(migrateTaskFields({ ...base(), tasks:{...base().tasks, explicit:'explicit'}, sourceProfile: 'clean' }), /interrupted/)
  assert.equal(fixture.insertedAfter[0], 'explicit')
  const planned = fixture.saved
  assert.deepEqual(Object.keys(planned.taskFields).sort(), ['importance', 'scheduled', 'due', 'duration', 'composite'].sort())
  const user = { key: { id: 'mine', type: 'text', name: '阻塞原因（TaskTree）' }, values: [{ text: {content:'authored'} }] }
  fixture.db.keyValues.push(user)
  const schema = await migrateTaskFields(planned)
  assert.deepEqual(schema.taskFields, planned.taskFields)
  assert.equal(fixture.adds, 5)
  assert.equal(fixture.db.keyValues.find((f: any) => f.key.id === schema.taskFields.composite).key.name, '包含子任务（预留，尚未启用）')
  await migrateTaskFields(schema)
  assert.equal(fixture.adds, 5)
  assert.deepEqual(fixture.db.keyValues.find((f: any) => f.key.id === 'mine'), user)
})

test('resuming a partial setup never removes a user-authored empty same-name select', async t => {
  const bytes = await build({ entryPoints: ['src/av.ts'], write: false, bundle:true, platform:'node', format:'esm' })
  const {setupDatabase} = await import('data:text/javascript;base64,' + Buffer.from(bytes.outputFiles[0].contents).toString('base64'))
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  const deleted: string[] = []
  const ref = {avID: 'av', blockID: 'block'}
  let attached = true
  globalThis.fetch = async (input, init) => {
    const path = String(input), args = JSON.parse(String(init?.body))
    const data = path.endsWith('query/sql') ? (attached ? [{id:ref.blockID}] : []) :
      path.endsWith('av/getAttributeView') ? {av:{id: ref.avID, name:'tasks', views:[{type:'table'}],
        keyValues: [{key:{id:'p',type:'block'}}, {key:{id:'u',type:'select',name:'Select'}}]}} : null
    if (path.endsWith('av/removeAttributeViewKey')) deleted.push(args.keyID)
    return Response.json({code:0,data})
  }
  await setupDatabase(ref,'doc','tasks',[],false)
  assert.deepEqual(deleted,[])
  attached=false
  await setupDatabase(ref,'doc','tasks',[],false)
  assert.deepEqual(deleted,[])
  await setupDatabase(ref,'doc','tasks',[],true)
  assert.deepEqual(deleted,['u'])
})
