import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
if (process.env.TASKTREE_NATIVE_TEST !== '1' || !process.env.TASKTREE_TEST_ORIGIN) throw Error('Requires a fresh disposable local instance')
const target = new URL(process.env.TASKTREE_TEST_ORIGIN)
if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)) throw Error('Only a local disposable instance is supported')
const temp = await mkdtemp(join(tmpdir(), 'tasktree-legacy-trees-'))
await build({ stdin: { contents: "export { avWorkspace } from './src/av-workspace.ts'; export { readTreeDocuments } from './src/siyuan.ts';", resolveDir: process.cwd() }, outfile: join(temp, 'workspace.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' })
const { avWorkspace, readTreeDocuments } = await import(pathToFileURL(join(temp, 'workspace.mjs')).href)
const fetch0=globalThis.fetch;globalThis.fetch=(url,opts)=>fetch0(new URL(url,target.origin),opts)
async function api(path,data={}){for(let i=0;i<60;i++){const result=await (await fetch('/api/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})).json();if(result.code===0)return result.data;if(result.data?.reason!=='indexUnavailable')throw Error(path+': '+JSON.stringify(result));await new Promise(r=>setTimeout(r,200))}throw Error('index unavailable')}
assert.equal((await api('notebook/lsNotebooks')).notebooks.length,0,'requires an empty disposable instance')
assert.equal((await api('file/readDir',{path:'/data/storage/petal/siyuan-tasktree'}).catch(()=>[]))?.length??0,0)
const book=(await api('notebook/createNotebook',{name:'legacy fixture'})).notebook.id
const first=await api('filetree/createDocWithMd',{notebook:book,path:'/first',markdown:'first'})
const second=await api('filetree/createDocWithMd',{notebook:book,path:'/second',markdown:'second'})
await api('sqlite/flushTransaction')
const legacy={version:1,trees:[{id:'20261209000000-abcdefg',name:'Legacy',nodes:[{docId:first,title:'first',x:5,y:6},{docId:second,title:'second',x:9,y:10}],edges:[{source:first,target:second,kind:'soft'}]}]}
const path='/data/storage/petal/siyuan-tasktree/trees.json',form=new FormData()
form.set('path',path);form.set('isDir','false');form.set('file',new Blob([JSON.stringify(legacy)],{type:'application/json'}),'trees.json')
assert.equal((await (await fetch('/api/file/putFile',{method:'POST',body:form})).json()).code,0)
const store=avWorkspace('siyuan-tasktree');const migrated=await store.load(true)
assert.equal(migrated.trees.length,1);assert.deepEqual(new Set(migrated.trees[0].nodes.map(node=>node.docId)),new Set([first,second]));assert.deepEqual(migrated.trees[0].edges,[{source:first,target:second,kind:'soft'}])
const reloaded=await avWorkspace('siyuan-tasktree').load();assert.equal(reloaded.trees.length,1);assert.equal(reloaded.trees[0].nodes.length,2)
const kept=await fetch('/api/file/getFile',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({path})});assert.notEqual(kept.status,200,'verified legacy trees must be removed')
const attrs=await api('attr/getBlockAttrs',{id:store.dashboardID()}),schema=JSON.parse(attrs['custom-tasktree-databases'])
assert.equal(schema.legacyTreesMigrated,true);assert.equal(schema.nativeStorage,3)
async function restoreFixture() { const f=new FormData();f.set('path',path);f.set('isDir','false');f.set('file',new Blob([JSON.stringify(legacy)]),'trees.json');assert.equal((await (await fetch('/api/file/putFile',{method:'POST',body:f})).json()).code,0) }
// Recreate a pre-V3 interrupted fixture, before addition of the tree ID column.
await api('av/removeAttributeViewKey',{avID:schema.edges.avID,keyID:schema.edgeTreeID,removeRelationDest:false})
await restoreFixture();schema.ready=false;delete schema.legacyTreesMigrated;delete schema.nativeStorage;delete schema.calculation;delete schema.edgeTreeID
await api('attr/setBlockAttrs',{id:store.dashboardID(),attrs:{'custom-tasktree-databases':JSON.stringify(schema)}})
assert.equal((await avWorkspace('siyuan-tasktree').load(true)).trees[0].nodes.length,2,'a complete interrupted import is retryable')
const live=avWorkspace('siyuan-tasktree'),current=await live.load(),docs=await readTreeDocuments([first,second])
current.trees[0].nodes=current.trees[0].nodes.filter(node=>node.docId!==second);current.trees[0].edges=[];await live.sync(current,docs,true)
await restoreFixture();const latest=JSON.parse((await api('attr/getBlockAttrs',{id:live.dashboardID()}))['custom-tasktree-databases'])
latest.ready=false;delete latest.legacyTreesMigrated;delete latest.nativeStorage;delete latest.calculation;delete latest.edgeTreeID
await api('attr/setBlockAttrs',{id:live.dashboardID(),attrs:{'custom-tasktree-databases':JSON.stringify(latest)}})
await assert.rejects(avWorkspace('siyuan-tasktree').load(true),/无法判定的部分迁移结果/)
const remaining=await fetch('/api/file/getFile',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({path})});assert.equal(remaining.status,200,'ambiguous legacy file must remain')
await rm(temp,{recursive:true,force:true});console.log('PASS: legacy trees migration, verified cleanup and repeated load')
