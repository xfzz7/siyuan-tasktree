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
  // No canvas or explicit initialization request in an empty workspace.
  if (starter === 'edited') {
    await assert.rejects(storage.load(), /未找到 TaskTree 工作空间/)
    assert.equal((await api('notebook/lsNotebooks')).notebooks.length, 1, 'do not create a second notebook')
    console.log('PASS do not bootstrap in a nonempty starter notebook')
    process.exitCode = 0
  } else {
    const workspace = await storage.load()
    const attrs = await api('attr/getBlockAttrs', { id: storage.dashboardID() })
    const schema = JSON.parse(attrs['custom-tasktree-databases'])
    const database = () => api('av/getAttributeView', { id: schema.tasks.avID, blockID: schema.tasks.blockID }).then(result => result.av)
    let av = await database()
    assert.equal(av.views.find(view => view.type === 'table')?.name, '任务清单')
    for (const [key, name, type] of [['board', '执行看板', 'kanban'], ['list', '下一步行动', 'list'], ['calendar', '任务计划', 'calendar']]) {
      const view = av.views.find(view => view.id === schema.defaultViews[key].id)
      assert.equal(view?.name, name); assert.equal(view?.type, type); assert.equal(schema.defaultViews[key].done, true)
    }
    assert.equal(av.views.find(view => view.id === schema.defaultViews.board.id).group.field, schema.tasks.status)
    assert.equal(av.views.find(view => view.id === schema.defaultViews.calendar.id).calendar.settings.dateKeyID, schema.taskFields.scheduled)
    const list = av.views.find(view => view.id === schema.defaultViews.list.id)
    assert.equal(list.sorts.length, 3); assert.equal(list.filters[0].filters.length, 2)
    const rendered = await api('av/renderAttributeView', { id: schema.tasks.avID, blockID: schema.tasks.blockID, viewID: list.id, page: 1, pageSize: 50 })
    for (const id of [schema.tasks.effective, schema.taskFields.importance, schema.taskFields.due, schema.taskFields.duration]) assert.equal(rendered.view.columns.find(column => column.id === id).hidden, false)
    const book = (await api('notebook/createNotebook', { name: 'TaskTree integration fixture' })).notebook.id
    const first = await api('filetree/createDocWithMd', { notebook: book, path: '/A', markdown: 'A' })
    const second = await api('filetree/createDocWithMd', { notebook: book, path: '/B', markdown: 'B' })
    for (let i = 0; i < 80; i++) { if ((await api('query/sql', { stmt: `SELECT id FROM blocks WHERE id IN ('${first}','${second}')` }))?.length === 2) break; await new Promise(resolve => setTimeout(resolve, 100)) }
    workspace.trees.push({ id: '20261208120000-abcdefg', name: 'Test', nodes: [first, second].map(docId => ({ docId, title: docId, x: 0, y: 0 })), edges: [{ source: first, target: second, kind: 'hard' }] })
    let docs = await readTreeDocuments([first, second]); await storage.sync(workspace, docs, true)
    const actionable = await api('av/renderAttributeView', { id: schema.tasks.avID, blockID: schema.tasks.blockID, viewID: list.id, page: 1, pageSize: 50 })
    assert.equal(actionable.view.rows.length, 1, 'only the unblocked leaf should be shown')
    av = await database()
    const boardCell = av.keyValues.find(field => field.key.id === schema.taskFields.board).values.find(value => value.mSelect?.[0]?.content === '被阻塞')
    assert.ok(boardCell)
    await api('transactions', { app: 'test', session: 'test', reqId: Date.now(), transactions: [{ doOperations: [{ action: 'updateAttrViewCell', ...schema.tasks, keyID: schema.taskFields.board, rowID: boardCell.blockID, id: boardCell.id, data: { type: 'select', mSelect: [{ content: '进行中', color: '3' }] } }] }] })
    const refreshed = await storage.load(); docs = await readTreeDocuments([first, second]); await storage.sync(refreshed, docs, false)
    av = await database(); assert.equal(av.keyValues.find(field => field.key.id === schema.taskFields.board).values.find(value => value.blockID === boardCell.blockID).mSelect[0].content, '被阻塞')
    await api('transactions', { app: 'test', session: 'test', reqId: Date.now(), transactions: [{ doOperations: [{ action: 'removeAttrViewView', ...schema.tasks, id: schema.defaultViews.list.id }, { action: 'setAttrViewViewName', ...schema.tasks, id: schema.defaultViews.board.id, data: '我的看板' }] }] })
    await storage.load(); av = await database(); assert.equal(av.views.some(view => view.id === schema.defaultViews.list.id), false); assert.equal(av.views.find(view => view.id === schema.defaultViews.board.id).name, '我的看板')
    if (process.env.TASKTREE_TEST_LEGACY_VIEW === '1') {
      // Simulate a previous TaskTree build that already created a board,
      // while its newer default-view metadata is not present in this workspace.
      const boardId = schema.defaultViews.board.id
      const tx = (doOperations) => api('transactions', { app: 'test', session: 'test', reqId: Date.now(), transactions: [{ doOperations }] })
      await tx([
        { action: 'setAttrViewViewName', ...schema.tasks, id: boardId, data: '执行看板' },
        { action: 'removeAttrViewView', ...schema.tasks, id: schema.defaultViews.calendar.id },
        { action: 'setAttrViewBlockView', ...schema.tasks, id: boardId },
      ])
      const oldBoard = structuredClone((await database()).views.find(view => view.id === boardId))
      const config = JSON.parse((await api('attr/getBlockAttrs', { id: schema.docID }))['custom-tasktree-databases'])
      delete config.defaultViews
      await api('attr/setBlockAttrs', { id: schema.docID, attrs: { 'custom-tasktree-databases': JSON.stringify(config) } })
      const upgraded = avWorkspace('siyuan-tasktree')
      await upgraded.load()
      const current = JSON.parse((await api('attr/getBlockAttrs', { id: schema.docID }))['custom-tasktree-databases'])
      assert.deepEqual(current.defaultViews.board, { id: boardId, done: true })
      assert.equal((await api('attr/getBlockAttrs', { id: schema.tasks.blockID }))['custom-sy-av-view'], boardId)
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
