import {build} from 'esbuild'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
if(process.env.TASKTREE_NATIVE_TEST!=='1'||!process.env.TASKTREE_TEST_ORIGIN) throw Error('Requires an empty disposable local instance')
const target=new URL(process.env.TASKTREE_TEST_ORIGIN);if(!['127.0.0.1','localhost','[::1]'].includes(target.hostname)) throw Error('Only a local instance is supported')
const temp=await mkdtemp(join(tmpdir(),'tasktree-conflict-'))
await build({stdin:{contents:"export {avWorkspace} from './src/av-workspace.ts';export {readTreeDocuments} from './src/siyuan.ts';export {rows} from './src/av.ts';export {withSubtasks} from './src/graph.ts'",resolveDir:process.cwd()},outfile:join(temp,'bundle.mjs'),bundle:true,platform:'node',format:'esm',logLevel:'silent'})
const {avWorkspace,readTreeDocuments,rows,withSubtasks}=await import(pathToFileURL(join(temp,'bundle.mjs')).href)
const fetch0=globalThis.fetch;globalThis.fetch=(url,opts)=>fetch0(new URL(url,target.origin),opts)
async function api(path,data={}) {for(let i=0;i<50;i++){const r=await (await fetch('/api/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})).json();if(r.code===0)return r.data;if(r.data?.reason!=='indexUnavailable')throw Error(JSON.stringify(r));await new Promise(r=>setTimeout(r,200))}throw Error('not indexed')}
if((await api('notebook/lsNotebooks')).notebooks.length!==0) throw Error('Requires an empty disposable workspace')
const book=(await api('notebook/createNotebook',{name:'test'})).notebook.id
const root=await api('filetree/createDocWithMd',{notebook:book,path:'/parent',markdown:'parent'}), child=await api('filetree/createDocWithMd',{notebook:book,path:'/parent/child',markdown:'child'})
const store=avWorkspace('siyuan-tasktree');store.requestInitialization();const w=await store.load();let docs=await readTreeDocuments([root]); w.trees.push({id:'20261209000000-abcdefg',name:'test',nodes:[{docId:root,title:'parent',x:0,y:0}],edges:[]});await store.sync(w,docs,true)
const attrs=await api('attr/getBlockAttrs',{id:store.dashboardID()}),schema=JSON.parse(attrs['custom-tasktree-databases'])
async function getRows(){let {av}=await api('av/getAttributeView',{id:schema.tasks.avID,blockID:schema.tasks.blockID});let prim=av.keyValues.find(x=>x.key.type==='block').key.id;return [...rows(av).values()].map(r=>({id:r.id,doc:r.cells.get(prim)?.block?.id}))}
let before=await getRows();const row=before.find(x=>x.doc===child);if(!row)throw Error('child was not enrolled: '+JSON.stringify(before))
await api('transactions',{app:'test',session:'test',reqId:Date.now(),transactions:[{doOperations:[{action:'removeAttrViewBlock',...schema.tasks,srcIDs:[row.id]}]}]})
let removed=await getRows();if(removed.some(x=>x.doc===child))throw Error('row not removed')
const loaded=await store.load();docs=await readTreeDocuments([root]);await store.sync(loaded,docs,false);let after=await getRows()
assert.ok(after.some(x=>x.doc===child),'a directly removed automatic descendant is re-enrolled from the live document hierarchy')
loaded.trees[0].excluded=[child];await store.sync(loaded,docs,true)
assert.ok(!withSubtasks(loaded.trees[0],[...docs.values()]).nodes.some(node=>node.docId===child),'live projection honors temporary exclusion')
const settings = async () => JSON.parse((await api('attr/getBlockAttrs',{id:store.dashboardID()}))['custom-tasktree-databases'])
assert.equal(Object.hasOwn(await settings(), 'excluded'),false,'temporary exclusion is not stored')
await api('attr/setBlockAttrs',{id:store.dashboardID(),attrs:{'custom-tasktree-databases':JSON.stringify({...await settings(),excluded:{[loaded.trees[0].id]:[child]},testUnrelatedKey:true})}})
const refreshed=await store.load()
assert.ok(withSubtasks(refreshed.trees[0],[...docs.values()]).nodes.some(node=>node.docId===child),'durable state re-enrolls the live child')
const checked=await settings()
assert.equal(Object.hasOwn(checked, 'excluded'),false,'old exclusion key removed')
assert.equal(checked.testUnrelatedKey,true,'unrelated configuration preserved')
const original = refreshed.trees[0]
const other = { ...original, id: '20261209000001-abcdefg', name: 'other' }
refreshed.trees.push(other)
await store.sync(refreshed,docs,true)
await store.setStatus(child,'doing')
await store.setAttribute(child,'importance','高')
const taskID = (await getRows()).find(item=>item.doc===child)?.id
assert.ok(taskID)
const beforeRemoval = await store.load()
beforeRemoval.trees[0].excluded = [child]
await store.sync(beforeRemoval,await readTreeDocuments([root]),true)
assert.equal((await getRows()).find(item=>item.doc===child)?.id,taskID,'another tree preserves the same task row')
const stillDoing = await readTreeDocuments([root])
await store.sync(beforeRemoval,stillDoing,false)
assert.equal(stillDoing.get(child)?.status,'doing')
assert.equal(stillDoing.get(child)?.attributes?.importance,'高')

const lastRemoval = await store.load()
lastRemoval.trees.forEach(tree=>{ tree.excluded = [child] })
await store.sync(lastRemoval,await readTreeDocuments([root]),true)
assert.ok(!(await getRows()).some(item=>item.doc===child),'last-tree removal deletes the task row')
assert.ok((await readTreeDocuments([root])).has(child),'last-tree removal does not delete the native document')
await store.sync(lastRemoval,await readTreeDocuments([root]),false)
assert.ok(!(await getRows()).some(item=>item.doc===child),'refresh does not recreate an excluded task in this run')

const reloaded = await store.load()
const readmitted = await readTreeDocuments([root])
await store.sync(reloaded,readmitted,false)
const newID = (await getRows()).find(item=>item.doc===child)?.id
assert.ok(newID && newID!==taskID,'fresh session creates a new row, not a restored row')
assert.equal(readmitted.get(child)?.status,'todo')
assert.equal(readmitted.get(child)?.attributes?.importance,undefined)
console.log(JSON.stringify({child,removedFromDatabase:true,reappeared:true,noStoredExclusions:true,lastTreeRemoval:true}));await rm(temp,{recursive:true,force:true})
