import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, symlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
if (process.env.TASKTREE_NATIVE_TEST !== '1' || !process.env.TASKTREE_TEST_ORIGIN) throw Error('Requires TASKTREE_NATIVE_TEST=1 and TASKTREE_TEST_ORIGIN for a fresh disposable instance')
const target = new URL(process.env.TASKTREE_TEST_ORIGIN)
if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)) throw Error('Only a local disposable instance is supported')
const repo = process.cwd(), root = await mkdtemp(join(tmpdir(), 'tasktree-native-test-')), legacy = join(root, 'old')
await mkdir(legacy)
const revision = process.env.TASKTREE_TEST_REVISION ?? 'v1.0.2'
if (!['v1.0.0', 'v1.0.1', 'v1.0.2'].includes(revision)) throw Error('Unsupported published test revision')
const archive = execFileSync('git', ['archive', revision], { cwd: repo, maxBuffer: 30 * 1024 * 1024 })
execFileSync('tar', ['-x', '-C', legacy], { input: archive })
await symlink(resolve(repo, 'node_modules'), join(legacy, 'node_modules'))
for(const [name,dir] of [['old',legacy],['new',repo]]) await build({stdin:{contents:"export {avWorkspace} from './src/av-workspace.ts'; export {readTreeDocuments} from './src/siyuan.ts'; export {rows,updateCell,relationCell} from './src/av.ts';",resolveDir:dir},outfile:join(root, `${name}.mjs`),bundle:true,platform:'node',format:'esm',logLevel:'silent'})
const old=await import(pathToFileURL(join(root, 'old.mjs')).href), next=await import(pathToFileURL(join(root, 'new.mjs')).href)
const fetch0=globalThis.fetch;globalThis.fetch=(url,opts)=>fetch0(new URL(url,target.origin),opts)
async function api(path,data={}){for(let i=0;i<60;i++){const result=await (await fetch('/api/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})).json();if(result.code===0)return result.data;if(result.data?.reason!=='indexUnavailable')throw Error(path+': '+JSON.stringify(result));await new Promise(r=>setTimeout(r,200))}throw Error('index unavailable')}
assert.equal((await api('notebook/lsNotebooks')).notebooks.length, 0, 'requires a fresh instance without notebooks')
assert.equal((await api('file/readDir',{path:'/data/storage/petal/siyuan-tasktree'}).catch(()=>[]))?.length ?? 0, 0, 'requires empty TaskTree storage')
const ws=old.avWorkspace('siyuan-tasktree'); const initial=await ws.load();assert.equal(initial.trees.length,0)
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
const customViewID='20261210000000-abcdefg'
await api('transactions',{app:'test',session:'test',reqId:Date.now(),transactions:[{doOperations:[{action:'addAttrViewView',...oldSchema.edges,id:customViewID,name:'用户视图',layout:'table'},{action:'setAttrViewBlockView',...oldSchema.edges,id:originalView.id}]}]})
const configuredView=(await api('av/getAttributeView',{id:oldSchema.edges.avID,blockID:oldSchema.edges.blockID})).av.views.find(view=>view.id===originalView.id)
let entries=await api('file/readDir',{path:'/data/storage/petal/siyuan-tasktree'});assert.ok(entries.length>0)
const obsolete=['av-location.json','av-backup.json','av-recovery.json','av-before-aggregate.json','av-before-composition.json','aggregate-migration-report.json','layout.json','av-orphaned-20261209000000-abcdefg.json']
async function put(name,contents) { const form=new FormData();form.set('path','/data/storage/petal/siyuan-tasktree/'+name);form.set('isDir','false');form.set('file',new Blob([contents]),name);assert.equal((await (await fetch('/api/file/putFile',{method:'POST',body:form})).json()).code,0) }
for (const name of obsolete) await put(name,name==='av-backup.json' ? '{broken' : JSON.stringify({tasks:[{id:removed}],edges:[{source:doc,target:removed}]}))
await put('user-data.json','keep')
if(process.env.TASKTREE_TEST_OLD_MARKER==='1') {
 const attrs=await api('attr/getBlockAttrs',{id:ws.dashboardID()}), schema=JSON.parse(attrs['custom-tasktree-databases'])
 schema.nativeStorage=1;await api('attr/setBlockAttrs',{id:ws.dashboardID(),attrs:{'custom-tasktree-databases':JSON.stringify(schema)}})
}
const newer=next.avWorkspace('siyuan-tasktree')
if(process.env.TASKTREE_TEST_UNVERIFIED_TREES==='1') {
 await put('trees.json','{unverified')
 await assert.rejects(newer.load(true),/历史文件/)
 const entries=await api('file/readDir',{path:'/data/storage/petal/siyuan-tasktree'})
 assert.ok(obsolete.every(name=>entries.some(file=>file.name===name)),'unverified historical business data must block cleanup')
 const attrs=await api('attr/getBlockAttrs',{id:newer.dashboardID()})
 assert.ok(![2,3].includes(JSON.parse(attrs['custom-tasktree-databases']).nativeStorage))
 await api('file/removeFile',{path:'/data/storage/petal/siyuan-tasktree/trees.json'})
}
if(process.env.TASKTREE_TEST_FAIL_CLEAN==='1') {
 const before=globalThis.fetch;let removedFiles=0,notifications=0
 globalThis.fetch=(url,opts)=>{
  if(String(url).includes('/api/notification/pushMsg')) notifications++
  return String(url).includes('/api/file/removeFile') && ++removedFiles===2
   ? Promise.resolve(new Response(JSON.stringify({code:-1,msg:'simulated cleanup failure'}),{headers:{'Content-Type':'application/json'}})) : before(url,opts)
 }
 try { await assert.rejects(newer.load(true),/历史文件/) } finally { globalThis.fetch=before }
 assert.equal(notifications,0,'retryable cleanup failures should not require user intervention')
 const attrs=await api('attr/getBlockAttrs',{id:newer.dashboardID()}), incomplete=JSON.parse(attrs['custom-tasktree-databases'])
 assert.ok(![2,3].includes(incomplete.nativeStorage),'partial cleanup must not be marked complete')
 const remaining=await api('file/readDir',{path:'/data/storage/petal/siyuan-tasktree'})
 assert.ok(remaining.some(item=>obsolete.includes(item.name)),'remaining files should survive interruption')
}
if(process.env.TASKTREE_TEST_FAIL_FIELD==='1') {
 const fetchBeforeFailure=globalThis.fetch;let adds=0
 globalThis.fetch=(url,opts)=>String(url).includes('/api/av/addAttributeViewKey') && ++adds===2
  ? Promise.resolve(new Response(JSON.stringify({code:-1,msg:'simulated field failure'}),{headers:{'Content-Type':'application/json'}}))
  : fetchBeforeFailure(url,opts)
 try { await assert.rejects(newer.load(true),/simulated field failure/) } finally { globalThis.fetch=fetchBeforeFailure }
 const remaining=await api('file/readDir',{path:'/data/storage/petal/siyuan-tasktree'})
 assert.ok(obsolete.every(name=>remaining.some(file=>file.name===name)),'field failure must not clean legacy files')
}
let loaded=await newer.load(true);assert.equal(loaded.trees[0].nodes[0].docId,doc)
const schemaAfterUpgrade=JSON.parse((await api('attr/getBlockAttrs',{id:newer.dashboardID()}))['custom-tasktree-databases'])
assert.ok(schemaAfterUpgrade.edgeDocuments?.source && schemaAfterUpgrade.edgeDocuments?.target)
assert.equal(schemaAfterUpgrade.nativeStorage,3,'unknown files must not block migration marker')
let postMigrationReads=0;const scanFetch=globalThis.fetch
globalThis.fetch=(url,opts)=>{if(String(opts?.body).includes('/data/storage/petal/siyuan-tasktree'))postMigrationReads++;return scanFetch(url,opts)}
try { await next.avWorkspace('siyuan-tasktree').load();assert.equal(postMigrationReads,0,'unknown file must not trigger repeated scanning') } finally { globalThis.fetch=scanFetch }
const migratedEdges=(await api('av/getAttributeView',{id:schemaAfterUpgrade.edges.avID,blockID:schemaAfterUpgrade.edges.blockID})).av
for(const id of Object.values(schemaAfterUpgrade.edgeDocuments)) assert.equal(migratedEdges.keyValues.filter(field=>field.key.id===id).length,1,'partial migration must not duplicate fields')
const migratedView=migratedEdges.views.find(view=>view.id===originalView.id)
for(const id of Object.values(schemaAfterUpgrade.edgeDocuments)) {
 assert.equal(migratedView.table.columns.find(column=>column.id===id)?.hidden,true,'new internal fields should be hidden')
 assert.notEqual(migratedEdges.views.find(view=>view.id===customViewID).table.columns.find(column=>column.id===id)?.hidden,true,'user view must not be changed')
}
const edgeRows=[...next.rows(migratedEdges).values()];assert.ok(edgeRows.some(row=>row.cells.get(schemaAfterUpgrade.edgeDocuments.source)?.text?.content===doc && row.cells.get(schemaAfterUpgrade.edgeDocuments.target)?.text?.content===kept),'endpoint IDs should be backfilled')
await api('transactions',{app:'test',session:'test',reqId:Date.now(),transactions:[{doOperations:[{action:'setAttrViewColHidden',...schemaAfterUpgrade.edges,viewID:originalView.id,id:schemaAfterUpgrade.edgeDocuments.source,data:false}]}]})
await next.avWorkspace('siyuan-tasktree').load()
assert.equal((await api('av/getAttributeView',{id:schemaAfterUpgrade.edges.avID,blockID:schemaAfterUpgrade.edges.blockID})).av.views.find(view=>view.id===originalView.id).table.columns.find(column=>column.id===schemaAfterUpgrade.edgeDocuments.source).hidden,false,'user visibility should survive reload')
assert.equal(migratedView.table.columns.find(column=>column.id===originalColumn).width,configuredView.table.columns.find(column=>column.id===originalColumn).width,'existing view column width must survive field migration')
assert.ok(loaded.trees[0].edges.some(edge=>edge.source===doc && edge.target===kept && edge.kind==='soft'))
await newer.sync(loaded,docs,false);assert.equal(docs.get(doc).status,'done')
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
entries=await api('file/readDir',{path:'/data/storage/petal/siyuan-tasktree'})
for(const name of obsolete) assert.equal(entries.some(item=>item.name===name),false,'obsolete file must be removed: '+name)
assert.equal(entries.some(item=>item.name==='user-data.json'),true,'unknown file must be preserved')
for(const item of entries) if(!item.isDir)await api('file/removeFile',{path:'/data/storage/petal/siyuan-tasktree/'+item.name})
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
// SQL absence cannot certify deletion. Preserve the native edge, including a
// user-rebound target, and protect the workspace against uncertain writes.
const beforeLoad = (await api('av/getAttributeView', { id: schemaAfterUpgrade.edges.avID, blockID: schemaAfterUpgrade.edges.blockID })).av
const beforeEdges = next.rows(beforeLoad)
assert.equal(beforeEdges.size, 1)
const protectedWorkspace = await observer.load()
assert.ok(protectedWorkspace.readOnlyReason, 'unconfirmed endpoint must activate read-only protection')
const movedAttrs=await api('attr/getBlockAttrs',{id:originalDashboard}),movedSchema=JSON.parse(movedAttrs['custom-tasktree-databases'])
const {av:edgeDB}=await api('av/getAttributeView',{id:movedSchema.edges.avID,blockID:movedSchema.edges.blockID})
const afterEdges = next.rows(edgeDB)
assert.deepEqual([...afterEdges.keys()], [...beforeEdges.keys()], 'uncertain edge must retain its native row ID')
for (const [id, row] of beforeEdges) {
  for (const key of [movedSchema.edges.source, movedSchema.edges.target]) {
    assert.deepEqual(afterEdges.get(id).cells.get(key)?.relation, row.cells.get(key)?.relation, 'refresh must not rewrite endpoints')
  }
}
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
await rm(root, { recursive: true, force: true })
console.log(`PASS: real kernel ${revision} upgrade, stale recovery deletion, cleared storage reload, incomplete AV initialization`)
