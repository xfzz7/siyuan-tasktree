import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

// This script creates a notebook and modifies database views. Never point it
// at a real workspace: the empty-workspace check is deliberate.
if (process.env.TASKTREE_NATIVE_VIEWS_TEST !== '1' || !process.env.TASKTREE_TEST_ORIGIN) throw Error('Set TASKTREE_NATIVE_VIEWS_TEST=1 and TASKTREE_TEST_ORIGIN to a fresh disposable SiYuan instance.')
const origin = new URL(process.env.TASKTREE_TEST_ORIGIN)
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)) throw Error('Only a local disposable instance is supported.')
const fetch0 = globalThis.fetch
globalThis.fetch = (url, options) => fetch0(new URL(url, origin), options)
async function api(path, data = {}) {
  for (let i = 0; i < 80; i++) {
    const response = await fetch('/api/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
    const result = await response.json()
    if (!result.code) return result.data
    if (result.data?.reason !== 'indexUnavailable') throw Error(path + ': ' + JSON.stringify(result))
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw Error('Index unavailable: ' + path)
}
const notebooks = await api('notebook/lsNotebooks')
assert.equal(notebooks.notebooks.length, 0, 'test requires a fresh workspace')
const directory = await mkdtemp(join(tmpdir(), 'tasktree-native-views-'))
try {
  const bundle = join(directory, 'adapter.mjs')
  await build({ stdin: { contents: "export { avWorkspace } from './src/av-workspace.ts'; export { readTreeDocuments } from './src/siyuan.ts'", resolveDir: resolve('.') }, outfile: bundle, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' })
  const { avWorkspace, readTreeDocuments } = await import(pathToFileURL(bundle).href)
  const storage = avWorkspace('siyuan-tasktree')
  const starter = process.env.TASKTREE_TEST_STARTER
  if (starter) {
    const id = (await api('notebook/createNotebook', { name: '我的笔记本' })).notebook.id
    await api('filetree/createDocWithMd', {
      notebook: id, path: '/全新的开始', markdown: starter === 'edited' ? '用户已经写入内容' : '',
    })
    await api('sqlite/flushTransaction')
  }
  // Startup must leave even a brand-new workspace alone.
  if (starter === 'edited') {
    await assert.rejects(storage.load(), /未找到 TaskTree 工作空间/)
    assert.equal((await api('notebook/lsNotebooks')).notebooks.length, 1, 'do not create a second notebook')
    console.log('PASS do not bootstrap in a nonempty starter notebook')
    process.exitCode = 0
  } else {
    await assert.rejects(storage.load(), /未找到 TaskTree 工作空间/)
    assert.equal((await api('notebook/lsNotebooks')).notebooks.length, starter ? 1 : 0)
    const workspace = await storage.load(true)
    const attrs = await api('attr/getBlockAttrs', { id: storage.dashboardID() })
    const schema = JSON.parse(attrs['custom-tasktree-databases'])
    const { avID, blockID, fields, views } = schema.calculation
    const source = await api('av/getAttributeView', { id: schema.tasks.avID, blockID: schema.tasks.blockID })
    assert.ok(!source.av.views.some(view => view.name === '执行看板'), 'a fresh source AV should only expose editing views')
    const database = () => api('av/getAttributeView', { id: avID, blockID }).then(result => result.av)
    let av = await database()
    assert.ok(av.views.some(view => view.type === 'table'))
    for (const [key, name, type] of [['board', '执行看板', 'kanban'], ['list', '下一步行动', 'list'], ['calendar', '任务计划', 'calendar'],
      ['blocked', '被阻塞任务', 'list'], ['urgent', '紧急任务', 'list'], ['priority', '优先级', 'list'],
      ['completed', '已完成任务', 'list'], ['project', '项目筛选', 'table']]) {
      const view = av.views.find(view => view.id === views[key].id)
      assert.equal(view?.name, name); assert.equal(view?.type, type); assert.equal(views[key].done, true)
    }
    assert.equal(av.views.find(view => view.id === views.board.id).group.field, fields.board)
    assert.equal(av.views.find(view => view.id === views.calendar.id).calendar.settings.dateKeyID, fields.scheduled)
    assert.equal(av.views.find(view => view.id === views.project.id).group.field, fields.effective)
    assert.equal(av.views.find(view => view.id === views.priority.id).sorts[0].column, fields.priority)
    const list = av.views.find(view => view.id === views.list.id)
    assert.equal(list.sorts.length, 3); assert.equal(list.filters[0].filters.length, 2)
    const rendered = await api('av/renderAttributeView', { id: avID, blockID, viewID: list.id, page: 1, pageSize: 50 })
    for (const id of [fields.effective, fields.importance, fields.due, fields.duration, fields.link]) assert.equal(rendered.view.columns.find(column => column.id === id).hidden, false)
    const book = (await api('notebook/createNotebook', { name: 'TaskTree integration fixture' })).notebook.id
    const first = await api('filetree/createDocWithMd', { notebook: book, path: '/A', markdown: 'A' })
    const second = await api('filetree/createDocWithMd', { notebook: book, path: '/B', markdown: 'B' })
    for (let i = 0; i < 80; i++) { if ((await api('query/sql', { stmt: `SELECT id FROM blocks WHERE id IN ('${first}','${second}')` }))?.length === 2) break; await new Promise(resolve => setTimeout(resolve, 100)) }
    workspace.trees.push({ id: '20261208120000-abcdefg', name: 'Test', nodes: [first, second].map(docId => ({ docId, title: docId, x: 0, y: 0 })), edges: [{ source: first, target: second, kind: 'hard' }] })
    let docs = await readTreeDocuments([first, second]); await storage.sync(workspace, docs, true)
    assert.equal(storage.calculationWarning(), '')
    const actionable = await api('av/renderAttributeView', { id: avID, blockID, viewID: list.id, page: 1, pageSize: 50 })
    assert.equal(actionable.view.rows.length, 1, 'only the unblocked leaf should be shown')
    const render = viewID => api('av/renderAttributeView', { id: avID, blockID, viewID, page: 1, pageSize: 50 }).then(r => r.view)
    assert.equal((await render(views.blocked.id)).rows.length, 1)
    assert.equal((await render(views.urgent.id)).rows.length, 0)
    assert.equal((await render(views.completed.id)).rows.length, 0)
    assert.equal((await render(views.priority.id)).rows.length, 2)
    const group = (await render(views.project.id)).groups.find(group => group.name === 'Test')
    assert.equal(group.rows.length, 2, 'detached rows are grouped by project')
    const blocked = (await render(views.board.id)).groups.find(group => group.name === '被阻塞')
    assert.equal(blocked.cards.length, 1)
    assert.ok(blocked.cards[0].values.some(cell => cell.value.url?.content === 'siyuan://blocks/' + second))
    av = await database()
    const boardCell = av.keyValues.find(field => field.key.id === fields.board).values.find(value => value.mSelect?.[0]?.content === '被阻塞')
    assert.ok(boardCell)
    await api('transactions', { app: 'test', session: 'test', reqId: Date.now(), transactions: [{ doOperations: [{ action: 'updateAttrViewCell', avID, blockID, keyID: fields.board, rowID: boardCell.blockID, id: boardCell.id, data: { type: 'select', mSelect: [{ content: '进行中', color: '3' }] } }] }] })
    await api('sqlite/flushTransaction')
    const refreshed = await storage.load(); docs = await readTreeDocuments([first, second]); await storage.sync(refreshed, docs, false)
    av = await database(); assert.equal(av.keyValues.find(field => field.key.id === fields.board).values.find(value => value.blockID === boardCell.blockID).mSelect[0].content, '被阻塞')
    async function refresh() {
      const fresh = await storage.load()
      await storage.sync(fresh, await readTreeDocuments([first, second]), false)
      assert.equal(storage.calculationWarning(), '')
    }
    await storage.setAttribute(first, 'due', { timestamp: Date.now() - 3600000, hasTime: true })
    await refresh()
    assert.equal((await render(views.urgent.id)).rows.length, 1)
    await storage.setStatus(first, 'done')
    await refresh()
    assert.equal((await render(views.urgent.id)).rows.length, 0, 'completed tasks leave the urgent view')
    assert.equal((await render(views.completed.id)).rows.length, 1)
    assert.equal((await render(views.blocked.id)).rows.length, 0)
    await api('transactions', { app: 'test', session: 'test', reqId: Date.now(), transactions: [{ doOperations: [{ action: 'removeAttrViewView', avID, blockID, id: views.list.id }, { action: 'setAttrViewViewName', avID, blockID, id: views.board.id, data: '我的看板' }] }] })
    await api('sqlite/flushTransaction')
    await storage.load(true); av = await database(); assert.equal(av.views.some(view => view.id === views.list.id), false); assert.equal(av.views.find(view => view.id === views.board.id).name, '我的看板')
    if (process.env.TASKTREE_TEST_LEGACY_VIEW === '1') {
      // Simulate an already-present board without default-view metadata.
      const boardId = views.board.id
      const tx = (doOperations) => api('transactions', { app: 'test', session: 'test', reqId: Date.now(), transactions: [{ doOperations }] })
      await tx([
        { action: 'setAttrViewViewName', avID, blockID, id: boardId, data: '执行看板' },
        { action: 'removeAttrViewView', avID, blockID, id: views.calendar.id },
        { action: 'setAttrViewBlockView', avID, blockID, id: boardId },
      ])
      await api('sqlite/flushTransaction')
      const oldBoard = structuredClone((await database()).views.find(view => view.id === boardId))
      const config = JSON.parse((await api('attr/getBlockAttrs', { id: schema.docID }))['custom-tasktree-databases'])
      delete config.calculation.views
      await api('attr/setBlockAttrs', { id: schema.docID, attrs: { 'custom-tasktree-databases': JSON.stringify(config) } })
      const upgraded = avWorkspace('siyuan-tasktree')
      await upgraded.load(true)
      const current = JSON.parse((await api('attr/getBlockAttrs', { id: schema.docID }))['custom-tasktree-databases'])
      assert.deepEqual(current.calculation.views.board, { id: boardId, done: true })
      assert.equal((await api('attr/getBlockAttrs', { id: blockID }))['custom-sy-av-view'], boardId)
      const newViews = (await database()).views
      assert.deepEqual(newViews.find(view => view.id === boardId), oldBoard, 'existing board is unchanged')
      assert.equal(newViews.filter(view => view.name === '执行看板').length, 1)
      assert.equal(newViews.filter(view => view.name === '下一步行动').length, 1)
      assert.equal(newViews.filter(view => view.name === '任务计划').length, 1)
      await upgraded.load()
      assert.equal((await database()).views.length, newViews.length)
      console.log('PASS legacy board retained unchanged and selected; remaining default views configured without duplicates')
    }
    console.log('PASS native views: empty initialization, layouts, filters, sorting, calendar, field visibility, derived drag correction, user deletion and rename')
  }
} finally { await rm(directory, { recursive: true, force: true }) }
