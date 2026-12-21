import { nodeID, primary, readDatabase, setupDatabase, transaction } from './av'
import type { CalcFields } from './calculation'
import type { DatabaseRef, Option } from './av'
import { jsonFile, quote, readDirectory, request } from './siyuan'
import { dashboardTitle, membershipLabel, originalDashboard } from './av-dashboard'

const schemaAttr = 'custom-tasktree-databases'
const notebookName = 'TaskTree 原生任务管理'
const idPattern = /^\d{14}-[a-z0-9]{7}$/
const table = () => ({ avID: nodeID(), blockID: nodeID() })

export const statusOptions = {
  todo: { name: '待办', color: '1' },
  doing: { name: '进行中', color: '3' },
  done: { name: '已完成', color: '4' },
  archived: { name: '已归档', color: '7' },
}
export const kindOptions = { soft: { name: '软依赖', color: '2' }, hard: { name: '硬依赖', color: '6' } }
export const sourceOptions = {
  manual: { name: '手动', color: '1' },
  override: { name: '父子覆盖', color: '3' },
  generated: { name: '自动父子', color: '4' },
}

interface Schema {
  version: 1
  docID: string
  ready: boolean
  nativeStorage?: 1 | 2 | 3
  // Unmarked installations have the historical source shape, even after a V3 upgrade.
  sourceProfile?: 'clean'
  presentationRevision?: 1
  sourcePresentation?: { editorID: string; done: boolean }
  v3Pending?: true | 'rebuild'
  edgeTreeID?: string
  calculation?: DatabaseRef & {
    fields: CalcFields
    views?: Partial<Record<string, { id: string; done: boolean; created?: boolean }>>
  }
  legacyTreesMigrated?: true
  edgeDocuments?: { source: string; target: string }
  recovering?: boolean
  taskFields?: TaskFields
  defaultViews?: Record<'board' | 'list' | 'calendar', { id: string; done: boolean; created?: boolean }>
  tasks: DatabaseRef & { document: string; status: string; explicit: string; effective?: string }
  trees: DatabaseRef & { legacyID: string }
  edges: DatabaseRef & {
    tree: string; source: string; target: string; kind: string; origin: string; effective: string; status: string
  }
}

export const sourceFieldKeys = ['importance', 'scheduled', 'due', 'duration', 'composite'] as const
export type TaskFields = Record<typeof sourceFieldKeys[number], string> &
  Partial<Record<'execution' | 'blockers' | 'urgency' | 'board', string>>
export const taskFieldSpecs = {
  importance: { name: '重要性', type: 'select', options: [{ name: '高', color: '6' }, { name: '中', color: '3' }, { name: '低', color: '1' }] },
  scheduled: { name: '计划执行时间', type: 'date' },
  due: { name: '截止时间', type: 'date' },
  duration: { name: '预计耗时（分钟）', type: 'number' },
  execution: { name: '全局可执行性（TaskTree）', type: 'select', options: [{ name: '可执行', color: '4' }, { name: '被阻塞', color: '6' }, { name: '不适用', color: '1' }] },
  blockers: { name: '阻塞原因（TaskTree）', type: 'text' },
  urgency: { name: '紧迫性（TaskTree）', type: 'select', options: [{ name: '逾期', color: '6' }, { name: '紧急', color: '5' }, { name: '临近', color: '3' }, { name: '暂不紧急', color: '1' }] },
  composite: { name: '包含子任务（TaskTree）', type: 'checkbox' },
  board: { name: '执行状态（TaskTree）', type: 'select', options: [{ name: '被阻塞', color: '6' }, { name: '可开始', color: '4' }, { name: '进行中', color: '3' }, { name: '已完成', color: '1' }, { name: '已归档', color: '7' }] },
} as const

function newSchema(docID: string, clean = false): Schema {
  return {
    version: 1, docID, ready: false, ...(clean ? { sourceProfile: 'clean' as const } : {}),
    tasks: { ...table(), document: nodeID(), status: nodeID(), explicit: nodeID(), ...(clean ? {} : { effective: nodeID() }) },
    trees: { ...table(), legacyID: nodeID() },
    edges: {
      ...table(), tree: nodeID(), source: nodeID(), target: nodeID(), kind: nodeID(),
      origin: nodeID(), effective: nodeID(), status: nodeID(),
    },
  }
}

export function parseSchema(docID: string, raw: string) {
  const schema = JSON.parse(raw) as Schema
  const fields = ['tasks', 'trees', 'edges'] as const
  const clean = schema.sourceProfile === 'clean'
  const shape = newSchema(docID, clean)
  if ((schema.sourceProfile !== undefined && !clean) ||
    (clean && (schema.tasks?.effective !== undefined || schema.defaultViews !== undefined)) ||
    (schema.presentationRevision !== undefined && (schema.nativeStorage !== 3 || schema.presentationRevision !== 1)) ||
    (schema.sourcePresentation !== undefined && (schema.nativeStorage !== 3 || clean ||
      !schema.sourcePresentation || !idPattern.test(schema.sourcePresentation.editorID) || typeof schema.sourcePresentation.done !== 'boolean')) ||
    (schema.presentationRevision && !clean && !schema.sourcePresentation?.done)) {
    throw new Error('TaskTree 原生库展示配置无效。')
  }
  const requiredFields = clean ? sourceFieldKeys : Object.keys(taskFieldSpecs).filter(key => key !== 'board' || schema.taskFields?.board !== undefined)
  if (schema.defaultViews && (typeof schema.defaultViews !== 'object' || ['board', 'list', 'calendar'].some(key => {
    const entry = schema.defaultViews?.[key as keyof NonNullable<Schema['defaultViews']>]
    return !entry || !idPattern.test(entry.id) || typeof entry.done !== 'boolean' || (entry.created !== undefined && typeof entry.created !== 'boolean')
  }))) throw new Error('TaskTree 默认视图配置无效。')
  if (schema.taskFields && (typeof schema.taskFields !== 'object' || requiredFields.some(key =>
    !idPattern.test((schema.taskFields as unknown as Record<string, string>)[key] ?? '')) ||
    (clean && Object.keys(schema.taskFields).some(key => !(sourceFieldKeys as readonly string[]).includes(key))) ||
    new Set(Object.values(schema.taskFields)).size !== Object.keys(schema.taskFields).length)) {
    throw new Error('TaskTree 任务属性字段配置无效。')
  }
  if (schema.version !== 1 || schema.docID !== docID || typeof schema.ready !== 'boolean' ||
    (schema.recovering !== undefined && typeof schema.recovering !== 'boolean') ||
    (schema.nativeStorage !== undefined && schema.nativeStorage !== 1 && schema.nativeStorage !== 2 && schema.nativeStorage !== 3) ||
    (schema.legacyTreesMigrated !== undefined && schema.legacyTreesMigrated !== true) ||
    (schema.edgeDocuments !== undefined && (!schema.edgeDocuments || typeof schema.edgeDocuments !== 'object' || !idPattern.test(schema.edgeDocuments.source) || !idPattern.test(schema.edgeDocuments.target) || schema.edgeDocuments.source === schema.edgeDocuments.target)) ||
    fields.some(key => !schema[key] || Object.keys(shape[key]).some(field =>
      !idPattern.test((schema[key] as unknown as Record<string, string>)[field])))) {
    throw new Error('TaskTree 数据库配置无效。')
  }
  // IDs of the same type can still name different business roles. In
  // particular, explicit and computed memberships must never alias.
  const addresses = fields.flatMap(role => Object.keys(shape[role]).map(key =>
    (schema[role] as unknown as Record<string, string>)[key]))
  addresses.push(...Object.values(schema.taskFields ?? {}), ...Object.values(schema.edgeDocuments ?? {}))
  if (schema.sourcePresentation) addresses.push(schema.sourcePresentation.editorID)
  // A legacy preset identifier is not an available address for our new editing view.
  if (schema.defaultViews) addresses.push(...Object.values(schema.defaultViews).map(view => view.id))
  if (schema.nativeStorage === 3) {
    const calc = schema.calculation
    if (!schema.ready || !schema.edgeDocuments || !schema.taskFields || !schema.edgeTreeID || !calc?.fields ||
      (schema.v3Pending !== undefined && schema.v3Pending !== true && schema.v3Pending !== 'rebuild')) {
      throw new Error('TaskTree V3 配置不完整。')
    }
    const keys = [...Object.keys(taskFieldSpecs), 'document', 'link', 'explicit', 'effective', 'status', 'manual', 'priority', 'urgent']
    addresses.push(schema.edgeTreeID, calc.avID, calc.blockID, ...keys.map(key => calc.fields[key as keyof CalcFields]))
    if (calc.views !== undefined) {
      if (!calc.views || typeof calc.views !== 'object' || Array.isArray(calc.views)) throw new Error('计算库视图配置无效。')
      for (const view of Object.values(calc.views)) {
        if (!view || typeof view.done !== 'boolean' || (view.created !== undefined && typeof view.created !== 'boolean')) {
          throw new Error('计算库视图配置无效。')
        }
        addresses.push(view.id)
      }
    }
    if (addresses.some(address => typeof address !== 'string' || !idPattern.test(address))) throw new Error('TaskTree V3 字段地址无效。')
  } else if (schema.calculation !== undefined || schema.edgeTreeID !== undefined || schema.v3Pending !== undefined) {
    throw new Error('TaskTree 存储版本与计算库配置不匹配。')
  }
  if (new Set(addresses).size !== addresses.length) throw new Error('TaskTree 数据库配置存在重复地址，已停止写入。')
  // Preserve unrecognized historical metadata across explicit upgrades.
  // It does not participate in membership or status calculations.
  return schema
}

export async function readSchema(docID: string) {
  const attrs = await request<Record<string, string>>('attr/getBlockAttrs', { id: docID })
  if (!attrs?.[schemaAttr]) throw new Error('TaskTree 数据库配置缺失。请检查数据库文档是否已打开或恢复。')
  return parseSchema(docID, attrs[schemaAttr])
}

// Older installations did not save a full backup. Identify orphaned AV files
// by their actual columns and relation targets, and use remembered row IDs to
// distinguish them from older TaskTree databases in the same workspace.
export async function findOrphanedSchema(rememberedRows: string[]) {
  type AV = { id: string; name: string; keyValues: { key: { id: string; name: string; type: string; relation?: { avID: string } }; values?: { blockID?: string }[] }[] }
  const entries = await readDirectory('/data/storage/av')
  const files = entries.filter(entry => !entry.isDir && /^\d{14}-[a-z0-9]{7}\.json$/.test(entry.name))
  const databases: AV[] = []
  for (let i = 0; i < files.length; i += 20) {
    const group = await Promise.all(files.slice(i, i + 20).map(async entry => {
      const db = await jsonFile(`/data/storage/av/${entry.name}`).load() as AV | null
      return db && db.id + '.json' === entry.name && Array.isArray(db.keyValues) ? db : undefined
    }))
    databases.push(...group.filter((db): db is AV => !!db))
  }
  const field = (db: AV, name: string, type: string) => {
    const matches = db.keyValues.filter(item => item.key.name === name && item.key.type === type)
    return matches.length === 1 ? matches[0].key : undefined
  }
  const candidates: { schema: Schema; score: number }[] = []
  for (const tasks of databases.filter(db => db.name === 'TaskTree 任务总库')) {
    const document = field(tasks, '文档 ID（恢复用）', 'text')
    const status = field(tasks, '状态', 'select')
    const explicit = field(tasks, '显式归属', 'relation')
    const effective = field(tasks, membershipLabel, 'relation') ?? field(tasks, '有效归属（计算）', 'relation')
    const trees = databases.find(db => db.id === explicit?.relation?.avID && db.name === 'TaskTree 任务树')
    const legacyID = trees && field(trees, '原任务树 ID', 'text')
    if (!document || !status || !explicit || !trees || !legacyID || (effective && effective.relation?.avID !== trees.id)) continue
    for (const edges of databases.filter(db => db.name === 'TaskTree 依赖')) {
      const tree = field(edges, '任务树', 'relation'), source = field(edges, '前置任务', 'relation')
      const target = field(edges, '后续任务', 'relation'), kind = field(edges, '依赖类型', 'select')
      const origin = field(edges, '来源', 'select'), active = field(edges, '有效边（计算）', 'checkbox')
      const rollup = field(edges, '前置状态', 'rollup')
      if (!tree || !source || !target || !kind || !origin || !active || !rollup ||
          tree.relation?.avID !== trees.id || source.relation?.avID !== tasks.id || target.relation?.avID !== tasks.id) continue
      const rowIDs = new Set(tasks.keyValues.flatMap(item => (item.values ?? []).map(value => value.blockID)))
      candidates.push({ score: rememberedRows.filter(id => rowIDs.has(id)).length, schema: {
        version: 1, docID: nodeID(), ready: false, ...(!effective ? { sourceProfile: 'clean' as const } : {}),
        trees: { avID: trees.id, blockID: nodeID(), legacyID: legacyID.id },
        tasks: { avID: tasks.id, blockID: nodeID(), document: document.id, status: status.id, explicit: explicit.id, ...(effective ? { effective: effective.id } : {}) },
        edges: { avID: edges.id, blockID: nodeID(), tree: tree.id, source: source.id, target: target.id,
          kind: kind.id, origin: origin.id, effective: active.id, status: rollup.id },
      } })
    }
  }
  candidates.sort((a, b) => b.score - a.score)
  if (candidates.length > 1 && candidates[0].score === candidates[1].score) {
    throw new Error('找到多组三张 TaskTree 数据库，无法安全判断使用哪一组；请先恢复原数据库文档。')
  }
  return candidates[0]?.schema
}

export async function findSchema() {
  await request('sqlite/flushTransaction', {})
  for (let attempt = 0; attempt < 6; attempt++) {
    const records = await request<{ block_id: string }[] | null>('query/sql', {
      stmt: `SELECT DISTINCT block_id FROM attributes WHERE name = ${quote(schemaAttr)} LIMIT 2`,
    })
    if (!Array.isArray(records)) throw new Error('TaskTree 工作空间查询结果不完整，请稍后重试。')
    if (records.length > 1) throw new Error('找到多个 TaskTree 数据库文档，请保留实际使用的配置。')
    if (!records[0]) {
      if (attempt === 5) return undefined
      await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)))
      continue
    }
    const id = records[0].block_id
    const attrs = await request<Record<string, string>>('attr/getBlockAttrs', { id })
    if (attrs?.[schemaAttr]) return parseSchema(id, attrs[schemaAttr])
    // Deletion and history rollback can briefly leave an old SQL index entry.
    await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)))
  }
  throw new Error('TaskTree 数据库文档暂时无法读取，请等待同步完成后重试。')
}

export async function createSchema() {
  const { notebooks } = await request<{ notebooks: { id: string; name: string; closed: boolean }[] }>('notebook/lsNotebooks', {})
  const matches = notebooks.filter(book => book.name === notebookName)
  if (matches.length > 1 || matches[0]?.closed) throw new Error('请打开唯一的「TaskTree 原生任务管理」笔记本。')
  const book = matches[0] ?? (await request<{ notebook: { id: string } }>('notebook/createNotebook', { name: notebookName })).notebook
  const path = '/' + dashboardTitle
  const existing = matches[0] ? await waitForDocumentIndex(() =>
    request<string[]>('filetree/getIDsByHPath', { notebook: book.id, path })) : []
  if (existing?.length > 1) throw new Error('找到多篇「TaskTree 数据库」文档。')
  const docID = existing?.[0] ?? await waitForDocumentIndex(() => request<string>('filetree/createDocWithMd', {
    notebook: book.id, path,
    markdown: originalDashboard,
  }))
  const attrs = await request<Record<string, string>>('attr/getBlockAttrs', { id: docID })
  if (attrs?.[schemaAttr]) return readSchema(docID)
  const schema = newSchema(docID, true)
  await saveSchema(schema)
  return schema
}

async function waitForDocumentIndex<T>(operation: () => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation()
    } catch (error) {
      if (attempt === 4 || !(error instanceof Error) || !error.message.includes('document metadata is not ready')) {
        throw error
      }
      await new Promise(resolve => setTimeout(resolve, 100 * 2 ** attempt))
    }
  }
}

export function schemaAttrs(schema: Schema) {
  return { [schemaAttr]: JSON.stringify(schema) }
}

export function saveSchema(schema: Schema) {
  return request('attr/setBlockAttrs', { id: schema.docID, attrs: schemaAttrs(schema) })
}

export async function verifySchema(expected: Schema): Promise<Schema> {
  const attrs = await request<Record<string, string>>('attr/getBlockAttrs', { id: expected.docID })
  const raw = attrs?.[schemaAttr]
  if (!raw || JSON.stringify(JSON.parse(raw)) !== JSON.stringify(expected)) {
    throw new Error('TaskTree 数据库配置发生变化，请检查同步和迁移状态。')
  }
  return expected
}

export async function checkpoint(previous: Schema, next: Schema) {
  await verifySchema(previous)
  await saveSchema(next)
  return verifySchema(next)
}

// Save generated IDs before making changes so a failed migration can resume.
// Never bind a pre-existing field by name or rewrite an existing view.
export async function migrateTaskFields(schema: Schema): Promise<Schema> {
  const clean = schema.sourceProfile === 'clean'
  const entries = Object.entries(taskFieldSpecs)
    .filter(([key]) => !clean || (sourceFieldKeys as readonly string[]).includes(key))
    // The reserved source checkbox is not today's computed composition and
    // is not a working user setting until #15. Only name a new field; never
    // rename an existing native key (including a user's own label).
    .map(([key, spec]) => [key, clean && key === 'composite'
      ? { ...spec, name: '包含子任务（预留，尚未启用）' } : spec] as const)
  if (!schema.taskFields || (!clean && !schema.taskFields.board)) {
    const taskFields = schema.taskFields ? { ...schema.taskFields, board: nodeID() } : Object.fromEntries(entries.map(([key]) => [key, nodeID()])) as TaskFields
    schema = { ...schema, taskFields }
    await saveSchema(schema)
  }
  const db = await readDatabase(schema.tasks)
  const fields = schema.taskFields!
  for (const [key, spec] of entries) {
    const id = fields[key as keyof TaskFields]!
    const existing = db.keyValues.find(field => field.key.id === id)
    if (existing && existing.key.type !== spec.type) throw new Error(`TaskTree 字段「${spec.name}」类型不匹配，请检查数据库。`)
    if (!existing && db.keyValues.some(field => field.key.name === spec.name)) {
      throw new Error(`TaskTree 无法安全创建字段「${spec.name}」：已有同名字段，请先重命名原字段。`)
    }
  }
  // A newly created native view is read from left to right: title, status
  // and explicit membership before planning fields. Never reorder a legacy
  // or existing user column: this anchor is used only when adding new keys.
  let previousKeyID = clean && db.keyValues.some(item => item.key.id === schema.tasks.explicit)
    ? schema.tasks.explicit : primary(db).key.id
  for (const [key, spec] of entries) {
    const id = fields[key as keyof TaskFields]!
    const existing = db.keyValues.find(field => field.key.id === id)
    if (!existing) await request('av/addAttributeViewKey', { ...schema.tasks, keyID: id, keyName: spec.name, keyType: spec.type, keyIcon: '', previousKeyID })
    if ('options' in spec && (!existing || !existing.key.options?.length)) {
      await transaction([{ action: 'updateAttrViewColOptions', ...schema.tasks, id, data: spec.options }])
    }
    previousKeyID = id
  }
  const checked = await readDatabase(schema.tasks)
  if (entries.some(([key, spec]) => !checked.keyValues.some(({ key: actual }) =>
    actual.id === fields[key as keyof TaskFields] && actual.type === spec.type))) {
    throw new Error('任务总库属性回读失败，未完成迁移。')
  }
  return schema
}

export async function installSchema(schema: Schema, existingFiles: ReadonlySet<string>) {
  const { trees, tasks, edges, docID } = schema
  await setupDatabase(trees, docID, 'TaskTree 任务树', [
    { id: trees.legacyID, name: '原任务树 ID', type: 'text' },
  ], !existingFiles.has(trees.avID + '.json'))
  await setupDatabase(tasks, docID, 'TaskTree 任务总库', [
    { id: tasks.status, name: '状态', type: 'select', options: Object.values(statusOptions) },
    { id: tasks.explicit, name: '显式归属', type: 'relation', target: trees.avID },
    ...(tasks.effective ? [{ id: tasks.effective, name: membershipLabel, type: 'relation' as const, target: trees.avID }] : []),
    { id: tasks.document, name: '文档 ID（恢复用）', type: 'text' },
  ], !existingFiles.has(tasks.avID + '.json'))
  await setupDatabase(edges, docID, 'TaskTree 依赖', [
    { id: edges.tree, name: '任务树', type: 'relation', target: trees.avID },
    { id: edges.source, name: '前置任务', type: 'relation', target: tasks.avID },
    { id: edges.target, name: '后续任务', type: 'relation', target: tasks.avID },
    { id: edges.kind, name: '依赖类型', type: 'select', options: Object.values(kindOptions) },
    { id: edges.origin, name: '来源', type: 'select', options: Object.values(sourceOptions) },
    { id: edges.effective, name: '有效边（计算）', type: 'checkbox' },
    { id: edges.status, name: '前置状态', type: 'rollup', rollup: { relation: edges.source, field: tasks.status } },
  ], !existingFiles.has(edges.avID + '.json'))
}

export function readOption<T extends string>(options: Record<T, Option>, name: string | undefined, fallback: T): T {
  return (Object.keys(options) as T[]).find(key => options[key].name === name) ?? fallback
}

export type { Schema }
