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
const schema = () => ({ docID: 'doc', tasks: { avID: 'av', blockID: 'block', status: 'status', effective: 'tree', document: 'document', explicit: 'explicit' }, taskFields: { importance: 'importance', scheduled: 'scheduled', due: 'due', duration: 'duration', execution: 'execution', blockers: 'blockers', urgency: 'urgency', composite: 'composite', board: 'board' } })
function mock(interruptSort = true) {
  let saved: any, failSort = interruptSort
  const views: any[] = [{ id: 'table', name: '任务清单', type: 'table' }]
  const baseKeys = ['tree', 'importance', 'due', 'duration']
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
        if (args.action === 'view_sorts_set' && failSort) { failSort = false; return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { isError: true, content: [{ type: 'text', text: 'interrupted' }] } }), { headers }) }
        if (args.action === 'view_group_set') view.group = args.group
        if (args.action === 'view_filters_set') view.filters = args.filters
        if (args.action === 'view_sorts_set') view.sorts = args.sorts
        response = { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify({ data: { revision: 'rev', group: view.group, filters: view.filters, sorts: view.sorts } }) }] } }
      }
    } else if (path.endsWith('/attr/setBlockAttrs')) saved = JSON.parse(body.attrs['custom-tasktree-databases'])
    else if (path.endsWith('/attr/getBlockAttrs')) response.data = { 'custom-sy-av-view': 'table' }
    else if (path.endsWith('/av/getAttributeView')) response.data = { av: { keyValues: [{ key: { id: 'scheduled', type: 'date' } }], views: structuredClone(views) } }
    else if (path.endsWith('/transactions')) for (const op of body.transactions[0].doOperations) {
      if (op.action === 'addAttrViewView') views.push({ id: op.id, name: op.name, type: op.layout, group: op.layout === 'kanban' ? { field: 'status' } : undefined, kanban: op.layout === 'kanban' ? { fields: ['document', 'explicit', 'execution', 'blockers', 'urgency', 'composite', 'board'].map(id => ({ id, hidden: false })) } : undefined, list: op.layout === 'list' ? { columns: baseKeys.map(id => ({ id, hidden: true })) } : undefined, calendar: op.layout === 'calendar' ? { columns: [{ id: 'due', hidden: true }], settings: { dateKeyID: 'scheduled', weekStart: 1 } } : undefined })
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
  assert.equal(fixture.views.length, 4)
  assert.ok(Object.values(resumed.defaultViews).every((view: any) => view.done))
  const board = fixture.views.find(view => view.id === resumed.defaultViews.board.id)
  board.name = '自定义看板'
  const deleted = resumed.defaultViews.list.id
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
  assert.deepEqual(result.defaultViews.board, { id: legacy.id, done: true })
  assert.deepEqual(fixture.views.find(view => view.id === legacy.id), legacy)
  assert.equal(fixture.views.length, 4)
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
  assert.equal(result.defaultViews.calendar.done, true)
  assert.equal(result.defaultViews.board.done, false)
  assert.equal(result.defaultViews.list.done, false)
  assert.deepEqual(fixture.views.slice(1,4), ambiguous)
  await initializeDefaultViews(result)
  assert.equal(fixture.views.length, 5)
})

test('a view deleted after interrupted setup is not recreated', async () => {
  const fixture = mock()
  await assert.rejects(initializeDefaultViews(schema()), /interrupted/)
  const removed = fixture.saved.defaultViews.list.id
  assert.equal(fixture.saved.defaultViews.list.created, true)
  fixture.views.splice(fixture.views.findIndex(view => view.id === removed), 1)
  const result = await initializeDefaultViews(fixture.saved)
  assert.equal(result.defaultViews.list.done, true)
  assert.equal(fixture.views.some(view => view.id === removed), false)
})
