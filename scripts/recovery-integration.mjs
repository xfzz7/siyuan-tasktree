import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
if (process.env.TASKTREE_RECOVERY_TEST !== '1' || !process.env.TASKTREE_TEST_ORIGIN) {
  throw Error('Set TASKTREE_RECOVERY_TEST=1 and TASKTREE_TEST_ORIGIN to a dedicated, disposable SiYuan test workspace. This test deletes documents and database files.')
}
const buildDir = await mkdtemp(join(tmpdir(), 'tasktree-recovery-'))
const bundle = join(buildDir, 'workspace.mjs')
await build({stdin:{contents:`
 export { avWorkspace } from './src/av-workspace.ts'
 export { createWorkspace } from './src/workspace.ts'
 export { nodeID, rows } from './src/av.ts'
 `,resolveDir:process.cwd()},bundle:true,platform:'node',format:'esm',outfile:bundle,logLevel:'silent'})
const { avWorkspace, createWorkspace, nodeID, rows } = await import(pathToFileURL(bundle).href)
const base=process.env.TASKTREE_TEST_ORIGIN, originalFetch=globalThis.fetch
let skipHistory=false, skipBackup=false, skipAV=false
globalThis.fetch=(url, options)=> {
 const s=String(url)
 if(skipHistory && s.endsWith('/history/searchHistory')) return Promise.resolve(Response.json({code:0,data:{histories:[]}}))
 if(skipBackup && s.endsWith('/file/getFile') && JSON.parse(options.body).path.endsWith('/av-backup.json')) return Promise.resolve(Response.json({code:404,msg:'not found'}, {status:202}))
 if(skipAV && s.endsWith('/file/readDir') && JSON.parse(options.body).path==='/data/storage/av') return Promise.resolve(Response.json({code:0,data:[]}))
 return originalFetch(new URL(url,base),options)
}
async function api(path,data){const r=await(await fetch('/api/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})).json();assert.equal(r.code,0,JSON.stringify(r));return r.data}
async function getDoc(id) { for(let i=0;i<30;i++){const rows=await api('query/sql',{stmt:`SELECT box,path FROM blocks WHERE id='${id}'`}); if(rows?.length) return rows[0]; await new Promise(r=>setTimeout(r,100))} throw Error('document not indexed '+id) }
const plugin='siyuan-tasktree'
let current=avWorkspace(plugin), baseline=await current.load(), oldID=current.dashboardID()
assert.ok(baseline.trees.length>=3)
const ids=baseline.trees.flatMap(tree=>tree.nodes.map(node=>node.docId))
const docs=ids.length ? await api('query/sql',{stmt:`SELECT id,content,hpath,box,path FROM blocks WHERE id IN (${ids.map(id=>`'${id}'`).join(',')})`}) : []
const documents=new Map((docs??[]).map(doc=>[doc.id,{id:doc.id,title:doc.content,path:doc.hpath,status:'todo',ancestors:[doc.box,...doc.path.split('/').slice(1,-1)]}]))
await current.sync(baseline,documents,false)
async function getFile(path) {
 return fetch('/api/file/getFile',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({path})})
}
const backup=await (await getFile(`/data/storage/petal/${plugin}/av-backup.json`)).json()
function assertMembershipView(database, schema) {
 const membership=database.keyValues.find(field=>field.key.id===schema.tasks.effective)
 const source=database.keyValues.find(field=>field.key.id===schema.tasks.explicit)
 assert.equal(membership.key.name,'所属任务树')
 assert.equal(membership.key.relation.avID,schema.trees.avID)
 assert.equal(source.key.attributePanelVisibility,'hide')
 assert.ok(database.views.some(view=>view.table?.columns.some(column=>column.id===membership.key.id && !column.hidden)))
 assert.ok(database.views.every(view=>!view.table?.columns.some(column=>column.id===source.key.id && !column.hidden)))
}
assertMembershipView(backup.databases.tasks,backup.schema)
const roles=['trees','tasks','edges']
const avPath = role => `/data/storage/av/${backup.schema[role].avID}.json`
for (const role of roles) {
 const intact=roles.filter(other=>other!==role)
 const originals=await Promise.all(intact.map(async other=>(await getFile(avPath(other))).text()))
 await api('file/removeFile',{path:avPath(role)})
 if(role==='tasks') {
  skipBackup=true
  await assert.rejects(current.load(),/没有匹配的完整备份/)
  assert.equal((await getFile(avPath(role))).status,202)
  skipBackup=false
 }
 assert.deepEqual(await current.load(),baseline)
 assert.equal(current.dashboardID(),oldID)
 assert.equal((await getFile(avPath(role))).status,200)
 assert.deepEqual(await Promise.all(intact.map(async other=>(await getFile(avPath(other))).text())),originals)
 console.log(`single missing ${role} AV file: restored graph on the original dashboard`)
}

const edgeBlockID=backup.schema.edges.blockID
await api('block/deleteBlock',{id:edgeBlockID})
for(let i=0;i<30;i++) {
 const children=await api('block/getChildBlocks',{id:oldID})
 if(!children.some(block=>block.id===edgeBlockID)) break
 await new Promise(r=>setTimeout(r,100))
}
assert.ok(!(await api('block/getChildBlocks',{id:oldID})).some(block=>block.id===edgeBlockID))
assert.deepEqual(await current.load(),baseline)
assert.ok((await api('block/getChildBlocks',{id:oldID})).some(block=>block.id===edgeBlockID))
console.log('single deleted AV block: restored its link on the original dashboard')

let doc=await getDoc(oldID)
await api('filetree/removeDoc',{notebook:doc.box,path:doc.path})
let historyReady=false
for(let i=0;i<50;i++) {
 const history=await api('history/searchHistory',{query:oldID,op:'delete',type:3,page:1})
 if(history.histories.length) { historyReady=true; break }
 await new Promise(r=>setTimeout(r,100))
}
assert.ok(historyReady,'deleted dashboard entered the history index')
let fromHistory=avWorkspace(plugin), historyData=await fromHistory.load()
assert.equal(fromHistory.dashboardID(),oldID)
assert.deepEqual(historyData,baseline)
console.log('history: restored original document and graph',historyData.trees.length)
doc=await getDoc(oldID)
await api('filetree/removeDoc',{notebook:doc.box,path:doc.path})
skipHistory=true
for (const role of roles) await api('file/removeFile',{path:avPath(role)})
let restored=avWorkspace(plugin), data=await restored.load()
assert.deepEqual(data,baseline)
for (const role of roles) {
 const response=await getFile(avPath(role))
 assert.equal(response.status,200)
}
console.log('backup restored missing AV files and graph',data.trees.length)
// No history or backup: infer the orphaned three databases by schema and row IDs.
oldID=restored.dashboardID(); doc=await getDoc(oldID)
await api('filetree/removeDoc',{notebook:doc.box,path:doc.path})
skipBackup=true
let orphan=avWorkspace(plugin), orphanData=await orphan.load()
assert.deepEqual(orphanData,baseline)
console.log('without backup/history: reattached orphaned databases',orphanData.trees.length)
// No history, backup, or AV files: usable empty workspace, old record archived.
oldID=orphan.dashboardID(); doc=await getDoc(oldID)
await api('filetree/removeDoc',{notebook:doc.box,path:doc.path})
skipAV=true
let empty=avWorkspace(plugin), emptyData=await empty.load()
assert.equal(emptyData.trees.length,0)
await empty.sync(emptyData,new Map(),false)
skipHistory=false
skipBackup=false
skipAV=false
const reopened=avWorkspace(plugin)
assert.equal((await reopened.load()).trees.length,0)
const files=await api('file/readDir',{path:`/data/storage/petal/${plugin}`})
assert.ok(files.some(file=>file.name.startsWith('av-orphaned-')))
console.log('without backup/history/AV: initialized empty and archived old recovery')

const model=createWorkspace(reopened)
const [treeA,treeB]=[nodeID(),nodeID()]
const [source]=documents.values()
assert.ok(source)
const sourceDoc=await getDoc(source.id)
const rootPath=`/TaskTree membership ${nodeID()}`
const parent=await api('filetree/createDocWithMd',{notebook:sourceDoc.box,path:rootPath,markdown:'Parent'})
await getDoc(parent)
const child=await api('filetree/createDocWithMd',{notebook:sourceDoc.box,path:`${rootPath}/Child`,markdown:'Child'})
await getDoc(child)
await model.edit(workspace=>{
 workspace.trees.push(...[[treeA,'A'],[treeB,'B']].map(([id,name])=>({id,name,nodes:[],edges:[]})))
})
await model.addDocument(treeA,parent)
await model.addDocument(treeB,parent)
await model.changeStatus(treeB,child,'doing')
const attrs=await api('attr/getBlockAttrs',{id:reopened.dashboardID()})
const membershipSchema=JSON.parse(attrs['custom-tasktree-databases'])
const taskRef=membershipSchema.tasks
async function readTasks() {
 const {av}=await api('av/getAttributeView',{id:taskRef.avID,blockID:taskRef.blockID})
 return av
}
function findTask(database,docID) {
 return [...rows(database).values()].find(row=>row.cells.get(taskRef.document)?.text?.content===docID)
}
const membership=(row)=>row.cells.get(taskRef.effective)?.relation?.blockIDs ?? []
let tasks=await readTasks()
assertMembershipView(tasks,membershipSchema)
const shared=findTask(tasks,child)
assert.ok(shared)
assert.deepEqual(new Set(membership(shared)),new Set([treeA,treeB]))
await model.removeNode(treeA,child)
tasks=await readTasks()
const remaining=findTask(tasks,child)
assert.equal(remaining.id,shared.id)
assert.deepEqual(membership(remaining),[treeB])
assert.equal(remaining.cells.get(taskRef.status).mSelect[0].content,'进行中')
assert.ok(model.state.workspace.trees.find(tree=>tree.id===treeB).nodes.some(node=>node.docId===child))
await model.removeNode(treeB,parent)
tasks=await readTasks()
assert.equal(findTask(tasks,child),undefined)
assert.deepEqual(membership(findTask(tasks,parent)),[treeA])
assert.ok(await getDoc(child))
await model.refresh()
assert.equal(findTask(await readTasks(),child),undefined)
assert.ok(model.state.workspace.trees.every(tree=>!tree.nodes.some(node=>node.docId===child)))
await model.removeNode(treeA,parent)
assert.equal(findTask(await readTasks(),parent),undefined)
assert.ok(await getDoc(parent))
console.log('task membership: preserved shared status, removed the final rows, and kept the source documents')

await rm(buildDir,{recursive:true,force:true})
