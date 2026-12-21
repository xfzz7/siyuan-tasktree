import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = await mkdtemp(join(tmpdir(), 'tt-source-views-'))
after(() => rm(dir, { recursive: true, force: true }))
await build({ entryPoints: ['src/v3-source-views.ts'], outfile: join(dir, 'views.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' })
const { maintainSourceViews } = await import(pathToFileURL(join(dir, 'views.mjs')).href)

const attr = 'custom-tasktree-databases'
const frozen = ['document', 'effective', 'execution', 'blockers', 'urgency', 'composite', 'board']
const current = ['key', 'status', 'explicit', 'importance', 'scheduled', 'due', 'duration', 'custom']
const all = [...current, ...frozen]

function fixture() {
  let saved: any = {
    nativeStorage: 3,
    docID: 'doc',
    tasks: { avID: 'tasks', blockID: 'task-block', document: 'document', effective: 'effective', explicit: 'explicit', status: 'status' },
    taskFields: { importance: 'importance', scheduled: 'scheduled', due: 'due', duration: 'duration',
      execution: 'execution', blockers: 'blockers', urgency: 'urgency', composite: 'composite', board: 'board' },
    defaultViews: { board: { id: 'old-board', done: true, created: true }, calendar: { id: 'old-calendar', done: true },
      list: { id: 'old-list', done: true } },
  }
  const view = (id: string, name: string, type: string, extra?: object) =>
    ({ id, name, type, pageSize: 50, ...extra })
  const original = [
    view('custom-view', '人工任务管理', 'table', { table: { columns: [{ id: 'custom', width: '143px' }] } }),
    view('old-board', '执行看板', 'kanban', { kanban: { fields: [{ id: 'board', hidden: false }] }, group: { field: 'custom' } }),
    view('old-list', '下一步行动', 'list', { sorts: [{ column: 'scheduled', order: 'ASC' }] }),
    view('old-calendar', '任务计划', 'calendar', { calendar: { settings: { dateKeyID: 'scheduled', weekStart: 2 } } }),
  ]
  const database: any = { id: 'tasks', name: 'TaskTree 任务总库', views: structuredClone(original),
    keyValues: all.map(id => ({ key: { id, name: id === 'custom' ? '全局可执行性（TaskTree）' : id, type: id === 'key' ? 'block' : 'text' },
      values: [{ type: 'text', blockID: 'synthetic-task', text: { content: id + ' value' } }] })) }
  const checks = { fragment: false, mutateRow: false, writes: 0, selected: 'custom-view' }
  globalThis.fetch = async (url, init) => {
    const path = String(url), body = JSON.parse(String(init?.body))
    let data: any = null
    if (path.endsWith('/attr/getBlockAttrs')) data = body.id === 'doc' ? { [attr]: JSON.stringify(saved) } : { 'custom-sy-av-view': checks.selected }
    else if (path.endsWith('/attr/setBlockAttrs')) { assert.equal(body.id, 'doc'); saved = JSON.parse(body.attrs[attr]); checks.writes++ }
    else if (path.endsWith('/av/getAttributeView')) { assert.equal(body.id, 'tasks'); data = { av: database } }
    else if (path.endsWith('/transactions')) {
      checks.writes++
      for (const op of body.transactions[0].doOperations) {
        assert.equal(op.avID, 'tasks')
        assert.equal(op.blockID, 'task-block')
        if (op.action === 'addAttrViewView') {
          checks.selected = op.id
          database.views.push(view(op.id, op.name, op.layout, { table: { columns: all.map(id => ({ id })) } }))
        } else if (op.action === 'setAttrViewColHidden') {
          if (checks.fragment && op.id === 'effective') continue
          database.views.find((v: any) => v.id === op.viewID).table.columns.find((c: any) => c.id === op.id).hidden = op.data
        } else if (op.action === 'setAttrViewBlockView') checks.selected = op.id
        else assert.fail('unexpected write: ' + op.action)
      }
      if (checks.mutateRow) database.keyValues[0].values[0].text.content = 'concurrent user edit'
    } else assert.ok(path.endsWith('/sqlite/flushTransaction') || path.endsWith('/notification/pushMsg'), path)
    return new Response(JSON.stringify({ code: 0, data }), { headers: { 'Content-Type': 'application/json' } })
  }
  return { get saved() { return saved }, checks, database, original }
}

test('explicit upgrade adds a dedicated editing view without changing any existing data, view or same-name user column', async () => {
  const f = fixture()
  const beforeColumns = structuredClone(f.database.keyValues)
  const after = await maintainSourceViews(f.saved)
  assert.deepEqual(f.database.keyValues, beforeColumns)
  assert.deepEqual(f.database.views.slice(0, 4), f.original)
  assert.equal(after.sourcePresentation.done, true)
  const editor = f.database.views[4]
  assert.equal(editor.id, after.sourcePresentation.editorID)
  assert.equal(f.checks.selected, editor.id)
  assert.match(editor.name, /^人工任务管理（V3 /)
  assert.deepEqual(editor.table.columns.filter((c: any) => c.hidden).map((c: any) => c.id), frozen)
  assert.deepEqual(editor.table.columns.filter((c: any) => !c.hidden).map((c: any) => c.id), current)
  // A later maintenance does not recreate a deleted view or reset selection.
  f.database.views.pop()
  f.checks.selected = 'old-calendar'
  const { writes } = f.checks
  await maintainSourceViews(f.saved)
  assert.equal(f.checks.writes, writes)
  assert.equal(f.checks.selected, 'old-calendar')
  assert.deepEqual(f.database.views, f.original)
})

test('a partially applied native transaction retries by view ID; unrelated edit and active view survive', async () => {
  const f = fixture()
  f.checks.fragment = true
  await assert.rejects(maintainSourceViews(f.saved), /回读失败/)
  const id = f.saved.sourcePresentation.editorID
  const editor = f.database.views.find((v: any) => v.id === id)
  assert.equal(f.saved.sourcePresentation.done, false)
  f.checks.fragment = false
  f.checks.selected = 'custom-view'
  editor.name = '我的人工编辑'
  editor.table.columns[0].width = '320px'
  await maintainSourceViews(f.saved)
  assert.equal(f.saved.sourcePresentation.editorID, id)
  assert.equal(f.database.views.length, 5)
  assert.equal(f.saved.sourcePresentation.done, true)
  assert.equal(editor.name, '我的人工编辑')
  assert.equal(editor.table.columns[0].width, '320px')
  assert.equal(f.checks.selected, 'custom-view')
  assert.deepEqual(f.database.views.slice(0, 4), f.original)
})

test('clean initial V3 schema does not create another view or edit the default', async () => {
  const f = fixture()
  await maintainSourceViews({ ...f.saved, sourceProfile: 'clean' })
  assert.equal(f.checks.writes, 0)
  assert.deepEqual(f.database.views, f.original)
})

test('concurrent changes to authoritative data stop readback completion; no restoration is attempted', async () => {
  const f = fixture()
  f.checks.mutateRow = true
  await assert.rejects(maintainSourceViews(f.saved), /回读失败/)
  assert.equal(f.saved.sourcePresentation.done, false)
  assert.equal(f.database.keyValues[0].values[0].text.content, 'concurrent user edit')
  assert.deepEqual(f.database.views.slice(0, 4), f.original)
})
