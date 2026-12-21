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
const prePresentation = 'b3ed49e97880b06a5e2d0cf360167b4018296058'
async function archivedSource(name, revision) {
  const dir = join(tmp, name)
  await mkdir(dir)
  execFileSync('tar', ['-x', '-C', dir], {
    input: execFileSync('git', ['archive', revision, 'src'], { maxBuffer: 20e6 }),
  })
  await symlink(resolve('node_modules'), join(dir, 'node_modules'))
  return dir
}
const old = await archivedSource('v2', baseline)
const v3old = await archivedSource('v3old', prePresentation)

async function bundle(dir, name) {
  const outfile = join(tmp, name + '.mjs')
  const contents = `export { avWorkspace } from './src/av-workspace.ts'
    export { readTreeDocuments, request } from './src/siyuan.ts'
    export { createWorkspace } from './src/workspace.ts'
    export * from './src/av.ts'`
  await build({ stdin: { contents, resolveDir: dir }, outfile, bundle: true, platform: 'node', format: 'esm' })
  return import(pathToFileURL(outfile).href)
}

const v2 = await bundle(old, 'old')
const priorV3 = await bundle(v3old, 'priorV3')
const next = await bundle(process.cwd(), 'new')
const { request, readDatabase, rows, readTreeDocuments, avWorkspace } = next
let origin, inject, sentOperations, transactions = 0
const unindexed = new Set()
const transport = globalThis.fetch
globalThis.fetch = async (url, opts) => {
  const target = new URL(url, origin)
  assert.equal(target.origin, origin)
  if (target.pathname === '/api/transactions') {
    transactions++
    sentOperations?.push(...JSON.parse(opts.body).transactions.flatMap(t => t.doOperations))
  }
  if (inject) await inject(target.pathname, opts)
  const result = await transport(target, opts)
  if (!unindexed.size || target.pathname !== '/api/query/sql' || !result.ok) return result
  // Delay a known note's visibility to the plugin, without deleting real files
  // or faking any kernel AV IO. Leave schema and other SQL paths untouched.
  const { stmt } = JSON.parse(opts.body)
  const count = stmt.startsWith('SELECT COUNT(*) AS count, group_concat(id)')
  if (!count && !stmt.startsWith('SELECT b.id, b.content, b.hpath')) return result
  const payload = await result.clone().json()
  if (!Array.isArray(payload.data) || payload.code !== 0) return result
  if (count) {
    const ids = (payload.data[0].ids ?? '').split(',').filter(id => id && !unindexed.has(id))
    payload.data[0].ids = ids.join(',') || null
    payload.data[0].count = ids.length
  } else payload.data = payload.data.filter(row => !unindexed.has(row.id))
  return Response.json(payload)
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
    unindexed.clear()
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
async function dashboardLayout(config) {
  const { trees, tasks, calculation, edges } = config
  const order = [trees, tasks, calculation, edges].map(ref => ref.blockID)
  const children = await request('block/getChildBlocks', { id: config.docID })
  assert.deepEqual(children.filter(block => order.includes(block.id)).map(block => block.id), order)
  return children
}

async function checkSourcePresentation(previous, upgraded, beforeAV, customKey) {
  for (const role of ['trees', 'tasks', 'edges']) assert.deepEqual(previous[role], upgraded[role])
  const current = await readDatabase(upgraded.tasks)
  const { editorID, done } = upgraded.sourcePresentation
  assert.equal(done, true)
  assert.equal(upgraded.presentationRevision, 1)
  const oldViews = current.views.filter(view => view.id !== editorID)
  assert.deepEqual(current.keyValues, beforeAV.keyValues, 'legacy and authored columns, IDs and cell values must be unchanged')
  assert.deepEqual(oldViews, beforeAV.views, 'including width customizations and user-created views')
  const editor = current.views.find(view => view.id === editorID)
  assert.ok(editor?.table)
  const checked = new Map(editor.table.columns.map(col => [col.id, !!col.hidden]))
  const { tasks, taskFields: keys } = upgraded
  for (const frozen of [tasks.effective, tasks.document, keys.execution, keys.board, keys.urgency, keys.blockers, keys.composite]) {
    assert.equal(checked.get(frozen), true, 'only the new editing view hides the frozen column')
  }
  for (const authoritative of [tasks.status, tasks.explicit, keys.importance, keys.scheduled, keys.due, keys.duration, customKey]) {
    assert.equal(checked.get(authoritative), false, 'the new view must keep authority and user fields visible')
  }
  const attrs = await request('attr/getBlockAttrs', { id: tasks.blockID })
  assert.equal(attrs['custom-sy-av-view'], editorID, 'safe editor initially selected')
  await dashboardLayout(upgraded)
}

const realTime = Date.now
const now = realTime()
const hour = 3600000
const node = (docId, title) => ({ docId, title, x: 0, y: 0 })
const treeID = '20261210000000-abcdefg'
let a, b, c, notebook, dashboard, schema, customKey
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
const readSchema = async (id = dashboard) => JSON.parse((await request('attr/getBlockAttrs', { id }))['custom-tasktree-databases'])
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
  const ref = schema.tasks
  const av = await readDatabase(ref)
  customKey = next.nodeID()
  // A same-label but different-ID user column must not be treated as legacy.
  const customLabel = av.keyValues.find(field => field.key.id === schema.taskFields.blockers).key.name
  await request('av/addAttributeViewKey', {
    ...ref, keyID: customKey, keyName: customLabel, keyType: 'text',
    keyIcon: '', previousKeyID: av.keyValues.at(-1).key.id,
  })
  const item = [...rows(await readDatabase(ref)).values()].find(row => row.cells.get(ref.document)?.text?.content === b)
  const customView = next.nodeID()
  await next.transaction([
    { action: 'addAttrViewView', ...ref, id: customView, name: '用户另建的视图', layout: 'table' },
    { action: 'setAttrViewColsWidth', ...ref, viewID: customView, data: { [customKey]: '305px' } },
    { action: 'setAttrViewViewName', ...ref, id: schema.defaultViews.board.id, data: '用户修改过的执行看板' },
    next.updateCell(ref, item, customKey, next.textCell('用户自定义值')),
  ])
  const fixture = await readDatabase(ref)
  assert.equal(fixture.views.find(view => view.id === customView)?.table?.columns.find(col => col.id === customKey)?.width, '305px')
  assert.equal(rows(fixture).get(item.id)?.cells.get(customKey)?.text?.content, '用户自定义值')
})
await cp(data('pc'), data('backup'), { recursive: true })
await cp(data('pc'), data('prior-v3'), { recursive: true })
await kernel('empty', async () => {
  assert.deepEqual((await request('notebook/lsNotebooks', {})).notebooks, [])
  // A new/unsynced client is indistinguishable from an empty installation.
  await assert.rejects(avWorkspace(plugin).load(), /未找到 TaskTree|显式升级/)
  assert.deepEqual(await snapshot('empty'), {}, 'startup must not create authoritative AVs')
  const first = avWorkspace(plugin)
  assert.deepEqual((await first.load(true)).trees, [])
  const clean = await readSchema(first.dashboardID())
  assert.equal(clean.nativeStorage, 3)
  assert.equal(clean.sourceProfile, 'clean')
  assert.equal(clean.presentationRevision, 1)
  assert.equal(clean.tasks.effective, undefined)
  assert.equal(clean.defaultViews, undefined)
  assert.equal(clean.sourcePresentation, undefined)
  assert.deepEqual(Object.keys(clean.taskFields).sort(), ['composite', 'due', 'duration', 'importance', 'scheduled'])
  const master = await readDatabase(clean.tasks)
  assert.equal(master.views.length, 1, 'fresh authority has only one editing view')
  assert.deepEqual(master.views[0].table.columns.filter(column => !column.hidden).slice(0, 3).map(column => column.id),
    [next.primary(master).key.id, clean.tasks.status, clean.tasks.explicit], 'source status and membership are visible first')
  assert.equal(master.keyValues.length, 9, 'primary key, status, explicit membership, durable ID and five manual/reserved fields')
  for (const name of ['所属任务树', '全局可执行性（TaskTree）', '执行状态（TaskTree）', '阻塞原因（TaskTree）', '紧迫性（TaskTree）']) {
    assert.ok(!master.keyValues.some(field => field.key.name === name), 'fresh authority should omit ' + name)
  }
  for (const id of [clean.calculation.fields.effective, clean.calculation.fields.execution, clean.calculation.fields.blockers,
    clean.calculation.fields.urgency, clean.calculation.fields.board]) {
    assert.ok((await readDatabase(clean.calculation)).keyValues.some(field => field.key.id === id))
  }
  await dashboardLayout(clean)
  const installed = await snapshot('empty')
  await first.load(true)
  assert.deepEqual(await snapshot('empty'), installed, 'repeated fresh maintenance must be idle')
  await assertStable('empty')
  console.log('Explicit fresh V3 initialization; subsequent passive startup byte- and mtime-stable')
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
  const prior = schema
  const oldSource = await readDatabase(schema.tasks)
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
  await checkSourcePresentation(prior, schema, oldSource, customKey)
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
  // This is a second kernel opening copied native files, not an OSS client.
  const phoneSchema = await readSchema()
  assert.deepEqual(phoneSchema, schema, 'copied dashboard has identical native schema, revision and field/AV identities')
  await dashboardLayout(phoneSchema)
  const editorID = phoneSchema.sourcePresentation.editorID
  const phoneEditor = (await readDatabase(phoneSchema.tasks)).views.find(view => view.id === editorID)
  assert.equal(phoneEditor?.table?.columns.find(col => col.id === phoneSchema.tasks.effective)?.hidden, true)
  assert.equal((await request('attr/getBlockAttrs', { id: phoneSchema.tasks.blockID }))['custom-sy-av-view'], editorID)
  console.log('Independent kernel opens simulated phone copy with same layout, revision, and editor selection')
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


await kernel('pc', async () => {
  const store = avWorkspace(plugin)
  const workspace = await store.load()
  const independentDoc = await create('Independent task')
  const replacement = await create('Replacement A')
  const fallback = await create('Replacement without bound predecessor')
  const otherTree = next.nodeID()
  workspace.trees.push({ id: otherTree, name: 'Independent tree',
    nodes: [node(independentDoc, 'Independent task')], edges: [] })
  await store.sync(workspace, await indexed([a, b, c, independentDoc, replacement, fallback]), true)

  const oldEdge = await verifyIdentity(a, b, '硬依赖')
  const readTasks = async () => rows(await readDatabase(schema.tasks))
  const readEdges = async () => rows(await readDatabase(schema.edges))
  const boundRow = async id => [...(await readTasks()).values()].find(row => row.cells.get(schema.tasks.document)?.text?.content === id)
  const sourceRow = await boundRow(a)
  assert.ok(sourceRow, 'P1 fixture requires the original task binding')
  await store.setAttribute(a, 'importance', '高')
  const original = (await readTasks()).get(sourceRow.id)
  const before = await snapshot('pc')
  unindexed.add(a)
  const model = next.createWorkspace(store)
  try {
    await model.refresh()
    assert.equal(model.state.ready, true, model.state.error)
    assert.deepEqual(sources(await snapshot('pc')), sources(before), 'passive startup changed authority')
    const unchanged = await verifyIdentity(a, b, '硬依赖')
    assert.deepEqual(unchanged, oldEdge, 'index delay must not rewrite durable identity')
    const sourceContents = async ref => {
      const db = JSON.parse(await readFile(join(data('pc'), avPath(ref)), 'utf8'))
      // SiYuan 3.9.0's refreshRelatedSrcAvsInBlock may regenerate a
      // related view's grouping cache after an explicit tree-title edit.
      // Compare every other byte-value, including source rows and view settings.
      for (const view of db.views ?? []) delete view.groupCreated
      return db
    }
    const filesBeforeRename = new Map(await Promise.all([schema.tasks, schema.edges].map(async ref =>
      [ref.avID, await sourceContents(ref)])))
    sentOperations = []
    await model.editTree(otherTree, tree => { tree.name = 'Renamed independent tree' })
    const sourceOps = sentOperations.filter(op => op.avID !== schema.calculation.avID)
    sentOperations = undefined
    assert.deepEqual(sourceOps.map(op => [op.action, op.avID, op.rowID]),
      [['updateAttrViewCell', schema.trees.avID, otherTree]], 'rename issued broad authoritative operations')
    await model.refresh()
    assert.equal(model.state.workspace.trees.find(tree => tree.id === otherTree)?.name, 'Renamed independent tree')
    const afterUnrelated = await snapshot('pc')
    for (const ref of [schema.tasks, schema.edges]) {
      assert.deepEqual(await sourceContents(ref), filesBeforeRename.get(ref.avID),
        'unrelated rename changed substance of another AV')
    }
    await assert.rejects(model.changeStatus(treeID, b, 'doing'), /硬依赖|文档|阻塞/)
    await assert.rejects(model.addDocument(treeID, b, undefined, a))
    assert.deepEqual(sources(await snapshot('pc')), sources(afterUnrelated), 'rejected operation mutated authority')

    await model.changeStatus(otherTree, independentDoc, 'doing')
    await model.refresh()
    assert.equal(model.state.documents[independentDoc]?.status, 'doing')
    assert.deepEqual(await verifyIdentity(a, b, '硬依赖'), oldEdge, 'unrelated status edit rewrote an anomalous edge')
    await model.addDocument(treeID, replacement, undefined, a)
    const updated = await verifyIdentity(replacement, b, '硬依赖')
    assert.equal(updated.id, oldEdge.id, 'repair recreated the dependency instead of updating its identity')
    assert.deepEqual((await readEdges()).get(updated.id), updated)
    assert.deepEqual((await readTasks()).get(sourceRow.id)?.cells.get(schema.taskFields.importance),
      original.cells.get(schema.taskFields.importance), 'repair destroyed original authored attributes')
    unindexed.clear()
    await model.refresh()
    assert.ok((await indexed([a])).has(a), 'repair deleted original note')
    assert.ok((await calculated()).has(replacement))
    console.log('P1: hidden index entry, unrelated edit, blocked hard dependency, valid in-place repair')
    console.log('P1 passive phase authority hashes', sources(before))

    // Recreate the original sync symptom without deleting a note: the native
    // task row and display relation are missing, but the durable edge remains.
    const replacementRow = await boundRow(replacement)
    assert.ok(replacementRow)
    await next.transaction([
      next.updateCell(schema.edges, updated, schema.edges.source, next.relationCell([])),
      next.removeRows(schema.tasks, [replacementRow.id]),
    ])
    assert.equal(await boundRow(replacement), undefined)
    const missingBinding = await snapshot('pc')
    unindexed.add(replacement)
    await model.refresh()
    assert.deepEqual(sources(await snapshot('pc')), sources(missingBinding), 'passive refresh recreated a lost binding')
    await assert.rejects(model.changeStatus(treeID, b, 'done'), /硬依赖|文档|阻塞/)
    await model.addDocument(treeID, fallback, undefined, replacement)
    assert.equal((await verifyIdentity(fallback, b, '硬依赖')).id, oldEdge.id)
    assert.equal(await boundRow(replacement), undefined, 'repair resurrected old binding')
    unindexed.clear()
    await model.refresh()
    assert.ok((await indexed([replacement])).has(replacement), 'repair deleted original note')
    assert.ok((await calculated()).has(fallback))
    console.log('P1: durable-only dependency repair, no automatic binding creation or original note deletion')
    // A native source relation pointing at the calculation AV must stop
    // even a calc-only transaction: SiYuan can update dependent views.
    const reverseKey = next.nodeID()
    const sourceRef = schema.tasks
    await request('av/addAttributeViewKey', {
      avID: sourceRef.avID, keyID: reverseKey, keyName: 'Synthetic reverse link',
      keyType: 'relation', keyIcon: '', previousKeyID: next.primary(await readDatabase(sourceRef)).key.id,
    })
    await next.transaction([{ action: 'updateAttrViewColRelation', ...sourceRef, keyID: reverseKey,
      id: schema.calculation.avID, isTwoWay: false, format: 'Synthetic reverse link', backRelationKeyID: next.nodeID() }])
    assert.equal((await readDatabase(sourceRef)).keyValues.find(f => f.key.id === reverseKey)?.key.relation?.avID,
      schema.calculation.avID)
    const unsafeProjection = await snapshot('pc')
    Date.now = () => realTime() + 2 * hour
    transactions = 0
    await model.refresh()
    assert.match(store.calculationWarning(), /权威库不可关联任务计算库/)
    assert.equal(transactions, 0, 'unsafe projection issued a transaction')
    assert.deepEqual(await snapshot('pc'), unsafeProjection)
    console.log('Reverse source-to-calculation relation prevented all automatic writes')
  } finally {
    Date.now = realTime
    sentOperations = undefined
    model.dispose()
  }
})

await kernel('prior-v3', async () => {
  await indexed([dashboard, b, c])
  const legacyStore = priorV3.avWorkspace(plugin)
  await legacyStore.load(true)
  // Start with the prior V3 calculation projection populated. The candidate
  // is still allowed to refresh derived rows; that is not structure migration.
  await refresh(legacyStore)
  const prior = await readSchema()
  assert.equal(prior.nativeStorage, 3)
  assert.equal(prior.presentationRevision, undefined)
  const previous = await snapshot('prior-v3')
  const beforeAV = await readDatabase(prior.tasks)
  const original = await readDatabase(prior.calculation)
  const store = avWorkspace(plugin)
  await refresh(store)
  const beforeStructure = files => Object.fromEntries(Object.entries(files).filter(([path]) => path !== avPath(prior.calculation)))
  assert.deepEqual(beforeStructure(await snapshot('prior-v3')), beforeStructure(previous), 'ordinary refresh cannot start presentation maintenance')
  let interrupted = false
  inject = (url, opts) => {
    if (url === '/api/transactions' && JSON.parse(opts.body).transactions.some(tc =>
      tc.doOperations.some(op => op.action === 'move' && op.id === prior.calculation.blockID))) {
      interrupted = true
      throw Error('interrupted presentation')
    }
  }
  await assert.rejects(store.load(true), /interrupted presentation/)
  inject = undefined
  assert.equal(interrupted, true)
  const partial = await readSchema()
  const passiveStart = await snapshot('prior-v3')
  await refresh(avWorkspace(plugin))
  assert.deepEqual(beforeStructure(await snapshot('prior-v3')), beforeStructure(passiveStart), 'ordinary refresh cannot resume presentation')
  await store.load(true)
  const after = await readSchema()
  if (partial.sourcePresentation) assert.equal(after.sourcePresentation.editorID, partial.sourcePresentation.editorID)
  assert.deepEqual(after.calculation, prior.calculation)
  assert.deepEqual((await readDatabase(after.calculation)).views, original.views, 'forced maintenance retained prior calculation views')
  await checkSourcePresentation(prior, after, beforeAV, customKey)
  const maintained = await snapshot('prior-v3')
  await store.load(true)
  assert.deepEqual(await snapshot('prior-v3'), maintained, 'completed presentation maintenance has no repeated writes')
  await assertStable('prior-v3')
  console.log('Already-initialized prior V3: interrupted layout, explicit retry, source/view/custom data preserved, stable passive and explicit maintenance')
})
