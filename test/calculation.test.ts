import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'
import { aggregateTasks, withSubtasks } from '../src/graph.ts'
import type { TaskDocument, TaskTree } from '../src/graph.ts'
import type { Cell, Database, Operation } from '../src/av.ts'

const bundle = await build({ entryPoints: ['src/calculation.ts'], bundle: true, platform: 'node', format: 'esm', write: false })
const { calcSpecs, planCalculation } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const fields = Object.fromEntries(Object.keys(calcSpecs).map(key => [key, key]))
const ref = { avID: 'calc', blockID: 'carrier', fields }
const A = '20260101000000-aaaaaaa', B = '20260101000000-bbbbbbb'
const start = Date.UTC(2026, 0, 1)
const hour = 3600000
const a: TaskDocument = { id: A, title: 'A', path: '/A', status: 'todo' }
const b: TaskDocument = { id: B, title: 'B', path: '/B', status: 'todo', attributes: { importance: '高', duration: 0, due: { timestamp: start + 25 * hour, hasTime: true } } }
function graph(docs: TaskDocument[]): TaskTree {
  return withSubtasks({ id: 't', name: '工作', nodes: docs.map(doc => ({ docId: doc.id, title: doc.title, x: 0, y: 0 })),
    edges: docs.length === 2 ? [{ source: A, target: B, kind: 'hard' }] : [] }, docs)
}

function fixture() {
  const db: Database = { name: '计算库', views: [], keyValues: Object.entries({ primary: { type: 'block' }, ...calcSpecs }).map(([id, spec]: any) =>
    ({ key: { id, name: id, type: spec.type }, values: [] })) }
  const values = (key: string) => db.keyValues.find(field => field.key.id === key)!.values!
  const cell = (key: string, doc: string) => values(key).find(value => value.blockID === values('document').find(item => item.text?.content === doc)?.blockID)
  function plan(docs: TaskDocument[], trees = [graph(docs)], now = start): Operation[] {
    const documents = Object.fromEntries(docs.map(doc => [doc.id, doc]))
    return planCalculation(ref, db, trees, documents, aggregateTasks(documents, trees), now)
  }
  function apply(ops: Operation[]) {
    for (const op of ops) {
      assert.equal(op.avID, 'calc')
      assert.equal(op.blockID, 'carrier')
      if (op.action === 'insertAttrViewBlock') for (const item of op.srcs as any[]) {
        assert.equal(item.isDetached, true)
        assert.ok(![A, B].includes(item.id))
        values('primary').push({ blockID: item.itemID, type: 'block', isDetached: true, block: { content: item.content } })
      } else if (op.action === 'updateAttrViewCell') {
        const column = values(String(op.keyID))
        const old = column.findIndex(cell => cell.blockID === op.rowID)
        column[old < 0 ? column.length : old] = { ...(op.data as Cell), blockID: String(op.rowID) }
      } else if (op.action === 'removeAttrViewBlock') {
        for (const field of db.keyValues) field.values = field.values!.filter(cell => !(op.srcIDs as string[]).includes(cell.blockID!))
      } else assert.fail(op.action)
    }
  }
  return { db, values, cell, plan, apply }
}

test('stale client crossing urgency threshold only sends derived deltas; conflicting projection is rebuilt from synced A → B', () => {
  const { cell, plan, apply } = fixture()
  const pc = [a, b], phone = [b]
  const source = structuredClone(pc)
  apply(plan(phone))
  assert.equal(cell('urgency', B)?.mSelect?.[0].content, '临近')
  const delta = plan(phone, undefined, start + hour)
  assert.deepEqual(delta.map(op => op.keyID).sort(), ['urgency', 'urgent'])
  apply(delta)
  assert.equal(cell('urgent', B)?.checkbox?.checked, true)
  const repair = plan(pc, undefined, start + hour)
  apply(repair)
  assert.equal(cell('execution', B)?.mSelect?.[0].content, '被阻塞')
  assert.equal(cell('blockers', B)?.text?.content, '工作：A')
  assert.equal(cell('link', A)?.url?.content, 'siyuan://blocks/' + A)
  assert.ok(cell('priority', A)!.number!.content > 85)
  assert.equal(cell('duration', B)?.number?.content, 0)
  assert.deepEqual(plan(pc, undefined, start + hour), [])
  assert.deepEqual(pc, source)
})

test('automatic member and aggregate state do not overwrite manual intent, shared documents have one row', () => {
  const { cell, plan, apply, values } = fixture()
  const parent = { ...a, status: 'archived' as const }
  const child: TaskDocument = { ...b, ancestors: [A], status: 'doing' }
  const project = withSubtasks(graph([parent]), [parent, child])
  const other = { ...graph([child]), id: 's', name: '学习' }
  apply(plan([parent, child], [project, other]))
  assert.equal(values('primary').length, 2)
  assert.equal(cell('manual', A)?.mSelect?.[0].content, '已归档')
  assert.equal(cell('status', A)?.mSelect?.[0].content, '进行中')
  assert.equal(cell('explicit', B)?.text?.content, '学习')
  assert.deepEqual(cell('effective', B)?.mSelect?.map(x => x.content).sort(), ['学习', '工作'])
  assert.deepEqual(plan([parent, child], [other, project]), [])
  child.status = 'done'
  apply(plan([parent, child], [project, other]))
  assert.equal(cell('status', A)?.mSelect?.[0].content, '已归档')
})

test('repair detached duplicates and stale rows without touching view configuration or source documents', () => {
  const { db, cell, plan, apply, values } = fixture()
  apply(plan([a, b]))
  values('primary').push({ blockID: 'duplicate', type: 'block', block: { content: 'B' }, isDetached: true })
  values('document').push({ blockID: 'duplicate', type: 'text', text: { content: B } })
  db.views.push({ name: '我的视图', id: 'mine', pageSize: 5 })
  cell('primary', B)!.block!.content = 'changed'
  apply(plan([b]))
  assert.equal(values('primary').length, 1)
  assert.equal(cell('primary', B)?.block?.content, 'B')
  assert.deepEqual(plan([b]), [])
  apply(plan([]))
  assert.equal(values('primary').length, 0)
  assert.equal(db.views[0].name, '我的视图')
})

test('stop before planning on a bound primary, relation column or missing input', () => {
  const { db, plan, apply, values } = fixture()
  apply(plan([a]))
  assert.throws(() => plan([], [graph([a])]))
  values('primary')[0].isDetached = false
  assert.throws(() => plan([]))
  values('primary')[0].isDetached = true
  Object.assign(db, { automations: { rules: [{ id: 'cross-db' }] } })
  assert.throws(() => plan([]))
  Object.assign(db, { automations: { rules: [] } })
  assert.deepEqual(plan([a]), [])
  values('document')[0].block = { id: A }
  assert.throws(() => plan([]))
  delete values('document')[0].block
  db.keyValues.push({ key: { id: 'bad', name: 'bad', type: 'relation' } })
  assert.throws(() => plan([]))
})

test('cross-tree cycles clear misleading scores and preserve hard blockers and distinct project labels', () => {
  const { cell, plan, apply } = fixture()
  const docs = [a, b]
  apply(plan(docs))
  const trees = [graph(docs), { ...graph(docs), id: 's', edges: [{ source: B, target: A, kind: 'hard' as const }] }]
  apply(plan(docs, trees))
  for (const id of [A, B]) {
    assert.equal(cell('execution', id)?.mSelect?.[0].content, '被阻塞')
    assert.equal(cell('priority', id)?.number?.isNotEmpty, false)
    assert.equal(new Set(cell('effective', id)?.mSelect?.map(item => item.content)).size, 2)
  }
  assert.deepEqual(plan(docs, trees), [])
})

test('automatic reconciliation must not erase custom per-row data while retiring an obsolete row', () => {
  const { db, plan, apply, cell } = fixture()
  apply(plan([a, b]))
  const rowID = cell('primary', A)!.blockID
  const notes = { key: { id: 'custom-notes', name: '我的备注', type: 'text' },
    values: [{ blockID: rowID, type: 'text', text: { content: '不能重算的手写备注' } }] }
  db.keyValues.push(notes)
  const view = { name: '我的视图', id: 'mine', pageSize: 5 }
  db.views.push(view)
  assert.deepEqual(plan([a, b]), [], 'unrelated custom data does not stop a clean refresh')
  assert.throws(() => plan([b]), /自定义/)
  assert.equal(cell('primary', A)?.blockID, rowID)
  assert.deepEqual(notes.values[0].text, { content: '不能重算的手写备注' })
  assert.deepEqual(db.views, [view])
  notes.values.length = 0
  apply(plan([b]))
  assert.deepEqual(plan([b]), [])
  assert.deepEqual(db.views, [view])
})

test('partial index preserves an unseen row and custom values while recalculating a healthy task', () => {
  const { db, cell, apply, plan }=fixture()
  apply(plan([a,b]))
  const before=structuredClone(cell('document',A))
  const rowID=before!.blockID
  db.keyValues.push({key:{id:'notes',type:'text',name:'User notes'},values:[{type:'text',blockID:rowID,text:{content:'keep'}}]})
  const missing: TaskDocument={...a,missing:true}
  const docs={ [A]:missing,[B]:{...b,status:'doing' as const} }
  const tree=graph([missing,b])
  const changes=planCalculation(ref,db,[tree],docs,aggregateTasks(docs,[tree]),start,true)
  assert.ok(changes.some((op:Operation)=>op.keyID==='manual'))
  assert.ok(!changes.some((op:Operation)=>op.rowID===rowID || op.action==='removeAttrViewBlock'))
  apply(changes)
  assert.deepEqual(cell('document',A),before)
  assert.equal(cell('notes',A)?.text?.content,'keep')
})

test('unknown future address in a V3 schema does not grant authority to discard its custom values',()=>{
  const {db,cell,apply,plan}=fixture()
  apply(plan([a]))
  const rowID=cell('document',A)!.blockID
  db.keyValues.push({key:{id:'future',type:'text',name:'Custom'},values:[{type:'text',blockID:rowID,text:{content:'keep'}}]})
  assert.throws(()=>planCalculation({...ref,fields:{...fields,future:'future'}},db,[],{},{},start),/自定义/)
})
