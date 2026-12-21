import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, stat, realpath } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'
import { build } from 'esbuild'

const { TASKTREE_PROBE_WS: workspace, TASKTREE_PROBE_PORT: port } = process.env
assert.match(port, /^\d+$/)
assert.match(await realpath(workspace), /^\/tmp\/v3-[\w-]+\/(SiYuan|ws)$/)
const originalFetch = globalThis.fetch
globalThis.fetch = (path, options) => originalFetch(new URL(path, 'http://127.0.0.1:' + port), options)
const { outputFiles } = await build({
  stdin: {
    contents: "export * from './src/av.ts'; export {request} from './src/siyuan.ts'",
    resolveDir: process.cwd(),
  },
  write: false,
  bundle: true,
  platform: 'node',
  format: 'esm',
})
const {
  request,
  setupDatabase,
  readDatabase,
  nodeID,
  transaction,
  rows,
  insertRows,
  updateCell,
  removeRows,
  textCell,
  relationCell,
} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
assert.deepEqual(await request('system/getWorkspaces', {}), [{ path: workspace, closed: false }])
assert.deepEqual((await request('notebook/lsNotebooks', {})).notebooks, [])
console.log(await request('system/version', {}))
const notebook = (await request('notebook/createNotebook', { name: 'v3 fixture' })).notebook.id
async function create(path) {
  for (let retry = 0; ; retry++) {
    try {
      return await request('filetree/createDocWithMd', { notebook, path, markdown: path })
    } catch (error) {
      if (retry >= 50 || !error.message.includes('document metadata is not ready')) throw error
      await wait(100)
    }
  }
}
const dashboard = await create('/dashboard')
const doc = await create('/task')
await request('sqlite/flushTransaction', {})
const [trees, tasks, edges, calc] = Array.from({ length: 4 }, () => ({ avID: nodeID(), blockID: nodeID() }))
const key = nodeID(),
  url = nodeID(),
  status = nodeID()
for (const [name, ref] of Object.entries({ trees, tasks, edges, calc })) {
  await setupDatabase(
    ref,
    dashboard,
    name,
    ref === calc
      ? [
          { id: key, name: 'doc', type: 'text' },
          { id: url, name: 'url', type: 'url' },
          {
            id: status,
            name: 'status',
            type: 'select',
            options: [
              { name: 'Open', color: '1' },
              { name: 'Wait', color: '2' },
            ],
          },
        ]
      : [],
  )
}
const paths = { doc: notebook + '/' + doc + '.sy', dashboard: notebook + '/' + dashboard + '.sy' }
for (const [name, ref] of Object.entries({ trees, tasks, edges, calc }))
  paths[name] = 'storage/av/' + ref.avID + '.json'
console.log(paths)
async function snapshot() {
  await request('sqlite/flushTransaction', {})
  await wait(500)
  const result = {}
  for (const [name, path] of Object.entries(paths)) {
    const file = workspace + '/data/' + path
    result[name] =
      createHash('sha256')
        .update(await readFile(file))
        .digest('hex') +
      ' ' +
      (await stat(file, { bigint: true })).mtimeNs
  }
  return result
}
let before = await snapshot()
console.log(before)
async function diff(step, expected) {
  const next = await snapshot()
  const keys = Object.keys(next).filter((key) => next[key] !== before[key])
  console.log(step, Object.fromEntries(keys.map((k) => [k, next[k]])))
  if (expected) assert.deepEqual(keys, expected)
  before = next
}
const taskID = nodeID()
await transaction([insertRows(tasks, [{ id: doc, itemID: taskID, isDetached: false }])])
assert.ok(rows(await readDatabase(tasks)).has(taskID))
await diff('bind', ['doc', 'tasks'])
const id = nodeID()
const add = () => transaction([insertRows(calc, [{ id, itemID: id, isDetached: true, content: 'B' }])])
const get = async (ref) => rows(await readDatabase(ref)).get(id)
await add()
const primary = [...(await get(calc)).cells.values()].find((cell) => cell.type === 'block')
assert.equal(primary.isDetached, true)
assert.ok(!primary.block.id)
await diff('add', ['calc'])
await transaction([updateCell(calc, await get(calc), key, textCell(doc))])
assert.equal((await get(calc)).cells.get(key).text.content, doc)
await diff('edit', ['calc'])
await transaction([removeRows(calc, [id])])
assert.equal(await get(calc), undefined)
await diff('delete', ['calc'])
await add()
await diff('rebuild', ['calc'])
const href = 'siyuan://blocks/' + doc
await transaction([updateCell(calc, await get(calc), url, { type: 'url', url: { content: href } })])
assert.equal((await get(calc)).cells.get(url).url.content, href)
await diff('url', ['calc'])
const table = (await readDatabase(calc)).views[0].id
const board = nodeID(),
  a = nodeID(),
  c = nodeID()
await transaction([
  insertRows(calc, [
    { id: a, itemID: a, isDetached: true, content: 'A' },
    { id: c, itemID: c, isDetached: true, content: 'C' },
  ]),
])
const rowMap = rows(await readDatabase(calc))
const open = { type: 'select', mSelect: [{ content: 'Open', color: '1' }] }
await transaction([
  updateCell(calc, rowMap.get(a), status, open),
  updateCell(calc, rowMap.get(id), status, open),
  updateCell(calc, rowMap.get(c), status, { type: 'select', mSelect: [{ content: 'Wait', color: '2' }] }),
  updateCell(calc, rowMap.get(a), key, textCell('z')),
  updateCell(calc, rowMap.get(id), key, textCell('b')),
  updateCell(calc, rowMap.get(c), key, textCell('c')),
  { action: 'setAttrViewSorts', ...calc, data: [{ column: key, order: 'ASC' }] },
  { action: 'setAttrViewFilters', ...calc, data: [{ column: status, operator: '=', value: open }] },
  { action: 'addAttrViewView', ...calc, id: board, name: 'probe', layout: 'kanban' },
])
const render = async (viewID) =>
  (await request('av/renderAttributeView', { id: calc.avID, blockID: calc.blockID, viewID, page: 1, pageSize: 50 }))
    .view
const filtered = await render(table)
assert.deepEqual(
  filtered.rows.map((r) => r.id),
  [id, a],
)
assert.equal(filtered.rows[0].cells.find((cell) => cell.value.keyID === url).value.url.content, href)
const grouped = await render(board)
assert.equal(grouped.group.field, status)
assert.deepEqual(
  grouped.groups
    .find((group) => group.name === 'Open')
    .cards.map((card) => card.id)
    .sort(),
  [id, a].sort(),
)
assert.deepEqual(
  grouped.groups.find((group) => group.name === 'Wait').cards.map((card) => card.id),
  [c],
)
await diff('views', ['dashboard', 'calc'])
const viewConfig = async () =>
  JSON.parse(await readFile(workspace + '/data/' + paths.calc, 'utf8')).views.map(
    ({ id, name, group, filters, sorts }) => ({ id, name, group, filters, sorts }),
  )
const config = await viewConfig()
assert.equal(config.find((view) => view.id === board).group.field, status)
assert.equal(config.find((view) => view.id === table).sorts[0].column, key)
await transaction([removeRows(calc, [id, a, c])])
assert.equal(rows(await readDatabase(calc)).size, 0)
await transaction([
  insertRows(calc, [
    { id, itemID: id, isDetached: true, content: 'B' },
    { id: c, itemID: c, isDetached: true, content: 'C' },
  ]),
])
assert.equal(rows(await readDatabase(calc)).size, 2)
await diff('repopulate', ['calc'])
assert.deepEqual(await viewConfig(), config)
// Deliberately unsafe controls. Never add these relations in application code.

const backlink = nodeID()
const previousKeyID = (await readDatabase(edges)).keyValues[0].key.id
await request('av/addAttributeViewKey', {
  avID: edges.avID,
  keyID: backlink,
  keyName: 'reverse',
  keyType: 'relation',
  keyIcon: '',
  previousKeyID,
})
const edgeID = nodeID()
await transaction([
  {
    action: 'updateAttrViewColRelation',
    ...edges,
    keyID: backlink,
    id: calc.avID,
    isTwoWay: false,
    format: 'reverse',
    backRelationKeyID: nodeID(),
  },
  insertRows(edges, [{ id: edgeID, itemID: edgeID, isDetached: true, content: 'edge' }]),
])
await transaction([updateCell(edges, rows(await readDatabase(edges)).get(edgeID), backlink, relationCell([c]))])
await diff('reverse setup')
await transaction([updateCell(calc, rows(await readDatabase(calc)).get(c), key, textCell('bb'))])
await diff('reverse edit')
await transaction([removeRows(calc, [c])])
await wait(2000)
await diff('reverse delete')
console.log(
  rows(await readDatabase(edges))
    .get(edgeID)
    .cells.get(backlink),
)
for (const isTwoWay of [false, true]) {
  const relation = nodeID(),
    back = nodeID()
  await request('av/addAttributeViewKey', {
    avID: calc.avID,
    keyID: relation,
    keyName: 'ref' + isTwoWay,
    keyType: 'relation',
    keyIcon: '',
    previousKeyID: key,
  })
  await transaction([
    {
      action: 'updateAttrViewColRelation',
      ...calc,
      keyID: relation,
      id: tasks.avID,
      isTwoWay,
      format: 'ref' + isTwoWay,
      backRelationKeyID: back,
    },
  ])
  await diff('relation setup ' + isTwoWay)
  assert.equal((await readDatabase(calc)).keyValues.find((k) => k.key.id === relation).key.relation.isTwoWay, isTwoWay)
  await transaction([updateCell(calc, await get(calc), relation, relationCell([taskID]))])
  await diff('relation set ' + isTwoWay)
  assert.deepEqual((await get(calc)).cells.get(relation).relation.blockIDs, [taskID])
  assert.deepEqual(
    rows(await readDatabase(tasks))
      .get(taskID)
      .cells.get(back)?.relation?.blockIDs,
    isTwoWay ? [id] : undefined,
  )
}
