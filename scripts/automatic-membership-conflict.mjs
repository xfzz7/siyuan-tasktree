import {build} from 'esbuild'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
if(process.env.TASKTREE_NATIVE_TEST!=='1'||!process.env.TASKTREE_TEST_ORIGIN) throw Error('Requires an empty disposable local instance')
const target=new URL(process.env.TASKTREE_TEST_ORIGIN);if(!['127.0.0.1','localhost','[::1]'].includes(target.hostname)) throw Error('Only a local instance is supported')
const temp=await mkdtemp(join(tmpdir(),'tasktree-conflict-'))
await build({stdin:{contents:"export {avWorkspace} from './src/av-workspace.ts';export {readTreeDocuments} from './src/siyuan.ts';export {nodeID,readDatabase,rows,textCell,transaction,updateCell} from './src/av.ts';export {createWorkspace} from './src/workspace.ts';export {withSubtasks} from './src/graph.ts'",resolveDir:process.cwd()},outfile:join(temp,'bundle.mjs'),bundle:true,platform:'node',format:'esm',logLevel:'silent'})
const {avWorkspace,readTreeDocuments,createWorkspace,nodeID,readDatabase,rows,textCell,transaction,updateCell,withSubtasks}=await import(pathToFileURL(join(temp,'bundle.mjs')).href)
const fetch0=globalThis.fetch;globalThis.fetch=(url,opts)=>fetch0(new URL(url,target.origin),opts)
async function api(path,data={}) {for(let i=0;i<50;i++){const r=await (await fetch('/api/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})).json();if(r.code===0)return r.data;if(r.data?.reason!=='indexUnavailable')throw Error(JSON.stringify(r));await new Promise(r=>setTimeout(r,200))}throw Error('not indexed')}
if((await api('notebook/lsNotebooks')).notebooks.length!==0) throw Error('Requires an empty disposable workspace')
const book=(await api('notebook/createNotebook',{name:'test'})).notebook.id
const root=await api('filetree/createDocWithMd',{notebook:book,path:'/parent',markdown:'parent'}), child=await api('filetree/createDocWithMd',{notebook:book,path:'/parent/child',markdown:'child'})
const store=avWorkspace('siyuan-tasktree');const w=await store.load(true);let docs=await readTreeDocuments([root]); w.trees.push({id:'20261209000000-abcdefg',name:'test',nodes:[{docId:root,title:'parent',x:0,y:0}],edges:[]});await store.sync(w,docs,true)
const attrs=await api('attr/getBlockAttrs',{id:store.dashboardID()}),schema=JSON.parse(attrs['custom-tasktree-databases'])
async function getRows(){let {av}=await api('av/getAttributeView',{id:schema.tasks.avID,blockID:schema.tasks.blockID});let prim=av.keyValues.find(x=>x.key.type==='block').key.id;return [...rows(av).values()].map(r=>({id:r.id,doc:r.cells.get(prim)?.block?.id}))}
assert.ok(!(await getRows()).some(x=>x.doc===child),'automatically projected children have no source row')
await store.createAttributeRow(child)
assert.equal((await store.load()).trees[0].nodes.length,1,'creating a native attribute row does not enroll an explicit child')
await store.setStatus(child,'done')
let before=await getRows();const row=before.find(x=>x.doc===child);if(!row)throw Error('child was not enrolled: '+JSON.stringify(before))
await api('transactions',{app:'test',session:'test',reqId:Date.now(),transactions:[{doOperations:[{action:'removeAttrViewBlock',...schema.tasks,srcIDs:[row.id]}]}]})
let removed=await getRows();if(removed.some(x=>x.doc===child))throw Error('row not removed')
const loaded=await store.load();docs=await readTreeDocuments([root]);await store.sync(loaded,docs,false);let after=await getRows()
assert.ok(!after.some(x=>x.doc===child) && withSubtasks(loaded.trees[0],[...docs.values()]).nodes.some(node=>node.docId===child),'reproject without restoring deleted source rows')
const settings = async () => JSON.parse((await api('attr/getBlockAttrs',{id:store.dashboardID()}))['custom-tasktree-databases'])
assert.equal(Object.hasOwn(await settings(), 'excluded'),false,'temporary exclusion is not stored')
await api('attr/setBlockAttrs',{id:store.dashboardID(),attrs:{'custom-tasktree-databases':JSON.stringify({...await settings(),excluded:{[loaded.trees[0].id]:[child]},testUnrelatedKey:true})}})
const refreshed=await store.load()
assert.ok(withSubtasks(refreshed.trees[0],[...docs.values()]).nodes.some(node=>node.docId===child),'historical local exclusion is ignored; the live child remains enrolled')
const checked=await settings()
assert.equal(Object.hasOwn(checked, 'excluded'),true,'old exclusion key ignored without rewriting schema')
assert.equal(checked.testUnrelatedKey,true,'unrelated configuration preserved')
const original = refreshed.trees[0]
const other = { ...original, id: '20261209000001-abcdefg', name: 'other', edges: [] }
original.edges.push({ source: child, target: root, kind: 'soft' })
refreshed.trees.push(other)
await store.sync(refreshed,docs,true)
await store.setStatus(child,'doing')
await store.setAttribute(child,'importance','高')
const taskID = (await getRows()).find(item=>item.doc===child)?.id
assert.ok(taskID)
const calc = schema.calculation
const calcChild = async () => [...rows(await readDatabase(calc)).values()]
  .find(item => item.cells.get(calc.fields.document)?.text?.content === child)
async function writeCustom(ref, row, content) {
  const keyID = nodeID()
  await api('av/addAttributeViewKey', { avID: ref.avID, keyID, keyName: 'Synthetic custom data', keyType: 'text',
    keyIcon: '', previousKeyID: (await readDatabase(ref)).keyValues.at(-1).key.id })
  await transaction([updateCell(ref, row, keyID, textCell(content))])
  assert.equal(rows(await readDatabase(ref)).get(row.id)?.cells.get(keyID)?.text?.content, content)
  return keyID
}
const sourceRow = rows(await readDatabase(schema.tasks)).get(taskID)
const sourceCustomID = await writeCustom(schema.tasks, sourceRow, 'authoritative manual note')
const calcRow = await calcChild()
assert.ok(calcRow)
const calcCustomID = await writeCustom(calc, calcRow, 'unrecoverable calculation-row annotation')
const snapshotAll = () => Promise.all([schema.trees, schema.tasks, schema.edges, calc].map(readDatabase))

const workspace = createWorkspace(store)
await workspace.refresh()
assert.equal(workspace.state.error, '')
const beforeRemoval = await snapshotAll()
await assert.rejects(workspace.removeNode(original.id, child), /自动纳入/)
assert.deepEqual(await snapshotAll(), beforeRemoval, 'rejected action should not write to any native AV')
const maliciousDraft = await store.load()
maliciousDraft.trees.forEach(tree => { tree.excluded = [child] })
await store.sync(maliciousDraft, await readTreeDocuments([root]), false)
assert.deepEqual(await snapshotAll(), beforeRemoval, 'a background refresh must ignore local exclusions')
await assert.rejects(store.sync(maliciousDraft, await readTreeDocuments([root]), true), /排除/)
assert.deepEqual(await snapshotAll(), beforeRemoval, 'a malformed active draft must not reach native writes')

const independent = avWorkspace('siyuan-tasktree')
const independentDraft = await independent.load()
const sameSources = await readTreeDocuments([root])
await independent.sync(independentDraft,sameSources,false)
assert.equal(sameSources.get(child)?.status,'doing')
assert.equal(sameSources.get(child)?.attributes?.importance,'高')
assert.equal(rows(await readDatabase(schema.tasks)).get(taskID)?.cells.get(sourceCustomID)?.text?.content, 'authoritative manual note')
assert.equal((await calcChild())?.id,calcRow.id)
assert.equal(independentDraft.trees.find(tree=>tree.id===original.id)?.edges.length,1)
// Two independent adapters, sharing only the real kernel. An old draft must
// not overwrite a newer write, even when the edit is in another field.
const concurrent = avWorkspace('siyuan-tasktree')
await concurrent.load()
await store.setAttribute(child, 'importance', '中')
await store.setAttribute(child, 'duration', 35)
await assert.rejects(concurrent.setStatus(child, 'doing'), /发生变化/)
const fresh = await concurrent.load()
const latest = await readTreeDocuments([root])
await concurrent.sync(fresh, latest, false)
assert.equal(latest.get(child).attributes.duration, 35)
assert.equal(latest.get(child).attributes.importance, '中')
assert.equal(latest.get(child).status, 'doing')

const transport = globalThis.fetch
const counts = {}
let swallow = false
globalThis.fetch = async (url, options) => {
  counts[url] = (counts[url] ?? 0) + 1
  if (swallow && url === '/api/transactions') return Response.json({code:0, data:null})
  return transport(url, options)
}
try {
  const snapshot = await concurrent.load()
  const unchanged = await readTreeDocuments([root])
  await concurrent.sync(snapshot, unchanged, false)
  assert.equal(counts['/api/transactions'] ?? 0, 0, 'unchanged refresh should not write')
  console.log('Stable refresh', counts)
  swallow = true
  await assert.rejects(concurrent.setAttribute(child,'duration',50), /未能确认/)
  snapshot.trees[0].name = 'Uncommitted'
  await assert.rejects(concurrent.sync(snapshot, unchanged, true), /未完整应用/)
} finally { globalThis.fetch = transport }
assert.notEqual((await concurrent.load()).trees[0].name, 'Uncommitted')
const remove = createWorkspace(concurrent)
await remove.refresh()
await remove.removeNode(original.id, root)
assert.equal((await getRows()).find(item=>item.doc===child)?.id,taskID,'a legitimate removal preserves another tree membership')
assert.ok((await concurrent.load()).trees.some(tree=>tree.id===other.id))
await remove.removeNode(other.id, root)
assert.ok(!(await getRows()).some(item=>item.doc===child),'the final explicit root removal retires the now-unassigned source row')
assert.ok((await readTreeDocuments([root])).has(child),'source note remains')
assert.ok(concurrent.calculationWarning().includes('自定义单元格'))
assert.equal((await calcChild())?.id, calcRow.id, 'calculation-row identity is not recreated')
assert.equal((await calcChild())?.cells.get(calcCustomID)?.text?.content, 'unrecoverable calculation-row annotation')
console.log(JSON.stringify({ child, noStoredExclusions:true, temporaryRemovalRejected:true,
  authoredAttributesAndEdgePreserved:true, lastExplicitRemoval:true, customCalcCellPreserved:true }))
await rm(temp,{recursive:true,force:true})
