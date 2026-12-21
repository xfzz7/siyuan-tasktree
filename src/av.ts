import { request } from './siyuan'

export interface DatabaseRef {
  avID: string
  blockID: string
}

export interface Option {
  name: string
  color: string
}

export interface Cell {
  id?: string
  blockID?: string
  type: string
  isDetached?: boolean
  block?: { id?: string; content?: string; refSubtype?: string }
  url?: { content: string }
  text?: { content: string }
  mSelect?: { content: string; color: string }[]
  relation?: { blockIDs: string[] }
  checkbox?: { checked: boolean }
  date?: { content: number; isNotEmpty: boolean; hasEndDate: boolean; isNotTime: boolean; content2: number; isNotEmpty2: boolean }
  number?: { content: number; isNotEmpty: boolean; format?: string }
}

export interface Field {
  key: { id: string; name: string; type: string; relation?: { avID: string }; options?: Option[]; attributePanelVisibility?: string }
  values?: Cell[]
}

export interface Database {
  id?: string
  name: string
  keyValues: Field[]
  views: {
    id: string
    name: string
    type?: string
    pageSize: number
    hideAttrViewName?: boolean
    table?: { columns: { id: string; width?: string; hidden?: boolean; pin?: boolean; wrap?: boolean; align?: string }[] }
    list?: { columns?: { id: string; hidden?: boolean }[] }
    calendar?: { columns?: { id: string; hidden?: boolean }[]; settings?: { dateKeyID?: string; weekStart?: number } }
    kanban?: { fields?: { id: string; hidden?: boolean }[] }
    sorts?: unknown[]
    group?: unknown
    filters?: { column?: string; filters?: unknown[] }[]
    conditionalColors?: unknown[]
  }[]
}

export interface Column {
  id: string
  name: string
  type: 'text' | 'select' | 'relation' | 'checkbox' | 'rollup' | 'date' | 'number' | 'url' | 'mSelect'
  options?: readonly Option[]
  target?: string
  rollup?: { relation: string; field: string }
}

export type Operation = { action: string } & Record<string, unknown>
const session = 'tasktree-' + nodeID()

// SiYuan distinguishes database block IDs, database IDs, and item IDs.
export function nodeID() {
  const stamp = new Date().toISOString().slice(0, 19).replace(/\D/g, '')
  const suffix = Array.from(crypto.getRandomValues(new Uint8Array(7)), byte => (byte % 36).toString(36)).join('')
  return stamp + '-' + suffix
}

export async function transaction(operations: Operation[]) {
  if (!operations.length) return
  await request('transactions', {
    app: session, session, reqId: Date.now(), transactions: [{ doOperations: operations }],
  })
  // The transactions endpoint queues writes. Flush before any subsequent
  // readback; HTTP success alone does not establish operation success.
  await request('sqlite/flushTransaction', {})
}

export async function readDatabase(ref: DatabaseRef) {
  const { av } = await request<{ av: Database }>('av/getAttributeView', { id: ref.avID, blockID: ref.blockID })
  if (av?.id !== undefined && av.id !== ref.avID) throw new Error('原生数据库 ID 与请求不一致，已停止操作。')
  if (!av?.keyValues?.length) throw new Error('无法读取 TaskTree 原生数据库。')
  return av
}

export function appendDatabaseBlock(ref: DatabaseRef, docID: string) {
  return request('block/appendBlock', {
    parentID: docID,
    dataType: 'dom',
    data: `<div class="av" data-node-id="${ref.blockID}" data-av-id="${ref.avID}" data-type="NodeAttributeView" data-av-type="table"><div spellcheck="true"></div><div class="protyle-attr" contenteditable="false"></div></div>`,
  })
}

export async function setupDatabase(ref: DatabaseRef, docID: string, name: string, columns: Column[], freshFile = false) {
  const attached = await request<unknown[]>('query/sql', {
    stmt: `SELECT id FROM blocks WHERE id = '${ref.blockID}' AND root_id = '${docID}' AND type = 'av'`,
  })
  if (!attached?.length) {
    await appendDatabaseBlock(ref, docID)
  }
  await request('av/renderAttributeView', {
    id: ref.avID, blockID: ref.blockID, createIfNotExist: true, persistView: false, pageSize: 1,
  })
  const database = await readDatabase(ref)
  const operations: Operation[] = []
  if (database.name !== name) operations.push({ action: 'setAttrViewName', id: ref.avID, data: name })
  const defaultColumn = database.keyValues.find(field =>
    field.key.type === 'select' && ['单选', 'Select'].includes(field.key.name) && !field.key.options?.length &&
    !field.values?.length && !columns.some(column => column.id === field.key.id))
  // An interrupted setup can return to an authored empty select named
  // “单选”/“Select”. A matching title is not proof of provenance. Only
  // discard SiYuan's empty bootstrap key if this call created the file AND
  // the native AV still has its pristine primary + single-select shape.
  if (freshFile && !attached?.length && defaultColumn && database.keyValues.length === 2 &&
    database.keyValues.some(field => field.key.type === 'block' && !field.values?.length) &&
    database.views.length === 1 && database.views[0].type === 'table') {
    await request('av/removeAttributeViewKey', { avID: ref.avID, keyID: defaultColumn.key.id, removeRelationDest: false })
  }
  let previousKeyID = primary(database).key.id
  for (const column of columns) {
    const existing = database.keyValues.find(field => field.key.id === column.id)
    if (!existing) {
      await request('av/addAttributeViewKey', {
        avID: ref.avID, keyID: column.id, keyName: column.name, keyType: column.type, keyIcon: '', previousKeyID,
      })
    }
    previousKeyID = column.id
    if (column.target && (existing?.key.relation?.avID !== column.target || !existing.key.name)) {
      operations.push({
        action: 'updateAttrViewColRelation', ...ref, keyID: column.id, id: column.target,
        isTwoWay: false, format: column.name, backRelationKeyID: nodeID(),
      })
    }
    if (column.options && !existing?.key.options?.length) {
      operations.push({ action: 'updateAttrViewColOptions', ...ref, id: column.id, data: column.options })
    }
    if (column.rollup) {
      operations.push({
        action: 'updateAttrViewColRollup', ...ref, id: column.id,
        parentID: column.rollup.relation, keyID: column.rollup.field, data: { calc: { operator: 'None' } },
      })
    }
  }
  await transaction(operations)
}

export function primary(database: Database) {
  const field = database.keyValues.find(item => item.key.type === 'block')
  if (!field) throw new Error('TaskTree 原生数据库缺少主键列。')
  return field
}

export interface Row {
  id: string
  cells: Map<string, Cell>
}

export function rows(database: Database) {
  const result = new Map<string, Row>()
  for (const value of primary(database).values ?? []) {
    if (value.blockID) result.set(value.blockID, { id: value.blockID, cells: new Map() })
  }
  for (const field of database.keyValues) {
    for (const value of field.values ?? []) {
      if (value.blockID) result.get(value.blockID)?.cells.set(field.key.id, value)
    }
  }
  return result
}

export function insertRows(ref: DatabaseRef, srcs: { id: string; itemID: string; isDetached: boolean; content?: string }[]) {
  return { action: 'insertAttrViewBlock', ...ref, srcs, ignoreDefaultFill: true } satisfies Operation
}

export function updateCell(ref: DatabaseRef, row: Row, keyID: string, value: Cell): Operation {
  return {
    action: 'updateAttrViewCell', ...ref, keyID, rowID: row.id, id: row.cells.get(keyID)?.id ?? nodeID(), data: value,
  }
}

export function removeRows(ref: DatabaseRef, srcIDs: string[]): Operation {
  return { action: 'removeAttrViewBlock', ...ref, srcIDs }
}

export const textCell = (content: string): Cell => ({ type: 'text', text: { content } })
export const relationCell = (blockIDs: string[]): Cell => ({ type: 'relation', relation: { blockIDs } })
export const selectCell = (choice: Option): Cell => ({ type: 'select', mSelect: [{ content: choice.name, color: choice.color }] })
export const checkboxCell = (checked: boolean): Cell => ({ type: 'checkbox', checkbox: { checked } })
