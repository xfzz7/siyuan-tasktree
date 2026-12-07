import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { resolve, join } from 'node:path'
import { mkdtemp, symlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
// This script creates data and changes plugin storage. Use only a new, disposable instance.
if (process.env.TASKTREE_MIGRATION_TEST !== '1' || !process.env.TASKTREE_TEST_ORIGIN) {
  throw Error('Set TASKTREE_MIGRATION_TEST=1 and TASKTREE_TEST_ORIGIN to a fresh, disposable SiYuan instance. This test creates and modifies databases.')
}
const target = new URL(process.env.TASKTREE_TEST_ORIGIN)
if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)) throw Error('Only a local disposable instance is supported.')
const repo = process.cwd(), root=await mkdtemp(join(tmpdir(),'tasktree-migration-')), legacy=resolve(root,'legacy')
await import('node:fs/promises').then(fs=>fs.mkdir(legacy))
const archive=execFileSync('git',['archive','643094a77a19ed86504e95b1da2167b1b841410a'],{cwd:repo,maxBuffer:30*1024*1024})
execFileSync('tar',['-x','-C',legacy],{input:archive})
await symlink(resolve(repo,'node_modules'),resolve(legacy,'node_modules'))
const {build}=createRequire(resolve(repo,'package.json'))('esbuild')
for(const [name,dir] of [['old',legacy],['new',repo]]) await build({stdin:{contents:`export {avWorkspace} from './src/av-workspace.ts'; export {withSubtasks,dependenciesFor${name === 'new' ? ',removeDependency' : ''}} from './src/graph.ts'; export {readTreeDocuments} from './src/siyuan.ts'; export {rows} from './src/av.ts';`,resolveDir:dir},bundle:true,platform:'node',format:'esm',outfile:resolve(root,name+'.mjs'),logLevel:'silent'})
const old=await import(pathToFileURL(resolve(root,'old.mjs'))), next=await import(pathToFileURL(resolve(root,'new.mjs')))
const fetch0=globalThis.fetch, origin=target.origin
globalThis.fetch=(url,opts)=>fetch0(new URL(url,origin),opts)
async function api(path,data={}) { for(let i=0;i<80;i++){const response=await fetch('/api/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}); const x=await response.json(); if(x.code===0)return x.data; if(x.data?.reason!=='indexUnavailable')throw Error(JSON.stringify(x)); await new Promise(r=>setTimeout(r,200))} throw Error('index not ready: '+path) }
async function file(path){const response=await fetch('/api/file/getFile',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({path})});assert.equal(response.status,200);return response.json()}
async function indexed(id) {for(let i=0;i<80;i++){let found=await api('query/sql',{stmt:`SELECT id FROM blocks WHERE id='${id}'`});if(found?.length)return;await new Promise(r=>setTimeout(r,100))}throw Error('not indexed '+id)}
const notebooks = await api('notebook/lsNotebooks')
assert.equal(notebooks.notebooks.length, 0, 'test requires a fresh instance with no notebooks')
for (const name of ['av-location.json', 'trees.json']) {
 const response=await fetch('/api/file/getFile',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({path:'/data/storage/petal/siyuan-tasktree/'+name})})
 assert.notEqual(response.status,200,'test requires empty TaskTree storage')
}
const storage=old.avWorkspace('siyuan-tasktree'), initial=await storage.load(); assert.equal(initial.trees.length,0,'test requires a fresh disposable workspace')
const nb=(await api('notebook/createNotebook',{name:'TaskTree isolated migration test'})).notebook.id
const parent=await api('filetree/createDocWithMd',{notebook:nb,path:'/Parent',markdown:'Parent'}); await indexed(parent)
const child=await api('filetree/createDocWithMd',{notebook:nb,path:'/Parent/Child',markdown:'Child'}); await indexed(child)
const other=await api('filetree/createDocWithMd',{notebook:nb,path:'/Parent/Other',markdown:'Other'}); await indexed(other)
const docs=await old.readTreeDocuments([parent]); assert.equal(docs.size,3)
const tree={id:'20261207220000-abcdefg',name:'Migration fixture',nodes:[{docId:parent,title:'Parent',x:0,y:0},{docId:child,title:'Child',x:1,y:2}],edges:[{source:child,target:parent,kind:'soft'}],childKinds:{[parent+':'+child]:'hard'}}
initial.trees.push(tree); await storage.sync(initial,docs,true)
const before=old.withSubtasks(tree,[...docs.values()]); assert.equal(old.dependenciesFor(before,parent,Object.fromEntries(docs)).hard.length,1)
const newStore=next.avWorkspace('siyuan-tasktree'), ws=await newStore.load(), newDocs=await next.readTreeDocuments([parent]); await newStore.sync(ws,newDocs,false)
const graph=next.withSubtasks(ws.trees[0],[...newDocs.values()]); assert.equal(next.dependenciesFor(graph,parent,Object.fromEntries(newDocs)).hard.length,1)
const snapshot=await file('/data/storage/petal/siyuan-tasktree/av-before-composition.json')
const edgeSchema=snapshot.schema.edges
const oldRows=[...next.rows(snapshot.databases.edges).values()]
const origins=oldRows.map(r=>r.cells.get(edgeSchema.origin)?.mSelect?.[0]?.content)
assert.ok(origins.includes('自动父子'),JSON.stringify(origins)); assert.ok(origins.includes('手动'));assert.ok(origins.includes('父子覆盖'))
const first=JSON.stringify(snapshot)
await newStore.sync(ws,newDocs,false)
assert.equal(JSON.stringify(await file('/data/storage/petal/siyuan-tasktree/av-before-composition.json')),first)
const after=await file('/data/storage/petal/siyuan-tasktree/av-backup.json')
const afterOrigins=[...next.rows(after.databases.edges).values()].map(r=>r.cells.get(edgeSchema.origin)?.mSelect?.[0]?.content)
assert.ok(!afterOrigins.includes('自动父子'),JSON.stringify(afterOrigins));assert.ok(afterOrigins.includes('手动'));assert.ok(afterOrigins.includes('父子覆盖'))
// Remove the projected edge, then reload the database to ensure neither source returns.
next.removeDependency(ws.trees[0], child+':'+parent)
await newStore.sync(ws,newDocs,true)
const afterDelete=await newStore.load()
assert.ok(!next.withSubtasks(afterDelete.trees[0],[...newDocs.values()]).edges.some(e=>e.source===child && e.target===parent))
// Remove an explicitly enrolled source document, preserving its previously checkpointed hierarchy.
const [childRow]=await api('query/sql',{stmt:`SELECT box,path FROM blocks WHERE id='${child}'`})
await api('filetree/removeDoc',{notebook:childRow.box,path:childRow.path})
for(let i=0;i<80;i++){if(!(await api('query/sql',{stmt:`SELECT id FROM blocks WHERE id='${child}'`})).length)break;await new Promise(r=>setTimeout(r,100))}
const missing=await newStore.load(), live=await next.readTreeDocuments([parent,child])
const missingGraph=next.withSubtasks(missing.trees[0],[...live.values()])
assert.ok(missingGraph.nodes.some(n=>n.docId===child && !n.automatic))
assert.ok(missingGraph.composition.some(e=>e.source===child && e.target===parent),'missing explicit child keeps parent relation')
console.log(JSON.stringify({result:'PASS',notebook:nb,parent,child,other,origins,afterOrigins,tests:['old generated edge removed','manual and override preserved','old override hard priority','pre-migration snapshot contains old rows','second sync preserves pre-migration snapshot','deleting overlapping sources persists','unavailable explicit child retains parent relation']}))

await rm(root,{recursive:true,force:true})
