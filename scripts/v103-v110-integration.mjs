import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, symlink, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
if (process.env.TASKTREE_NATIVE_TEST !== '1' || !process.env.TASKTREE_TEST_ORIGIN) throw Error('Requires TASKTREE_NATIVE_TEST=1 and TASKTREE_TEST_ORIGIN for a fresh disposable instance')
const target = new URL(process.env.TASKTREE_TEST_ORIGIN)
if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)) throw Error('Only a local disposable instance is supported')
const repo = process.cwd(), root = await mkdtemp(join(tmpdir(), 'tasktree-native-test-')), legacy = join(root, 'old')
await mkdir(legacy)
const previousVersion = process.env.TASKTREE_TEST_PREVIOUS_VERSION ?? '1.0.3'
assert.ok(['1.0.2', '1.0.3'].includes(previousVersion))
const revision = previousVersion === '1.0.2' ? 'v1.0.2' : 'bba203d3eec254b56339ddc4a87e7704737d4724'
const archive = execFileSync('git', ['archive', revision], { cwd: repo, maxBuffer: 30 * 1024 * 1024 })
execFileSync('tar', ['-x', '-C', legacy], { input: archive })
await symlink(resolve(repo, 'node_modules'), join(legacy, 'node_modules'))
for(const [name,dir] of [['old',legacy],['new',repo]]) await build({stdin:{contents:"export {avWorkspace} from './src/av-workspace.ts'; export {readTreeDocuments} from './src/siyuan.ts'; export {rows,updateCell,relationCell} from './src/av.ts';",resolveDir:dir},outfile:join(root, `${name}.mjs`),bundle:true,platform:'node',format:'esm',logLevel:'silent'})
const old=await import(pathToFileURL(join(root, 'old.mjs')).href), next=await import(pathToFileURL(join(root, 'new.mjs')).href)
const fetch0=globalThis.fetch;globalThis.fetch=(url,opts)=>fetch0(new URL(url,target.origin),opts)
async function api(path,data={}){for(let i=0;i<60;i++){const result=await (await fetch('/api/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})).json();if(result.code===0)return result.data;if(result.data?.reason!=='indexUnavailable')throw Error(path+': '+JSON.stringify(result));await new Promise(r=>setTimeout(r,200))}throw Error('index unavailable')}
assert.equal((await api('notebook/lsNotebooks')).notebooks.length, 0, 'requires a fresh instance without notebooks')
assert.equal((await api('file/readDir',{path:'/data/storage/petal/siyuan-tasktree'}).catch(()=>[]))?.length ?? 0, 0, 'requires empty TaskTree storage')
const ws=old.avWorkspace('siyuan-tasktree'); ws.requestInitialization?.(); const initial=await ws.load();assert.equal(initial.trees.length,0)
const notebook=(await api('notebook/createNotebook',{name:'test'})).notebook.id
const doc=await api('filetree/createDocWithMd',{notebook,path:'/task',markdown:'test'})
const kept=await api('filetree/createDocWithMd',{notebook,path:'/keep',markdown:'keep'})
const removed=await api('filetree/createDocWithMd',{notebook,path:'/removed',markdown:'removed'})
let docs;for(let i=0;i<40;i++){docs=await old.readTreeDocuments([doc,kept,removed]);if(docs.size===3)break;await new Promise(r=>setTimeout(r,200))}
assert.equal(docs.size,3);initial.trees.push({id:'20261209000000-abcdefg',name:'Test',nodes:[{docId:doc,title:'task',x:1,y:2},{docId:kept,title:'keep',x:3,y:4},{docId:removed,title:'removed',x:5,y:6}],edges:[{source:doc,target:kept,kind:'soft'}]});await ws.sync(initial,docs,true)
initial.trees.push({id:'20261209000001-abcdefg',name:'Second tree',nodes:[{docId:doc,title:'task',x:0,y:0}],edges:[]});await ws.sync(initial,docs,true)
await ws.setStatus(doc, 'done')
const oldSchema=JSON.parse((await api('attr/getBlockAttrs',{id:ws.dashboardID()}))['custom-tasktree-databases'])
const oldEdges=(await api('av/getAttributeView',{id:oldSchema.edges.avID,blockID:oldSchema.edges.blockID})).av
const originalView=oldEdges.views.find(view=>view.table), originalColumn=originalView.table.columns[0].id
await api('transactions',{app:'test',session:'test',reqId:Date.now(),transactions:[{doOperations:[{action:'setAttrViewColsWidth',...oldSchema.edges,viewID:originalView.id,data:{[originalColumn]:'333px'}}]}]})
const configuredView=(await api('av/getAttributeView',{id:oldSchema.edges.avID,blockID:oldSchema.edges.blockID})).av.views.find(view=>view.id===originalView.id)
let entries=await api('file/readDir',{path:'/data/storage/petal/siyuan-tasktree'}).catch(()=>[]);if (previousVersion === '1.0.3') assert.equal(entries?.length??0,0)
const newer=next.avWorkspace('siyuan-tasktree')
let loaded=await newer.load(true);assert.equal(loaded.trees[0].nodes[0].docId,doc)
const schemaAfterUpgrade=JSON.parse((await api('attr/getBlockAttrs',{id:newer.dashboardID()}))['custom-tasktree-databases'])
assert.equal(oldSchema.nativeStorage, previousVersion === '1.0.3' ? 2 : undefined, 'use the selected released storage format')
assert.equal(schemaAfterUpgrade.nativeStorage, 3, 'converge to the V3 native storage marker')
assert.ok(schemaAfterUpgrade.edgeDocuments?.source && schemaAfterUpgrade.edgeDocuments?.target)
assert.ok(schemaAfterUpgrade.taskFields?.importance && schemaAfterUpgrade.taskFields?.scheduled && schemaAfterUpgrade.taskFields?.board)
const taskDB=(await api('av/getAttributeView',{id:schemaAfterUpgrade.calculation.avID,blockID:schemaAfterUpgrade.calculation.blockID})).av
for(const key of ['board','list','calendar']) assert.ok(taskDB.views.some(view=>view.id===schemaAfterUpgrade.calculation.views?.[key]?.id),'expected native view '+key)
const migratedEdges=(await api('av/getAttributeView',{id:schemaAfterUpgrade.edges.avID,blockID:schemaAfterUpgrade.edges.blockID})).av
for(const id of Object.values(schemaAfterUpgrade.edgeDocuments)) assert.equal(migratedEdges.keyValues.filter(field=>field.key.id===id).length,1,'partial migration must not duplicate fields')
const migratedView=migratedEdges.views.find(view=>view.id===originalView.id)
assert.equal(migratedView.table.columns.find(column=>column.id===originalColumn).width,configuredView.table.columns.find(column=>column.id===originalColumn).width,'existing view column width must survive field migration')
assert.ok(loaded.trees[0].edges.some(edge=>edge.source===doc && edge.target===kept && edge.kind==='soft'))
await newer.sync(loaded,docs,false);assert.equal(docs.get(doc).status,'done')
await newer.setAttribute(kept,'importance','高')
loaded=await newer.load();docs=await next.readTreeDocuments([doc,kept,removed]);await newer.sync(loaded,docs,false)
assert.equal(docs.get(kept).attributes.importance,'高','native task attributes should survive upgrade and reload')
if (process.env.TASKTREE_TEST_NATIVE_ARCHIVE === '1') {
  await newer.setStatus(kept, 'done')
  await newer.setStatus(kept, 'archived')
  const native = (await api('av/getAttributeView',{id:schemaAfterUpgrade.tasks.avID,blockID:schemaAfterUpgrade.tasks.blockID})).av
  const statusKey = native.keyValues.find(field=>field.key.id===schemaAfterUpgrade.tasks.status).key
  assert.ok(statusKey.options.some(option=>option.name==='已归档'),'native cell creates the new status option without removing existing options')
  for (const name of ['待办','进行中','已完成']) assert.ok(statusKey.options.some(option=>option.name===name))
  loaded = await newer.load()
  docs = await next.readTreeDocuments([doc,kept,removed]);await newer.sync(loaded,docs,false)
  assert.equal(docs.get(kept).status,'archived','archived is read back from the native task status')
  await newer.setStatus(kept, 'done')
  console.log('PASS native archived status on preexisting status field')
}

const liveFetch=globalThis.fetch;let dangerousWrites=0
globalThis.fetch=(url,opts)=>{
  if (String(url).includes('/api/av/getAttributeView')) return Promise.resolve(new Response(JSON.stringify({code:-1,msg:'simulated unavailable'}),{headers:{'Content-Type':'application/json'}}))
  if (/\/api\/(transactions|file\/putFile|attr\/setBlockAttrs)/.test(String(url))) dangerousWrites++
  return liveFetch(url,opts)
}
try { await assert.rejects(next.avWorkspace('siyuan-tasktree').load(), /simulated unavailable/); assert.equal(dangerousWrites,0) }
finally { globalThis.fetch=liveFetch }
loaded.trees[0].nodes=loaded.trees[0].nodes.filter(node=>node.docId!==doc && node.docId!==removed);loaded.trees[0].edges=[];await newer.sync(loaded,docs,true);loaded=await newer.load();assert.deepEqual(loaded.trees[0].nodes.map(node=>node.docId),[kept],'old recovery must not restore a removed task')
assert.equal(loaded.trees.find(tree=>tree.id==='20261209000001-abcdefg')?.nodes[0]?.docId,doc,'removing a member from one tree must preserve its other membership')
entries=await api('file/readDir',{path:'/data/storage/petal/siyuan-tasktree'}).catch(()=>[]);assert.equal(entries?.length??0,0)
const restarted=next.avWorkspace('siyuan-tasktree');loaded=await restarted.load();assert.equal(loaded.trees.length,2);assert.deepEqual(loaded.trees[0].nodes.map(node=>node.docId),[kept]);assert.equal(loaded.trees[1].nodes[0].docId,doc)
entries=await api('file/readDir',{path:'/data/storage/petal/siyuan-tasktree'}).catch(()=>[]);assert.equal(entries?.length??0,0)
const restartAttrs=await api('attr/getBlockAttrs',{id:restarted.dashboardID()})
assert.equal(JSON.parse(restartAttrs['custom-tasktree-databases']).nativeStorage,3)
assert.deepEqual(JSON.parse(restartAttrs['custom-tasktree-databases']).edgeDocuments,schemaAfterUpgrade.edgeDocuments,'retries must reuse native field IDs')
let legacyReads=0;const checkedFetch=globalThis.fetch
globalThis.fetch=(url,opts)=>{if(String(opts?.body).includes('/data/storage/petal/siyuan-tasktree')) legacyReads++;return checkedFetch(url,opts)}
try { await next.avWorkspace('siyuan-tasktree').load(); assert.equal(legacyReads,0,'completed migration must not read plugin storage') }
finally { globalThis.fetch=checkedFetch }
const originalDashboard=restarted.dashboardID()
const [dashboardRow]=await api('query/sql',{stmt:`SELECT box,path FROM blocks WHERE id='${originalDashboard}'`})
await api('filetree/renameDoc',{notebook:dashboardRow.box,path:dashboardRow.path,title:'Renamed test dashboard'})
const destination=(await api('notebook/createNotebook',{name:'Moved test dashboard'})).notebook.id
await api('filetree/moveDocsByID',{fromIDs:[originalDashboard],toID:destination})
await api('sqlite/flushTransaction')
const moved=next.avWorkspace('siyuan-tasktree');const movedData=await moved.load()
assert.equal(moved.dashboardID(),originalDashboard,'moving or renaming must not create a new workspace')
assert.equal(movedData.trees.length,2)
const duplicate=await api('filetree/createDocWithMd',{notebook:destination,path:'/duplicate',markdown:'duplicate'})
const dashboardAttrs=await api('attr/getBlockAttrs',{id:originalDashboard})
await api('attr/setBlockAttrs',{id:duplicate,attrs:{'custom-tasktree-databases':dashboardAttrs['custom-tasktree-databases']}})
await api('sqlite/flushTransaction')
await assert.rejects(next.avWorkspace('siyuan-tasktree').load(), /多个 TaskTree/)
const [duplicateRow]=await api('query/sql',{stmt:`SELECT box,path FROM blocks WHERE id='${duplicate}'`})
await api('filetree/removeDoc',{notebook:duplicateRow.box,path:duplicateRow.path})
await api('sqlite/flushTransaction')
const secondTree=movedData.trees.find(tree=>tree.id==='20261209000001-abcdefg')
secondTree.nodes.push({docId:kept,title:'keep',x:0,y:0});secondTree.edges.push({source:doc,target:kept,kind:'soft'})
if(process.env.TASKTREE_TEST_REBIND==='1') secondTree.nodes.push({docId:removed,title:'removed',x:0,y:0})
const liveDocs=await next.readTreeDocuments([doc,kept,removed]);await moved.sync(movedData,liveDocs,true)
if(process.env.TASKTREE_TEST_REBIND==='1') {
 const attrs=await api('attr/getBlockAttrs',{id:originalDashboard}),schema=JSON.parse(attrs['custom-tasktree-databases'])
 const {av:tasks}=await api('av/getAttributeView',{id:schema.tasks.avID,blockID:schema.tasks.blockID})
 const primary=tasks.keyValues.find(field=>field.key.type==='block').key.id
 const target=[...next.rows(tasks).values()].find(row=>row.cells.get(primary)?.block?.id===removed)
 const {av:edges}=await api('av/getAttributeView',{id:schema.edges.avID,blockID:schema.edges.blockID})
 const edge=[...next.rows(edges).values()][0];assert.ok(target && edge)
 await api('transactions',{app:'test',session:'test',reqId:Date.now(),transactions:[{doOperations:[next.updateCell(schema.edges,edge,schema.edges.target,next.relationCell([target.id]))]}]})
}
const observer=process.env.TASKTREE_TEST_DELETE_OFFLINE==='1' ? next.avWorkspace('siyuan-tasktree') : moved
const [deletedRow]=await api('query/sql',{stmt:`SELECT box,path FROM blocks WHERE id='${doc}'`})
await api('filetree/removeDoc',{notebook:deletedRow.box,path:deletedRow.path});await api('sqlite/flushTransaction')
const readOnly = await observer.load()
assert.match(readOnly.readOnlyReason, /暂时无法确认/)
assert.ok(readOnly.trees.find(tree=>tree.id==='20261209000001-abcdefg').nodes.some(node=>node.docId===kept),
  'an unavailable document must not hide an unrelated available task')
const movedAttrs=await api('attr/getBlockAttrs',{id:originalDashboard}),movedSchema=JSON.parse(movedAttrs['custom-tasktree-databases'])
const readEdges=()=>api('av/getAttributeView',{id:movedSchema.edges.avID,blockID:movedSchema.edges.blockID}).then(({av})=>[...next.rows(av).values()].map(row=>row.id))
const preserved=await readEdges()
assert.equal(preserved.length,1,'an ambiguous dependency must not be removed')
const visible=await next.readTreeDocuments([kept])
await observer.sync(readOnly, visible, false)
assert.ok(visible.get(kept)?.attributes,'available tasks retain native attributes in read-only preview')
await assert.rejects(observer.sync(readOnly, visible, true), /暂时无法确认/)
await assert.rejects(observer.setStatus(kept, 'doing'), /暂时无法确认/)
await assert.rejects(observer.setAttribute(kept, 'importance', '低'), /暂时无法确认/)
assert.deepEqual(await readEdges(),preserved,'read-only refresh must not write back or delete the edge')
// Destructive checks below run only after the disposable-workspace guard above.
const dashboard=restarted.dashboardID()
const attrs=await api('attr/getBlockAttrs',{id:dashboard})
const schema=JSON.parse(attrs['custom-tasktree-databases'])
schema.ready=false
await api('attr/setBlockAttrs',{id:dashboard,attrs:{'custom-tasktree-databases':JSON.stringify(schema)}})
const missingPath=`/data/storage/av/${schema.tasks.avID}.json`
await api('file/removeFile',{path:missingPath})
await assert.rejects(next.avWorkspace('siyuan-tasktree').load(), /V3 配置不完整/)
const missingResponse=await fetch('/api/file/getFile',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({path:missingPath})})
assert.notEqual(missingResponse.status,200,'a missing AV must not be recreated')
if (process.env.TASKTREE_TEST_KERNEL_LOG) {
  const log = await readFile(process.env.TASKTREE_TEST_KERNEL_LOG, 'utf8')
  assert.doesNotMatch(log, /commit tx failed|restore transaction sources .* failed/, 'kernel must not report failed transactions')
}
await rm(root, { recursive: true, force: true })
console.log(`PASS: real kernel v${previousVersion} → native V3 upgrade, endpoints, views and read-only preservation after ambiguous deletion`)
