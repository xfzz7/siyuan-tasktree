import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'
import { after } from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// Exercise the workbench API, AV persistence and planners together. Only
// discovery, index and kernel I/O are fakes; there is no simulated OSS here.
const bundled = await build({ stdin:{contents:`export {createWorkspace} from './src/workspace'; export {avWorkspace} from './src/av-workspace'`,resolveDir:process.cwd()},
  bundle:true,write:false,platform:'node',format:'esm',plugins:[{name:'fixture',setup(builder){
    for(const [name, body] of Object.entries({
      'av-schema': 'export const findSchema=async()=>globalThis.fixture.schema, readSchema=findSchema',
      siyuan: `export const documentValidity=async ids=>new Map(ids.map(id=>[id,globalThis.fixture.docs.has(id)?'exists':'unknown'])),
        readDocuments=async ids=>ids.filter(id=>globalThis.fixture.docs.has(id)).map(id=>({...globalThis.fixture.docs.get(id)})),
        readTreeDocuments=async ids=>new Map([...globalThis.fixture.docs].filter(([id,d])=>ids.includes(id) || d.ancestors?.some(a=>ids.includes(a))).map(([id,d])=>[id,{...d}])),
        request=async (path,args)=>{if(path==='filetree/getPathByID')return globalThis.fixture.paths?.get(args.id);if(path==='notebook/lsNotebooks')return {notebooks:[]}; if(path==='notification/pushMsg')return; throw Error(path)}`,
      av: `export const readDatabase=async ref=>structuredClone(globalThis.fixture.db[ref.avID]),transaction=async ops=>globalThis.fixture.apply(ops)`,
    })){
      builder.onResolve({filter:new RegExp('^\\./'+name+'$')},()=>({path:name,namespace:'test'}))
      builder.onLoad({filter:new RegExp('^'+name+'$'),namespace:'test'},()=>({contents:'export * from "'+process.cwd()+'/src/'+name+'.ts";'+body, resolveDir:process.cwd()}))
    }
  }}]})
const tmp = await mkdtemp(join(tmpdir(),'tt-local-'))
after(() => rm(tmp,{recursive:true,force:true}))
const file=join(tmp,'local.mjs'); await writeFile(file,bundled.outputFiles[0].contents)
const {createWorkspace,avWorkspace}=await import(pathToFileURL(file).href)
let n=0
const id=()=> '20261209000000-'+String(++n).padStart(7,'0')
function fixture(){
  const a=id(), b=id(), c=id(), other=id(), t=id(), u=id(), e=id()
  const fields=(names:string,types:string)=>names.split(' ').map((name,i)=>({key:{id:name,type:types.split(' ')[i]},values:[] as any[]}))
  const trees={keyValues:fields('primary tid','block text')}
  const tasks={keyValues:fields('primary doc status explicit effective importance scheduled due duration','block text select relation relation select date date number')}
  const edges={keyValues:fields('primary tree source target kind origin sourceDoc targetDoc treeID','block relation relation relation select select text text text')}
  const row=(table:any,rowID:string,cells:any)=>{for(const f of table.keyValues) if(cells[f.key.id]) f.values.push({id:id(),blockID:rowID,type:f.key.type,...cells[f.key.id]})}
  const rel=(...ids:string[])=>({relation:{blockIDs:ids}})
  for(const [name,target] of [['explicit','trees'],['effective','trees']]) Object.assign(tasks.keyValues.find(f=>f.key.id===name)!.key,{relation:{avID:target}})
  for(const [name,target] of [['tree','trees'],['source','tasks'],['target','tasks']]) Object.assign(edges.keyValues.find(f=>f.key.id===name)!.key,{relation:{avID:target}})
  for(const key of [t,u])row(trees,key,{primary:{block:{content:key}},tid:{text:{content:key}}})
  const records=new Map()
  for(const [doc,tree] of [[b,t],[c,t],[other,u]]) {const r=id();records.set(doc,r);row(tasks,r,{primary:{block:{id:doc,content:doc}},doc:{text:{content:doc}},explicit:rel(tree)})}
  row(edges,e,{primary:{block:{content:'edge'}},tree:rel(t),target:rel(records.get(b)),kind:{mSelect:[{content:'硬依赖'}]},sourceDoc:{text:{content:a}},targetDoc:{text:{content:b}},treeID:{text:{content:t}}})
  const schema={nativeStorage:3,ready:true,docID:id(),trees:{avID:'trees',blockID:'trees-block',legacyID:'tid'},tasks:{avID:'tasks',blockID:'tasks-block',status:'status',document:'doc',explicit:'explicit',effective:'effective'},edges:{avID:'edges',blockID:'edges-block',tree:'tree',source:'source',target:'target',kind:'kind',origin:'origin'},edgeDocuments:{source:'sourceDoc',target:'targetDoc'},edgeTreeID:'treeID',taskFields:{importance:'importance',scheduled:'scheduled',due:'due',duration:'duration'},calculation:{avID:'calc',blockID:'calc-block',fields:{}}}
  const docs=new Map([b,c,other].map(id=>[id,{id,title:id,path:id,status:'todo',ancestors:[]}]))
  const db:any={trees,tasks,edges,calc:{keyValues:[]}}
  const ops:any[]=[]
  const apply=(list:any[])=>{for(const op of list){ops.push(op);const f=db[op.avID].keyValues.find((f:any)=>f.key.id===op.keyID)
    if(op.action!=='updateAttrViewCell')throw Error('unexpected kernel write: '+op.action)
    let cell=f.values.find((v:any)=>v.blockID===op.rowID);if(!cell){cell={id:op.id,blockID:op.rowID};f.values.push(cell)} Object.assign(cell,op.data)}}
  Object.assign(globalThis,{fixture:{schema,db,docs,apply}})
  const store=avWorkspace('fixture'), model=createWorkspace(store)
  return {a,b,c,other,t,u,e,records,db,docs,ops,model,store}
}
test('one unindexed durable endpoint does not freeze other trees or an unrelated node in the same tree', async ()=>{
  const f=fixture(), edge=structuredClone(f.db.edges)
  await f.model.refresh()
  assert.equal(f.model.state.ready,true)
  assert.equal(f.model.state.workspace.readOnlyReason,undefined)
  assert.deepEqual(f.ops,[])
  assert.ok(f.model.state.workspace.trees[0].missingDocuments?.some((d:any)=>d.id===f.a))
  await assert.rejects(f.model.changeStatus(f.t,f.b,'doing'),/硬依赖|未确认/)
  await f.model.changeStatus(f.t,f.c,'doing')
  await f.model.changeStatus(f.u,f.other,'done')
  assert.deepEqual(f.ops.map(op=>[op.avID,op.rowID,op.keyID]),[['tasks',f.records.get(f.c),'status'],['tasks',f.records.get(f.other),'status']])
  assert.deepEqual(f.db.edges,edge)
  f.model.dispose()
})
test('unindexed explicit member is retained, not removed on an unrelated edit; structural corruption still fails closed',async()=>{
  const f=fixture();f.docs.delete(f.c)
  await f.model.refresh();await f.model.editTree(f.u,(tree:any)=>{tree.name='healthy'})
  assert.deepEqual(f.ops.map(op=>op.avID),['trees'])
  assert.ok(f.model.state.workspace.trees[0].nodes.some((n:any)=>n.docId===f.c))
  f.db.tasks.keyValues.find((x:any)=>x.key.id==='doc').key.type='number'
  await assert.rejects(f.model.editTree(f.u,(tree:any)=>{tree.name='unsafe'}),/源字段/)
  assert.equal(f.ops.length,1)
  await f.model.refresh()
  assert.match(f.model.state.workspace.readOnlyReason,/源字段/)
  await assert.rejects(f.model.verifyWritable(),/源字段/)
})

test('a cold unindexed automatic child with a native ID path conservatively blocks its parent without becoming a root',async()=>{
  const f=fixture(), child=id(), middle=id(), notebook=id()
  const primary=f.db.tasks.keyValues.find((v:any)=>v.key.id==='primary')
  primary.values.push({id:id(),blockID:id(),type:'block',block:{id:child,content:'late child'}})
  Object.assign((globalThis as any).fixture,{paths:new Map([[child,{notebook,path:`/${f.c}/${middle}/${child}.sy`}]])})
  await f.model.refresh()
  const tree=f.model.state.workspace.trees.find((t:any)=>t.id===f.t)
  assert.ok(tree.nodes.some((n:any)=>n.docId===child && n.automatic))
  assert.ok(tree.missingDocuments.some((d:any)=>d.id===child && !d.canReplace))
  await assert.rejects(f.model.changeStatus(f.t,f.c,'done'),/聚合任务/)
  await f.model.changeStatus(f.u,f.other,'done')
  assert.equal(f.ops.length,1)
})

test('warm unbound automatic child with no edge cannot vanish into a false atomic parent; a verified move frees it',async()=>{
  const f=fixture(), child=id()
  f.docs.set(child,{id:child,title:child,path:'/child',status:'todo',ancestors:[f.c]})
  await f.model.refresh()
  assert.ok(f.model.state.workspace.trees[0].nodes.some((n:any)=>n.docId===child && n.automatic))
  f.docs.delete(child)
  await f.model.refresh()
  assert.ok(f.model.state.documents[child]?.missing)
  await assert.rejects(f.model.changeStatus(f.t,f.c,'done'),/聚合任务/)
  assert.equal(f.ops.length,0)
  f.docs.set(child,{id:child,title:child,path:'/moved',status:'todo',ancestors:[f.other]})
  await f.model.refresh()
  assert.ok(!f.model.state.workspace.trees[0].nodes.some((n:any)=>n.docId===child))
  await f.model.changeStatus(f.t,f.c,'done')
  assert.deepEqual(f.ops.map(o=>o.rowID),[f.records.get(f.c)])
})

test('unknown legacy child override blocks its known hard target even without any reliable hierarchy path',async()=>{
  const f=fixture()
  const cols=f.db.edges.keyValues
  cols.find((v:any)=>v.key.id==='origin').values=[{id:id(),type:'select',blockID:f.e,mSelect:[{content:'父子覆盖'}]}]
  await f.model.refresh()
  assert.ok(!f.model.state.workspace.trees[0].nodes.some((n:any)=>n.docId===f.a))
  await assert.rejects(f.model.changeStatus(f.t,f.b,'doing'),/硬依赖|聚合任务/)
  await f.model.changeStatus(f.t,f.c,'doing')
  cols.find((v:any)=>v.key.id==='kind').values[0].mSelect=[{content:'软依赖'}]
  await f.model.refresh()
  await f.model.changeStatus(f.t,f.b,'doing')
  assert.deepEqual(f.ops.map(o=>o.rowID),[f.records.get(f.c),f.records.get(f.b)])
})
