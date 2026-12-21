import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { dependenciesFor, withSubtasks } from '../src/graph.ts'
const dir = await mkdtemp(join(tmpdir(), 'tasktree-edge-'))
after(() => rm(dir, { recursive: true, force: true }))
await build({ entryPoints: ['src/av-workspace.ts'], outfile: join(dir, 'av.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' })
const { readWorkspace } = await import(pathToFileURL(join(dir, 'av.mjs')).href)
const docA = '20261209000000-aaaaaaa', docB = '20261209000000-bbbbbbb'
const rowA = '20261209000000-ccccccc', rowB = '20261209000000-ddddddd', treeID = '20261209000000-eeeeeee', edgeID = '20261209000000-fffffff'
const schema = { tasks: { document:'doc',status:'status',explicit:'explicit',effective:'effective' }, trees: { legacyID:'legacy' }, edges: { tree:'tree',source:'source',target:'target',kind:'kind',origin:'origin' }, edgeDocuments: {source:'sourceDoc', target:'targetDoc'} }
const field = (id: string, type: string, values: any[]) => ({key:{id,type},values})
const cell = (blockID: string, value: any) => ({blockID,...value})
function fixture(source: string[], target: string[], sourceDoc: string, kind = '硬依赖') {
  return {
    trees: {keyValues:[field('primary','block',[cell(treeID,{type:'block',block:{content:'Tree'}})])]},
    tasks: {keyValues:[field('primary','block',[cell(rowA,{type:'block',block:{id:docA,content:'A'}}),cell(rowB,{type:'block',block:{id:docB,content:'B'}})]),field('explicit','relation',[cell(rowA,{relation:{blockIDs:[treeID]}}),cell(rowB,{relation:{blockIDs:[treeID]}})])]},
    edges: {keyValues:[field('primary','block',[cell(edgeID,{type:'block',block:{content:'edge'}})]),field('tree','relation',[cell(edgeID,{relation:{blockIDs:[treeID]}})]),field('source','relation',[cell(edgeID,{relation:{blockIDs:source}})]),field('target','relation',[cell(edgeID,{relation:{blockIDs:target}})]),field('kind','select',[cell(edgeID,{mSelect:[{content:kind}]})]),field('sourceDoc','text',[cell(edgeID,{text:{content:sourceDoc}})]),field('targetDoc','text',[cell(edgeID,{text:{content:docB}})])]},
  }
}
const docs = [{id:docA,title:'A',path:'A',status:'todo' as const},{id:docB,title:'B',path:'B',status:'todo' as const}]
test('cleared native relation remains orphaned and blocks its known target', () => {
  const state = readWorkspace(schema, fixture([], [rowB], docA), {})
  assert.equal(state.orphanEdges.length, 1)
  const graph = withSubtasks(state.workspace.trees[0], docs)
  assert.equal(dependenciesFor(graph, docB, Object.fromEntries(docs.map(d=>[d.id,d]))).hard.length, 1)
  assert.equal(dependenciesFor(graph, docA, Object.fromEntries(docs.map(d=>[d.id,d]))).hard.length, 0)
})
test('conflicting auxiliary identity is retained and cannot erase a hard constraint', () => {
  const state = readWorkspace(schema, fixture([rowA], [rowB], docB), {})
  assert.equal(state.orphanEdges.length, 1)
  assert.equal(state.workspace.trees[0].edges.length, 0)
  assert.equal(state.workspace.trees[0].unresolvedHard[0].target, docB)
})
test('an unknown target conservatively constrains all members; soft orphan does not', () => {
  const hard = readWorkspace(schema, fixture([rowA], [], docA), {})
  assert.equal(hard.workspace.trees[0].unresolvedHard[0].target, undefined)
  const soft = readWorkspace(schema, fixture([], [rowB], docA, '软依赖'), {})
  assert.equal(soft.workspace.trees[0].unresolvedHard, undefined)
})
test('missing or unknown dependency type cannot silently become soft', () => {
  for (const kind of ['', '自定义']) {
    const state = readWorkspace(schema, fixture([rowA], [rowB], docA, kind), {})
    assert.equal(state.orphanEdges.length, 1)
    assert.equal(state.workspace.trees[0].unresolvedHard[0].target, docB)
  }
})

test('unrelated edit never deletes a former automatic member based on stale effective cells', async () => {
  const { planUpdates } = await import(pathToFileURL(join(dir, 'av.mjs')).href)
  const data = fixture([rowA], [rowB], docA)
  data.tasks.keyValues[1].values.pop()
  data.tasks.keyValues.push(field('effective','relation',[cell(rowB,{relation:{blockIDs:[treeID]}})]))
  const before = readWorkspace(schema, data, {})
  const draft = structuredClone(before.workspace)
  draft.trees[0].name = 'Rename'
  const index = new Map(docs.map(doc => [doc.id, doc]))
  const removals = () => planUpdates(schema, before, draft, index, true, false).operations
    .filter((op: { action: string }) => op.action === 'removeAttrViewBlock')
  assert.deepEqual(removals(), [])
  // A real explicit removal must still retire the row and its resolved edge.
  index.set(docB, { ...docs[1], ancestors:[docA] } as typeof docs[number])
  draft.trees[0].excluded = [docB]
  assert.deepEqual(removals().flatMap((op: { srcIDs: string[] }) => op.srcIDs).sort(), [rowB,edgeID].sort())
})

test('unknown status never silently becomes todo and gets overwritten by aggregate sync', () => {
  const data = fixture([rowA],[rowB],docA)
  data.tasks.keyValues.push(field('status','select',[cell(rowA,{mSelect:[{content:'待复核'}]})]))
  assert.throws(() => readWorkspace(schema, data, {}), /状态/)
})

test('new parent of a completed child keeps independent manual intent', async () => {
  const { planUpdates } = await import(pathToFileURL(join(dir, 'av.mjs')).href)
  const data = fixture([rowA],[rowB],docA)
  data.edges.keyValues.forEach(field => { field.values = [] })
  data.tasks.keyValues[0].values.shift()
  data.tasks.keyValues[1].values.shift()
  data.tasks.keyValues.push(field('status','select',[cell(rowB,{mSelect:[{content:'已完成'}]})]))
  const initial = readWorkspace(schema,data,{})
  const draft = structuredClone(initial.workspace)
  draft.trees[0].nodes.push({docId:docA,title:'A',x:10,y:20})
  const index = new Map([[docA,docs[0]],[docB,{...docs[1], ancestors:[docA]}]])
  const writes = planUpdates(schema,initial,draft,index,true,false).operations
    .filter((op:{keyID:string}) => op.keyID === 'status')
  assert.equal(writes.length,1)
  assert.equal(writes[0].data.mSelect[0].content,'待办')
})

const v3 = { ...schema, nativeStorage: 3, edgeTreeID: 'treeID' }
function independentEdge() {
  const data = fixture([], [], docA)
  data.edges.keyValues[1].values = []
  data.edges.keyValues.push(field('treeID', 'text', [cell(edgeID, { text: { content: treeID } })]))
  return data
}
test('V3 background planning emits no source writes even for incomplete rows', async () => {
  const { planUpdates } = await import(pathToFileURL(join(dir, 'av.mjs')).href)
  const data = independentEdge()
  const before = readWorkspace(v3, data, {})
  assert.deepEqual(planUpdates(v3, before, before.workspace, new Map(docs.map(d => [d.id,d])), false, false).operations, [])
})
test('V3 keeps document identities when relations and a task row are absent', async () => {
  const { planUpdates } = await import(pathToFileURL(join(dir, 'av.mjs')).href)
  const data = independentEdge()
  data.tasks.keyValues[0].values.shift()
  const before = readWorkspace(v3, data, {})
  assert.deepEqual(before.workspace.trees[0].edges, [{ source:docA, target:docB, kind:'hard' }])
  const draft = structuredClone(before.workspace)
  draft.trees[0].name = 'Rename'
  const ops = planUpdates(v3, before, draft, new Map(docs.map(d => [d.id,d])), true, false).operations
  assert.ok(ops.every((op:any) => op.action === 'updateAttrViewCell' && op.rowID === treeID))
})
test('V3 adding a parent leaves automatic children in the projection only', async () => {
  const { planUpdates } = await import(pathToFileURL(join(dir, 'av.mjs')).href)
  const data = independentEdge()
  data.tasks.keyValues.forEach(f => { f.values = [] })
  data.edges.keyValues.forEach(f => { f.values = [] })
  const before = readWorkspace(v3, data, {})
  const draft = structuredClone(before.workspace)
  draft.trees[0].nodes.push({docId:docA,title:'A',x:0,y:0})
  const index = new Map([[docA,docs[0]],[docB,{ ...docs[1], ancestors:[docA] }]])
  const ops = planUpdates(v3, before, draft, index, true, false).operations
  assert.deepEqual(ops.flatMap((op:any) => op.srcs?.map((s:any) => s.id) ?? []), [docA])
})

test('V3 missing source cannot unblock a hard successor or enroll a document', () => {
  const data = independentEdge()
  data.tasks.keyValues[0].values.shift()
  const state = readWorkspace(v3, data, {})
  const graph = withSubtasks(state.workspace.trees[0], docs.slice(1))
  assert.deepEqual(graph.nodes.map(n => n.docId), [docB])
  assert.equal(dependenciesFor(graph, docB, { [docB]: docs[1] }).hard.length, 1)
})
test('V3 final removal cannot delete a dormant edge in another tree', async () => {
  const { planUpdates } = await import(pathToFileURL(join(dir, 'av.mjs')).href)
  const data = independentEdge()
  const otherID = '20261209000000-ggggggg'
  data.trees.keyValues[0].values.push(cell(otherID,{type:'block',block:{content:'other'}}))
  data.edges.keyValues.at(-1)!.values[0].text.content = otherID
  const before = readWorkspace(v3, data, {})
  const draft = structuredClone(before.workspace)
  draft.trees[0].nodes.shift()
  const ops = planUpdates(v3,before,draft,new Map(docs.map(d => [d.id,d])),true,false).operations
  assert.deepEqual(ops.flatMap((op:any) => op.srcIDs ?? []), [rowA])
})
test('legacy import retains automatic endpoints and their manual state without explicit enrollment', async () => {
  const { planUpdates } = await import(pathToFileURL(join(dir, 'av.mjs')).href)
  const data = independentEdge()
  data.tasks.keyValues.forEach(f => { f.values = [] })
  data.edges.keyValues.forEach(f => { f.values = [] })
  const before = readWorkspace(schema, data, {})
  const draft = structuredClone(before.workspace)
  draft.trees[0].nodes.push({docId:docA,title:'A',x:0,y:0})
  draft.trees[0].edges.push({source:docB,target:docA,kind:'soft'})
  const index = new Map([[docA,docs[0]],[docB,{ ...docs[1], status:'doing', ancestors:[docA] }]])
  const ops = planUpdates(schema, before, draft, index, true, true).operations
  assert.equal(ops.filter((op:any) => op.keyID === 'explicit').length, 1)
  assert.ok(ops.some((op:any) => op.keyID === 'status' && op.data.mSelect[0].content === '进行中'))
})
