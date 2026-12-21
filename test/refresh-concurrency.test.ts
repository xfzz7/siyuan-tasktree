import { test, after } from 'node:test'
import { deepStrictEqual, strictEqual } from 'node:assert'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = await mkdtemp(join(tmpdir(), 'tasktree-refresh-'))
after(() => rm(dir, { recursive: true, force: true }))
await build({ entryPoints: ['src/workspace.ts'], outfile: join(dir, 'workspace.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' })
const { createWorkspace } = await import(pathToFileURL(join(dir, 'workspace.mjs')).href)

test('a deletion event arriving during refresh schedules another serialized load', async () => {
  let release!: () => void
  let entered!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const started = new Promise<void>(resolve => { entered = resolve })
  let loads = 0, syncs = 0
  const storage = {
    async load() { loads++; if (loads === 1) { entered(); await gate } return { version: 1, trees: [] } },
    async sync() { syncs++ }, async setStatus() {}, dashboardID() { return '' },
  }
  const workspace = createWorkspace(storage)
  const first = workspace.refresh()
  await started
  const second = workspace.refresh()
  release()
  await Promise.all([first, second])
  strictEqual(loads, 2)
  strictEqual(syncs, 2)
})

test('two workspace instances serialize their refreshes through the shared lock', async () => {
  const prior = Object.getOwnPropertyDescriptor(navigator, 'locks')
  let queue = Promise.resolve(), active = 0, maximum = 0
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request(_name: string, operation: () => Promise<void>) {
      const result = queue.then(operation)
      queue = result.catch(() => undefined)
      return result
    },
  } })
  const storage = {
    async load() { active++; maximum = Math.max(maximum, active); await new Promise(resolve => setTimeout(resolve, 10)); return { version: 1, trees: [] } },
    async sync() { active-- }, async setStatus() {}, dashboardID() { return '' },
  }
  try {
    await Promise.all([createWorkspace(storage).refresh(), createWorkspace(storage).refresh()])
    strictEqual(maximum, 1)
  } finally {
    if (prior) Object.defineProperty(navigator, 'locks', prior)
    else delete (navigator as Navigator & { locks?: LockManager }).locks
  }
})

test('canvas actions change only in-memory view state', async () => {
  let writes = 0
  const storage = {
    async load() { throw new Error('view actions must not load the database') },
    async sync() { writes++ }, async setStatus() { writes++ }, dashboardID() { return '' },
  }
  const workspace = createWorkspace(storage)
  workspace.state.workspace.trees.push({ id: 'tree', name: 'Tree', nodes: [
    { docId: 'root', title: 'Root', x: 0, y: 0 }, { docId: 'child', title: 'Child', x: 1, y: 1 },
  ], edges: [], composition: [{ source: 'child', target: 'root' }] })
  await workspace.moveNode('tree', 'child', { x: 20, y: 30 })
  await workspace.setAllCollapsed('tree', true)
  workspace.setViewport('tree', { x: 5, y: 6, zoom: 1 })
  const tree = workspace.state.workspace.trees[0]
  deepStrictEqual(tree.collapsed, ['root'])
  deepStrictEqual(tree.nodes[1], { docId: 'child', title: 'Child', x: 20, y: 30 })
  deepStrictEqual(tree.viewport, { x: 5, y: 6, zoom: 1 })
  await workspace.setAllCollapsed('tree', false)
  deepStrictEqual(tree.collapsed, [])
  strictEqual(writes, 0)
})

test('default collapse follows composition and opens the root and first level', async () => {
  const storage = {
    async load() { throw new Error('view actions must not load the database') },
    async sync() { throw new Error('view actions must not write') }, async setStatus() {}, dashboardID() { return '' },
  }
  const model = createWorkspace(storage)
  model.state.workspace.trees.push({ id: 'tree', name: 'Tree', nodes: ['root', 'child', 'grandchild'].map(docId => ({ docId, title: docId, x: 0, y: 0 })),
    edges: [], composition: [{ source: 'child', target: 'root' }, { source: 'grandchild', target: 'child' }] })
  strictEqual(await model.initializeView('tree'), true)
  deepStrictEqual(model.state.workspace.trees[0].collapsed, ['child'])
  strictEqual(await model.initializeView('tree'), false)
  await model.setAllCollapsed('tree', true)
  deepStrictEqual(new Set(model.state.workspace.trees[0].collapsed), new Set(['root', 'child']))
})

test('business refresh preserves the current canvas position and viewport', async () => {
  const docId = '20261209000000-abcdefg'
  const storage = {
    async load() { return { version: 1, trees: [{ id: 'tree', name: 'Tree', nodes: [{ docId, title: 'Task', x: 0, y: 0 }], edges: [] }] } },
    async sync() {}, async setStatus() {}, dashboardID() { return '' },
  }
  const fetch0 = globalThis.fetch
  globalThis.fetch = (async (_url: string, options?: RequestInit) => {
    const { stmt } = JSON.parse(String(options?.body)) as { stmt: string }
    const data = stmt.includes('b.id IN') ? [{ id: docId, content: 'Task', hpath: '/Task', box: 'book', path: `/${docId}.sy`, task_status: null }] : []
    return new Response(JSON.stringify({ code: 0, data }), { headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch
  try {
    const model = createWorkspace(storage)
    await model.refresh()
    await model.moveNode('tree', docId, { x: 120, y: 240 })
    await model.setCollapsed('tree', docId, true)
    model.setViewport('tree', { x: 2, y: 3, zoom: 0.8 })
    await model.refresh()
    const tree = model.state.workspace.trees[0]
    strictEqual(tree.nodes[0].x, 120)
    strictEqual(tree.nodes[0].y, 240)
    deepStrictEqual(tree.collapsed, [docId])
    deepStrictEqual(tree.viewport, { x: 2, y: 3, zoom: 0.8 })
  } finally { globalThis.fetch = fetch0 }
})

test('failed refresh does not swallow a newer hint or starve an edit', async () => {
  const order: string[] = []
  const started = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const model = createWorkspace({
    async load() {
      order.push('load')
      if (order.length === 1) {
        started.resolve()
        await gate.promise
        throw Error('unavailable')
      }
      return { version:1, trees:[] }
    },
    async sync(_w: unknown, _d: unknown, edit: boolean) { order.push(edit ? 'edit' : 'refresh') },
    dashboardID() { return '' },
  })
  const first = model.refresh()
  await started.promise
  const edit = model.edit(()=>{})
  const follow = model.refresh()
  gate.resolve()
  await Promise.all([first, edit, follow])
  deepStrictEqual(order, ['load','load','edit','load','refresh'])
  strictEqual(model.state.error,'')
})

test('unloading drops pending refreshes and rejects queued mutations', async () => {
  const started = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  let loads = 0, writes = 0
  const model = createWorkspace({
    async load() { loads++; started.resolve(); await gate.promise; return { version:1, trees:[] } },
    async sync() { writes++ }, dashboardID() { return '' },
  })
  const pending = model.refresh()
  await started.promise
  const mutation = model.edit(()=>{}).then(()=>false,()=>true)
  model.dispose()
  gate.resolve()
  await pending
  await model.refresh()
  strictEqual(await mutation,true)
  strictEqual(loads,1)
  strictEqual(writes,0)
  strictEqual(model.state.ready,false)
})

test('late ELK results never erase a newer manual position', async () => {
  const model = createWorkspace({ dashboardID() { return '' } })
  model.state.workspace.trees.push({ id:'t', name:'t', nodes:['a','b'].map(docId=>({docId,title:docId,x:0,y:0})), edges:[] })
  const layout = model.arrange('t')
  strictEqual(model.isArranging('t'), true)
  await model.moveNode('t','a',{x:345,y:432})
  await layout
  strictEqual(model.isArranging('t'), false)
  const tree = model.state.workspace.trees[0]
  strictEqual(tree.nodes[0].x,345)
  strictEqual(tree.layout,undefined)
})

test('matrix rechecks global blockers at commit time while local actions retain tree scope', async t => {
  const ids = ['a','b']
  const original = globalThis.fetch
  t.after(()=>{ globalThis.fetch = original })
  globalThis.fetch = async (_url, options) => {
    const { stmt } = JSON.parse(String(options?.body))
    return Response.json({ code:0, data:stmt.includes('b.id IN') ? ids.map(id=>({id,box:'book',path:'/'+id+'.sy',content:id})) : [] })
  }
  let blocked = false, status = 'todo', writes = 0
  const nodes = ids.map(docId=>({docId,title:docId,x:0,y:0}))
  const model = createWorkspace({
    async load() { return { version:1, trees:[
      {id:'t', name:'T', nodes, edges:[]},
      {id:'other', name:'Other', nodes, edges:blocked ? [{source:'b',target:'a',kind:'hard'}] : []},
    ] } },
    async sync(_w:unknown, docs: Map<string,{status:string}>) { docs.get('a')!.status=status },
    async setStatus(_id:string,value:string) { writes++; status=value },
    dashboardID() { return '' },
  })
  await model.refresh()
  blocked = true
  const globalAttempt = await model.changeStatus('t','a','doing','global').then(()=>'',(e:Error)=>e.message)
  strictEqual(globalAttempt.includes('所有任务树'),true)
  strictEqual(writes,0)
  await model.changeStatus('t','a','doing')
  strictEqual(writes,1)
  status='archived'
  const staleAttempt = await model.changeStatus('t','a','todo').then(()=>false,()=>true)
  strictEqual(staleAttempt,true)
  strictEqual(writes,1)
})

test('a dialog cannot silently change from detach to final deletion', async t => {
  const original = globalThis.fetch
  t.after(()=>{ globalThis.fetch = original })
  globalThis.fetch = async (_url, options) => Response.json({ code:0,
    data:JSON.parse(String(options?.body)).stmt.includes('b.id IN') ? [{id:'a',box:'book',path:'/a.sy',content:'A'}] : [] })
  const trees = ['one','two'].map(id=>({id, name:id, nodes:[{docId:'a',title:'A',x:0,y:0}],edges:[]}))
  let writes = 0
  const model = createWorkspace({
    async load() { return { version:1, trees:structuredClone(trees) } },
    async sync(_w:unknown, _d:unknown, edit:boolean) { if (edit) writes++ },
    dashboardID() { return '' },
  })
  await model.refresh()
  const pending = model.prepareRemoval('one','a')
  trees.pop()
  await model.refresh()
  strictEqual(await pending().then(()=>false,(e:Error)=>e.message.includes('共享归属')),true)
  strictEqual(writes,0)
  await model.removeNode('one','a')
  strictEqual(writes,1)
})

test('placing a new tree root uses visible boxes, not archived/last rows, and survives native refresh', async () => {
  const ids = ['aaaaaaa', 'bbbbbbb', 'ccccccc', 'ddddddd'].map(s => '20261209000000-' + s)
  const [old, far, archived, fresh] = ids
  const treeData = () => ({ id: 'tree', name: 'Tree', nodes: ids.map((docId,i) =>
    ({ docId, title: docId, x: 0, y: i * 108 })), edges: [{ source: old, target: far, kind: 'soft' }] })
  const model = createWorkspace({ async load() { return { version: 1, trees: [treeData()] } }, async sync() {} })
  const fn = globalThis.fetch
  globalThis.fetch = (async (_url, opts) => {
    const stmt = JSON.parse(String(opts?.body)).stmt
    return Response.json({ code: 0, data: stmt.includes('b.id IN') ? ids.map(id =>
      ({ id, content: id, hpath: '/'+id, box: 'test', path: '/'+id+'.sy' })) : [] })
  }) as typeof fetch
  try {
    await model.refresh()
    await model.moveNode('tree', old, { x: -500, y: -500 })
    await model.moveNode('tree', far, { x: 4800, y: 2000 })
    await model.moveNode('tree', archived, { x: 104, y: 119 })
    model.state.documents[archived].status = 'archived'
    const area = { x: 0, y: 0, width: 400, height: 300 }
    const existing = new Set([old, far, archived])
    deepStrictEqual(model.placeAddedRoot('tree', fresh, existing, area, false),
      { x: 104, y: 119, width: 192, height: 62 })
    strictEqual(model.placeAddedRoot('tree', far, existing, area, false), undefined)
    await model.refresh()
    const tree = model.state.workspace.trees[0]
    deepStrictEqual(tree.nodes.map(n => [n.x,n.y]), [[-500,-500],[4800,2000],[104,119],[104,119]])
    deepStrictEqual(tree.edges, treeData().edges)
  } finally { globalThis.fetch = fn }
})

test('failed maintenance cannot authorize a concurrent or subsequent refresh', async () => {
  const calls: unknown[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const model = createWorkspace({
    async load(mode: unknown) {
      calls.push(mode)
      if (mode) {
        await gate
        throw Error('interrupted')
      }
      return { version: 1, trees: [] }
    },
    async sync(_w:unknown, _d:unknown, write:boolean) { strictEqual(write, false) },
  })
  const pending = model.initializeNewWorkspace().catch((error: Error) => error.message)
  const refresh = model.refresh()
  release()
  strictEqual(await pending, 'interrupted')
  await refresh
  await model.refresh()
  deepStrictEqual(calls, [true, false, false])
})

test('removing an inherited task cannot send a lossy, instance-local exclusion to native storage', async t => {
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  const root = '20261209000000-aaaaaaa', child = '20261209000000-bbbbbbb'
  const notes = [
    { id: root, content: 'Root', box: 'book', path: '/' + root + '.sy' },
    { id: child, content: 'Child', box: 'book', path: '/' + root + '/' + child + '.sy' },
  ]
  globalThis.fetch = async (_url, options) => {
    const { stmt } = JSON.parse(String(options?.body))
    const data = stmt.includes('b.id IN') ? notes.filter(note => stmt.includes("'" + note.id + "'")) :
      stmt.includes("b.id > ''") ? [notes[1]] : []
    return Response.json({ code: 0, data })
  }
  const tree = { id: 'tree', name: 'Tree', nodes: [{ docId: root, title: 'Root', x: 0, y: 0 }],
    edges: [{ source: child, target: root, kind: 'soft' }] }
  const written: unknown[] = []
  const model = createWorkspace({
    async load() { return { version: 1, trees: [structuredClone(tree)] } },
    async sync(workspace: unknown, _index: unknown, write: boolean) { if (write) written.push(workspace) },
    dashboardID() { return '' },
  })
  for (const explicit of [false, true]) {
    if (explicit) tree.nodes.push({ docId: child, title: 'Child', x: 0, y: 0 })
    await model.refresh()
    strictEqual(!!model.state.workspace.trees[0].nodes.find((node: { docId: string }) => node.docId === child)?.automatic, !explicit)
    await model.removeNode('tree', child).then(() => { throw Error('Must refuse an unsafe exclusion') },
      (error: Error) => { strictEqual(error.message.includes('自动纳入'), true) })
    deepStrictEqual(written, [])
    strictEqual(model.state.workspace.trees[0].edges.length, 1)
  }
  await model.removeNode('tree', root)
  strictEqual(written.length, 1)
  deepStrictEqual(written[0], { version: 1, trees: [{ ...tree, nodes: [tree.nodes[1]], edges: [] }] })
})
