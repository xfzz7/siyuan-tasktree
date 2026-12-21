import { nodeID, readDatabase, transaction } from './av'
import type { Database, Operation } from './av'
import { checkpoint, verifySchema } from './av-schema'
import type { Schema } from './av-schema'
import { request } from './siyuan'

const editorName = '人工任务管理'
type View = Database['views'][number]

function frozenIDs(schema: Schema) {
  const fields = schema.taskFields
  return [schema.tasks.document, schema.tasks.effective, fields?.execution, fields?.blockers,
    fields?.urgency, fields?.composite, fields?.board].filter((id): id is string => !!id)
}

function sourceFingerprint(db: Database, editorID: string) {
  return JSON.stringify([db.id, db.name, db.keyValues, db.views.filter(view => view.id !== editorID)])
}

function editorColumns(view: View, db: Database) {
  const ids = db.keyValues.map(field => field.key.id)
  const columns = view.table?.columns
  if (view.type !== 'table' || !columns || columns.length !== ids.length ||
    new Set(columns.map(col => col.id)).size !== ids.length || ids.some(id => !columns.some(col => col.id === id))) {
    throw new Error('无法确认「人工任务管理」视图的原生列。保留原有配置，请在同步完成后重试。')
  }
  return columns
}

// Explicit upgrade/maintenance only. Old metadata tracked both plugin-created
// recipes and same-name user views. It never captured their published native
// settings, so even a tracked ID cannot prove a view remains safe to delete.
// Leave every old view and field untouched; scope hiding to the new editor.
export async function maintainSourceViews(initial: Schema): Promise<Schema> {
  if (initial.sourceProfile === 'clean' || initial.sourcePresentation?.done) return initial
  if (initial.nativeStorage !== 3) throw new Error('请先完成 V3 原生数据库升级。')
  let schema = initial
  if (!schema.sourcePresentation) {
    const before = await readDatabase(schema.tasks)
    let editorID: string
    do { editorID = nodeID() } while (before.views.some(view => view.id === editorID))
    schema = await checkpoint(schema, { ...schema, sourcePresentation: { editorID, done: false } })
  }
  const { editorID } = schema.sourcePresentation!
  const ref = schema.tasks
  const db = await readDatabase(ref)
  const baseline = sourceFingerprint(db, editorID)
  const oldView = db.views.find(view => view.id === editorID)
  const deprecated = new Set(frozenIDs(schema))
  const hidden = db.keyValues.filter(field => deprecated.has(field.key.id)).map(field => field.key.id)
  const name = db.views.some(view => view.name === editorName) ? editorName + '（V3 ' + editorID.slice(-7) + '）' : editorName
  const operations: Operation[] = oldView ? [] : [
    { action: 'addAttrViewView', ...ref, id: editorID, name, layout: 'table' },
  ]
  const existingColumns = oldView && editorColumns(oldView, db)
  const visibleFrozen = existingColumns ? hidden.filter(id => !existingColumns.find(c => c.id === id)?.hidden) : hidden
  for (const id of visibleFrozen) operations.push({ action: 'setAttrViewColHidden', ...ref, viewID: editorID, id, data: true })
  // Open the new editing view once. On retry, do not change the selection:
  // the user may have intentionally switched away during interruption.
  if (!oldView) operations.push({ action: 'setAttrViewBlockView', ...ref, id: editorID })
  await verifySchema(schema)
  await transaction(operations)
  const checked = await readDatabase(ref)
  const editor = checked.views.find(view => view.id === editorID)
  const checkedColumns = editor && editorColumns(editor, checked)
  const selected = oldView ? editorID : (await request<Record<string, string>>('attr/getBlockAttrs', { id: ref.blockID }))?.['custom-sy-av-view']
  if (!checkedColumns || selected !== editorID || sourceFingerprint(checked, editorID) !== baseline ||
    hidden.some(id => !checkedColumns.find(c => c.id === id)?.hidden)) {
    throw new Error('「人工任务管理」回读失败或原有视图或任务数据已变化；请检查同步后重试。')
  }
  const result = await checkpoint(schema, { ...schema, sourcePresentation: { editorID, done: true } })
  await request('notification/pushMsg', {
    msg: '任务总库已提供「人工任务管理」。旧计算列和旧执行看板／下一步行动／任务计划保留以保护原有视图配置，不再反映实时计算。请到任务计算库查看最新结果。',
    timeout: 15000,
  }).catch(() => undefined)
  return result
}
