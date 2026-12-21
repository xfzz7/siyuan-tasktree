import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = await mkdtemp(join(tmpdir(), 'tt-views-'))
after(() => rm(dir, { recursive: true, force: true }))
await build({ entryPoints: ['src/native-views.ts'], outfile: join(dir, 'views.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' })
const { initializeDefaultViews } = await import(pathToFileURL(join(dir, 'views.mjs')).href)
const schema = () => ({
  docID: 'doc',
  tasks: { avID: 'source', blockID: 'source-block' },
  defaultViews: { board: { id: 'legacy', done: true } },
  calculation: {
    avID: 'calc', blockID: 'calc-block',
    fields: {
      document: 'document', explicit: 'explicit', effective: 'tree', link: 'link', status: 'status', manual: 'manual',
      importance: 'importance', scheduled: 'scheduled', due: 'due', duration: 'duration', execution: 'execution',
      blockers: 'blockers', urgency: 'urgency', composite: 'composite', board: 'board', priority: 'priority', urgent: 'urgent',
    },
  },
})
function mock(interruptSort = true) {
  let saved: any = schema(), failSort = interruptSort
  const views: any[] = [{ id: 'table', name: '任务清单', type: 'table' }]
  const baseKeys = Object.values(schema().calculation.fields)
  globalThis.fetch = async (url, init) => {
    if (init?.method === 'DELETE') return new Response(null, { status: 204 })
    const path = String(url), body = JSON.parse(String(init?.body)), headers: Record<string, string> = { 'Content-Type': 'application/json' }
    let response: any = { code: 0, data: null }
    if (path === '/mcp') {
      headers['Mcp-Session-Id'] = 'session'
      if (body.method === 'initialize') response = { jsonrpc: '2.0', id: body.id, result: {} }
      else if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
      else {
        const args = body.params.arguments, view = views.find(v => v.id === args.viewID)
        assert.equal(args.id, 'calc')
        if (args.action === 'view_sorts_set' && failSort) { failSort = false; return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { isError: true, content: [{ type: 'text', text: 'interrupted' }] } }), { headers }) }
        if (args.action === 'view_group_set') view.group = args.group
        if (args.action === 'view_filters_set') view.filters = args.filters
        if (args.action === 'view_sorts_set') view.sorts = args.sorts
        response = { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify({ data: { revision: 'rev', group: view.group, filters: view.filters, sorts: view.sorts } }) }] } }
      }
    } else if (path.endsWith('/attr/setBlockAttrs')) saved = JSON.parse(body.attrs['custom-tasktree-databases'])
    else if (path.endsWith('/attr/getBlockAttrs')) response.data = { 'custom-sy-av-view': 'table', 'custom-tasktree-databases': JSON.stringify(saved) }
    else if (path.endsWith('/av/getAttributeView')) response.data = { av: { keyValues: [{ key: { id: 'scheduled', type: 'date' } }], views: structuredClone(views) } }
    else if (path.endsWith('/transactions')) for (const op of body.transactions[0].doOperations) {
      if (op.action !== 'setAttrs') assert.equal(op.avID, 'calc')
      if (op.action === 'addAttrViewView') views.push({ id: op.id, name: op.name, type: op.layout, group: op.layout === 'kanban' ? { field: 'status' } : undefined, kanban: op.layout === 'kanban' ? { fields: baseKeys.map(id => ({ id, hidden: false })) } : undefined, list: op.layout === 'list' ? { columns: baseKeys.map(id => ({ id, hidden: true })) } : undefined, calendar: op.layout === 'calendar' ? { columns: baseKeys.map(id => ({ id, hidden: true })), settings: { dateKeyID: 'scheduled', weekStart: 1 } } : undefined })
      if (op.action === 'setAttrViewCalendar') views.find(v => v.id === op.viewID).calendar.settings = op.data
      if (op.action === 'setAttrs') saved = JSON.parse(JSON.parse(op.data)['custom-tasktree-databases'])
      if (op.action === 'setAttrViewColHidden') { const v = views.find(v => v.id === op.viewID); (v.list?.columns ?? v.calendar?.columns ?? v.kanban?.fields).find((c: any) => c.id === op.id).hidden = op.data }
    }
    return new Response(JSON.stringify(response), { headers })
  }
  return { views, get saved() { return saved } }
}

test('interrupted setup resumes without duplicates; completed views respect deletion and edits', async () => {
  const fixture = mock()
  await assert.rejects(initializeDefaultViews(schema()), /interrupted/)
  assert.equal(fixture.views.length, 3)
  const resumed = await initializeDefaultViews(fixture.saved)
  assert.equal(fixture.views.length, 9)
  assert.ok(Object.values(resumed.calculation.views).every((view: any) => view.done))
  const board = fixture.views.find(view => view.id === resumed.calculation.views.board.id)
  board.name = '自定义看板'
  const deleted = resumed.calculation.views.list.id
  fixture.views.splice(fixture.views.findIndex(view => view.id === deleted), 1)
  await initializeDefaultViews(resumed)
  assert.equal(fixture.views.some(view => view.id === deleted), false)
  assert.equal(board.name, '自定义看板')
})

test('reuse an old same-name board without changing any view configuration', async () => {
  const fixture = mock(false)
  const legacy = { id: 'legacy-board', name: '执行看板', type: 'kanban', group: { field: 'custom' },
    kanban: { fields: [{ id: 'status', hidden: false }] }, sorts: [{ column: 'importance', order: 'DESC' }] }
  fixture.views.push(structuredClone(legacy))
  const result = await initializeDefaultViews(schema())
  assert.deepEqual(result.calculation.views.board, { id: legacy.id, done: true })
  assert.deepEqual(fixture.views.find(view => view.id === legacy.id), legacy)
  assert.equal(fixture.views.length, 9)
  await initializeDefaultViews(result)
  assert.deepEqual(fixture.views.find(view => view.id === legacy.id), legacy)
})

test('an incompatible or ambiguous name does not block other defaults or create duplicates', async () => {
  const fixture = mock(false)
  const ambiguous = [
    { id: 'wrong-board', name: '执行看板', type: 'table' },
    { id: 'list-one', name: '下一步行动', type: 'list' },
    { id: 'list-two', name: '下一步行动', type: 'list' },
  ]
  fixture.views.push(...structuredClone(ambiguous))
  const result = await initializeDefaultViews(schema())
  assert.equal(result.calculation.views.calendar.done, true)
  assert.equal(result.calculation.views.board.done, false)
  assert.equal(result.calculation.views.list.done, false)
  assert.deepEqual(fixture.views.slice(1,4), ambiguous)
  await initializeDefaultViews(result)
  assert.equal(fixture.views.length, 10)
})

test('a view deleted after interrupted setup is not recreated', async () => {
  const fixture = mock()
  await assert.rejects(initializeDefaultViews(schema()), /interrupted/)
  const removed = fixture.saved.calculation.views.list.id
  assert.equal(fixture.saved.calculation.views.list.created, true)
  fixture.views.splice(fixture.views.findIndex(view => view.id === removed), 1)
  const result = await initializeDefaultViews(fixture.saved)
  assert.equal(result.calculation.views.list.done, true)
  assert.equal(fixture.views.some(view => view.id === removed), false)
})

test('all derived views target ordinary calculation fields and preserve source metadata', async () => {
  const fixture = mock(false)
  const result = await initializeDefaultViews(schema())
  assert.deepEqual(result.defaultViews, schema().defaultViews)
  const view = (key: string) => fixture.views.find(v => v.id === result.calculation.views[key].id)
  assert.equal(view('board').group.field, 'board')
  assert.equal(view('project').group.field, 'tree')
  assert.equal(view('priority').sorts[0].column, 'priority')
  assert.equal(view('priority').sorts[0].order, 'DESC')
  assert.equal(view('blocked').filters[0].column, 'execution')
  assert.equal(view('blocked').filters[0].value.mSelect[0].content, '被阻塞')
  assert.equal(view('urgent').filters[0].column, 'urgent')
  assert.equal(view('urgent').filters[0].value.checkbox.checked, true)
  assert.equal(view('urgent').filters[1].operator, '!=')
  assert.equal(view('urgent').filters[1].value.mSelect[0].content, '不适用')
  assert.equal(view('completed').filters[0].column, 'status')
  assert.equal(view('completed').filters[0].value.mSelect[0].content, '已完成')
  assert.equal(view('calendar').calendar.settings.dateKeyID, 'scheduled')
  assert.equal(view('list').list.columns.find((c: any) => c.id === 'link').hidden, false)
  assert.equal(view('board').kanban.fields.find((c: any) => c.id === 'link').hidden, false)
})

test('retry respects filters and sorting changed by users during setup', async () => {
  const fixture = mock()
  await assert.rejects(initializeDefaultViews(schema()), /interrupted/)
  const list = fixture.views.find(v => v.id === fixture.saved.calculation.views.list.id)
  list.sorts = [{ column: 'duration', order: 'ASC' }]
  list.filters = [{ column: 'importance', operator: '=' }]
  const saved = structuredClone(list)
  await initializeDefaultViews(fixture.saved)
  assert.deepEqual(list, saved)
})

test('concurrent schema replacement stops setup before creating a view', async () => {
  const fixture = mock(false)
  fixture.saved.calculation.avID = 'other'
  await assert.rejects(initializeDefaultViews(schema()), /配置发生变化/)
  assert.equal(fixture.views.length, 1)
  assert.equal(fixture.saved.calculation.avID, 'other')
})

test('whole-file rebuild can replace a dangling carrier view ID', async () => {
  const fixture = mock(false)
  fixture.views[0].id = 'replacement'
  const input = { ...schema(), v3Pending: 'rebuild' }
  Object.assign(fixture.saved, input)
  const result = await initializeDefaultViews(input)
  assert.equal(result.calculation.views.board.done, true)
  assert.equal(fixture.views.length, 9)
})
