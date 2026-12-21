// Real kernel, real AV files, synthetic two-device file sync. No existing workspace or OSS access.
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, readdir, stat, symlink, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

if (process.env.TASKTREE_NATIVE_TEST !== '1' || !process.env.SIYUAN_RESOURCES) {
  throw Error('Requires TASKTREE_NATIVE_TEST=1 and SIYUAN_RESOURCES pointing to the Linux resources directory')
}
const resources = resolve(process.env.SIYUAN_RESOURCES)
const tmp = await mkdtemp(join(tmpdir(), 'tasktree-v3-'))
console.log('Generated workspaces and evidence:', tmp)
const plugin = 'siyuan-tasktree'
const baseline = '80d73228314ffbafd2b611058482118785cb0905'
const old = join(tmp, 'v2')
await mkdir(old)
execFileSync('tar', ['-x', '-C', old], {
  input: execFileSync('git', ['archive', baseline, 'src'], { maxBuffer: 20e6 }),
})
await symlink(resolve('node_modules'), join(old, 'node_modules'))

async function bundle(dir, name) {
  const outfile = join(tmp, name + '.mjs')
  const contents = `export { avWorkspace } from './src/av-workspace.ts'
    export { readTreeDocuments, request } from './src/siyuan.ts'
    export * from './src/av.ts'`
  await build({ stdin: { contents, resolveDir: dir }, outfile, bundle: true, platform: 'node', format: 'esm' })
  return import(pathToFileURL(outfile).href)
}

const v2 = await bundle(old, 'old')
const next = await bundle(process.cwd(), 'new')
const { request, readDatabase, rows, readTreeDocuments, avWorkspace } = next
let origin, inject, transactions = 0
const transport = globalThis.fetch
globalThis.fetch = async (url, opts) => {
  const target = new URL(url, origin)
  assert.equal(target.origin, origin)
  if (target.pathname === '/api/transactions') transactions++
  if (inject) await inject(target.pathname, opts)
  return transport(target, opts)
}

const root = device => join(tmp, device, 'ws')
const data = device => join(root(device), 'data')
async function kernel(device, test) {
  const port = device === 'phone' ? 16895 : 16894
  origin = 'http://127.0.0.1:' + port
  const home = join(tmp, device)
  await mkdir(join(data(device), 'plugins', plugin), { recursive: true })
  await cp('icon.png', join(data(device), 'plugins', plugin, 'icon.png'))
  const child = spawn(join(resources, 'kernel/SiYuan-Kernel'), [
    'serve', '--home-dir=' + home, '--workspace=' + root(device), '--port=' + port,
    '--fixed-port=false', '--lang=zh-CN',
  ], { env: { ...process.env, HOME: home }, cwd: resources, stdio: 'ignore' })
  const exited = new Promise((done, reject) => {
    child.once('exit', done)
    child.once('error', reject)
  })
  let ready = false
  try {
    for (let i = 0; i < 600; i++) {
      assert.equal(child.exitCode, null, 'kernel exited early')
      const system = (await request('system/getConf', {}).catch(() => null))?.conf?.system
      if (system) {
        const file = JSON.parse(await readFile(join(root(device), 'conf/conf.json'), 'utf8'))
        assert.equal(file.system.workspaceDir, root(device))
        assert.ok(system.id && system.id === file.system.id, 'refuse unrelated server')
        ready = true
        console.log(device, system.kernelVersion)
        break
      }
      await delay(100)
    }
    assert.ok(ready, 'kernel unavailable')
    await test()
  } finally {
    inject = undefined
    if (ready) await request('system/exit', { force: false }).catch(() => {})
    if (!ready || await Promise.race([exited, delay(8000, 'timeout', { ref: false })]) === 'timeout') child.kill()
    await exited
  }
}

async function snapshot(device) {
  const base = data(device)
  const files = (await readdir(base, { recursive: true })).filter(file =>
    /^storage\/av\/[^/]+\.json$/.test(file) || file.endsWith('.sy')).sort()
  const result = {}
  for (const file of files) {
    const path = join(base, file)
    const sha256 = createHash('sha256').update(await readFile(path)).digest('hex')
    result[file] = { sha256, mtimeNs: String((await stat(path, { bigint: true })).mtimeNs) }
  }
  return result
}

const avPath = ref => 'storage/av/' + ref.avID + '.json'
const realTime = Date.now
const now = realTime()
const hour = 3600000
const node = (docId, title) => ({ docId, title, x: 0, y: 0 })
const treeID = '20261210000000-abcdefg'
let a, b, c, notebook, dashboard, schema
async function create(path) {
  for (let i = 0; ; i++) {
    try {
      return await request('filetree/createDocWithMd', { notebook, path: '/' + path, markdown: path })
    } catch (error) {
      if (i > 20 || !error.message.includes('document metadata is not ready')) throw error
      await delay(150)
    }
  }
}
async function indexed(ids) {
  for (let i = 0; i < 50; i++) {
    await request('sqlite/flushTransaction', {})
    const docs = await readTreeDocuments(ids)
    if (ids.every(id => docs.has(id))) return docs
    await delay(100)
  }
  throw Error('fixture documents not indexed')
}
const readSchema = async () => JSON.parse((await request('attr/getBlockAttrs', { id: dashboard }))['custom-tasktree-databases'])
const refresh = async store => {
  const workspace = await store.load()
  const docs = await readTreeDocuments(workspace.trees.flatMap(t => t.nodes.map(n => n.docId)))
  await store.sync(workspace, docs, false)
  return { workspace, docs }
}

await kernel('pc', async () => {
  const store = v2.avWorkspace(plugin)
  const initial = await store.load()
  dashboard = store.dashboardID()
  schema = await readSchema()
  assert.equal(schema.nativeStorage, 2)
  notebook = (await request('notebook/createNotebook', { name: 'synthetic' })).notebook.id
  b = await create('B')
  c = await create('C')
  const documents = await indexed([b, c])
  initial.trees.push({ id: treeID, name: 'Test', nodes: [node(b, 'B'), node(c, 'C')],
    edges: [{ source: c, target: b, kind: 'soft' }] })
  await store.sync(initial, documents, true)
  await store.setAttribute(b, 'due', { timestamp: now + 25 * hour, hasTime: true })
  await store.setAttribute(b, 'importance', '高')
  await store.setStatus(c, 'archived')
  await refresh(store)
  const file = avPath(schema.tasks)
  const before = await snapshot('pc')
  Date.now = () => realTime() + 2 * hour
  await refresh(store)
  const after = await snapshot('pc')
  assert.notEqual(after[file].sha256, before[file].sha256, 'V2 writes the task AV across a deadline threshold')
  console.log('V2 task file at +0h and +2h', before[file], after[file])
  Date.now = realTime
  await refresh(store)
})
await cp(data('pc'), data('backup'), { recursive: true })
await kernel('empty', async () => {
  assert.deepEqual((await request('notebook/lsNotebooks', {})).notebooks, [])
  // A new/unsynced client is indistinguishable from an empty installation.
  await assert.rejects(avWorkspace(plugin).load(), /未找到 TaskTree|显式升级/)
  assert.deepEqual(await snapshot('empty'), {}, 'startup must not create authoritative AVs')
})

async function verifyIdentity(source, target, kind) {
  const matches = [...rows(await readDatabase(schema.edges)).values()].filter(row =>
    row.cells.get(schema.edgeDocuments.source)?.text?.content === source &&
    row.cells.get(schema.edgeDocuments.target)?.text?.content === target &&
    row.cells.get(schema.edgeTreeID)?.text?.content === treeID)
  assert.equal(matches.length, 1)
  assert.equal(matches[0].cells.get(schema.edges.kind).mSelect[0].content, kind)
  return matches[0]
}

const calculated = async () => {
  const db = await readDatabase(schema.calculation)
  const result = new Map()
  for (const row of rows(db).values()) {
    const id = row.cells.get(schema.calculation.fields.document)?.text?.content
    assert.ok(id && !result.has(id), 'missing or duplicate identity')
    result.set(id, name => row.cells.get(schema.calculation.fields[name]))
  }
  return result
}

async function assertStable(device) {
  const before = await snapshot(device)
  transactions = 0
  await refresh(avWorkspace(plugin))
  assert.equal(transactions, 0, 'stable refresh sent a transaction')
  assert.deepEqual(await snapshot(device), before)
}

await kernel('pc', async () => {
  await indexed([dashboard, b, c])
  const before = await snapshot('pc')
  await assert.rejects(avWorkspace(plugin).load(), /未找到 TaskTree|显式升级/)
  assert.deepEqual(await snapshot('pc'), before, 'V2 migration requires explicit confirmation')
  const views = (await readDatabase(schema.tasks)).views
  let additions = 0
  inject = url => {
    if (url === '/api/av/addAttributeViewKey' && ++additions === 3) throw Error('interrupted migration')
  }
  await assert.rejects(avWorkspace(plugin).load(true), /interrupted migration/)
  inject = undefined
  const pending = await readSchema()
  assert.ok(pending.v3Pending)
  const interrupted = await snapshot('pc')
  await assert.rejects(avWorkspace(plugin).load(), /未找到 TaskTree|显式升级/)
  assert.deepEqual(await snapshot('pc'), interrupted, 'startup cannot resume migration')
  await assert.rejects(v2.avWorkspace(plugin).load(), /配置无效/)
  const store = avWorkspace(plugin)
  await store.load(true)
  schema = await readSchema()
  assert.equal(schema.nativeStorage, 3)
  assert.equal(schema.v3Pending, undefined)
  assert.deepEqual(pending.calculation.fields, schema.calculation.fields)
  assert.equal(pending.calculation.avID, schema.calculation.avID)
  assert.deepEqual((await readDatabase(schema.tasks)).views, views)
  const migrated = await snapshot('pc')
  await store.load(true)
  assert.deepEqual(await snapshot('pc'), migrated, 'repeated migration must be idle')
  const { docs } = await refresh(store)
  assert.equal(docs.get(c).status, 'archived')
  assert.equal(docs.get(b).attributes.importance, '高')
  assert.equal(docs.get(b).attributes.due.timestamp, now + 25 * hour)
  await verifyIdentity(c, b, '软依赖')
  assert.equal((await calculated()).get(b)('urgency').mSelect[0].content, '临近')
  await assertStable('pc')
  console.log('Resumed interrupted upgrade; preserved source views, manual fields, dependency and AV identities')
})

// Copy a *stopped* instance's native data directory. Each kernel has its own
// identity, index, process, and home. No changes are made to a live kernel's files.
await cp(data('pc'), data('phone'), { recursive: true })
const phoneBase = await snapshot('phone')
const calcFile = avPath(schema.calculation)
const sources = files => Object.fromEntries(Object.entries(files).filter(([path]) => path !== calcFile))
await kernel('pc', async () => {
  await indexed([b, c, dashboard])
  const store = avWorkspace(plugin)
  const workspace = await store.load()
  a = await create('A')
  const docs = await indexed([a, b, c])
  workspace.trees[0].nodes.push(node(a, 'A'))
  workspace.trees[0].edges.push({ source: a, target: b, kind: 'hard' })
  await store.sync(workspace, docs, true)
  assert.equal(store.calculationWarning(), '')
  await verifyIdentity(a, b, '硬依赖')
  assert.equal((await calculated()).get(b)('execution').mSelect[0].content, '被阻塞')
})
await cp(data('pc'), data('cloud'), { recursive: true })

Date.now = () => realTime() + 2 * hour
await kernel('phone', async () => {
  await indexed([b, c, dashboard])
  const before = await snapshot('phone')
  const store = avWorkspace(plugin)
  inject = async path => {
    if (path === '/api/transactions') throw Error('network down')
  }
  await refresh(store)
  assert.match(store.calculationWarning(), /network down/)
  assert.deepEqual(await snapshot('phone'), before, 'failed write should leave local files untouched')
  inject = async path => {
    if (path === '/api/av/getAttributeView') await delay(25)
  }
  const { docs } = await refresh(store)
  inject = undefined
  assert.equal(store.calculationWarning(), '')
  assert.equal(docs.has(a), false)
  assert.equal((await calculated()).get(b)('urgency').mSelect[0].content, '紧急')
  const after = await snapshot('phone')
  assert.deepEqual(sources(after), sources(before))
  assert.notEqual(after[calcFile].sha256, before[calcFile].sha256)
  console.log('Phone before and after refresh', before, after)
  await assertStable('phone')
})

// Worst-case merge: the stale phone wins *all* its locally changed files,
// without any field-level merging. Desktop then pulls the changed cloud files.
const phone = await snapshot('phone')
const delta = Object.keys(phone).filter(file => phoneBase[file]?.sha256 !== phone[file].sha256)
assert.deepEqual(sources(phone), sources(phoneBase))
assert.deepEqual(delta, [calcFile])
for (const file of delta) {
  await cp(join(data('phone'), file), join(data('cloud'), file))
  await cp(join(data('cloud'), file), join(data('pc'), file))
}

await kernel('pc', async () => {
  await indexed([a, b, c, dashboard])
  assert.equal((await calculated()).has(a), false, 'phone projection won')
  const before = await snapshot('pc')
  const store = avWorkspace(plugin)
  const { workspace, docs } = await refresh(store)
  assert.equal(store.calculationWarning(), '')
  assert.ok(docs.has(a) && docs.has(b))
  assert.ok(workspace.trees[0].edges.some(edge => edge.source === a && edge.target === b && edge.kind === 'hard'))
  const edge = await verifyIdentity(a, b, '硬依赖')
  const projection = await calculated()
  assert.equal(projection.get(b)('execution').mSelect[0].content, '被阻塞')
  assert.equal(projection.get(a)('link').url.content, 'siyuan://blocks/' + a)
  assert.equal(projection.size, 3)
  assert.deepEqual(sources(await snapshot('pc')), sources(before))
  console.log('Recovered A and hard A → B after phone-wins file conflict')

  const { avID, blockID, fields } = schema.calculation
  const ref = { avID, blockID }
  const db = await readDatabase(ref)
  const table = db.views.find(view => view.table)
  const id = next.nodeID()
  await next.transaction([
    { action: 'setAttrViewViewName', ...ref, id: table.id, data: 'My custom view' },
    next.insertRows(ref, [{ id, itemID: id, content: 'duplicate', isDetached: true }]),
    next.updateCell(ref, { id, cells: new Map() }, fields.document, next.textCell(b)),
  ])
  assert.equal(rows(await readDatabase(ref)).size, 4)
  await refresh(store)
  assert.equal((await calculated()).size, 3)
  const all = [...rows(await readDatabase(ref)).keys()]
  await next.transaction([next.removeRows(ref, all)])
  assert.equal(rows(await readDatabase(ref)).size, 0)
  await refresh(store)
  assert.equal((await calculated()).size, 3)
  assert.equal((await readDatabase(ref)).views.find(view => view.id === table.id).name, 'My custom view')
  assert.deepEqual(sources(await snapshot('pc')), sources(before))
  await assertStable('pc')
  console.log('Repaired duplicates and rebuilt all derived rows with custom view')

  await next.transaction([next.updateCell(schema.edges, edge, schema.edges.source, next.relationCell([]))])
  const cleared = await snapshot('pc')
  assert.ok((await refresh(store)).workspace.trees[0].edges.some(item => item.source === a && item.target === b))
  await verifyIdentity(a, b, '硬依赖')
  assert.deepEqual(sources(await snapshot('pc')), sources(cleared))
  console.log('Preserved dependency after native relation was cleared')
})

await rename(join(data('pc'), calcFile), join(tmp, 'missing-calculation.json'))
await kernel('pc', async () => {
  await indexed([a, b, c, dashboard])
  const store = avWorkspace(plugin)
  const before = await snapshot('pc')
  await refresh(store)
  assert.ok(store.calculationWarning())
  assert.deepEqual(await snapshot('pc'), before)
  await store.load(true)
  schema = await readSchema()
  await refresh(store)
  assert.equal(store.calculationWarning(), '')
  assert.equal((await calculated()).size, 3)
  const after = await snapshot('pc')
  for (const file of Object.keys(before).filter(file => !file.endsWith(dashboard + '.sy'))) {
    assert.deepEqual(before[file], after[file])
  }
  console.log('Restored missing calculation AV by explicit maintenance')
})

Date.now = realTime
await kernel('backup', async () => {
  await indexed([dashboard, b, c])
  const { docs, workspace } = await refresh(v2.avWorkspace(plugin))
  assert.equal((await readSchema()).nativeStorage, 2)
  assert.ok(workspace.trees[0].edges.some(item => item.source === c && item.target === b))
  assert.equal(docs.get(c).status, 'archived')
  assert.equal(docs.get(b).attributes.importance, '高')
  console.log('Isolated pre-upgrade data copy opened with 1.2.1')
})
