import { nodeID, setupDatabase } from './av'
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
  recovering?: boolean
  excluded?: Record<string, string[]>
  tasks: DatabaseRef & { document: string; status: string; explicit: string; effective: string }
  trees: DatabaseRef & { legacyID: string }
  edges: DatabaseRef & {
    tree: string; source: string; target: string; kind: string; origin: string; effective: string; status: string
  }
}

function newSchema(docID: string): Schema {
  return {
    version: 1, docID, ready: false,
    tasks: { ...table(), document: nodeID(), status: nodeID(), explicit: nodeID(), effective: nodeID() },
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
  const shape = newSchema(docID)
  if (schema.excluded !== undefined && (typeof schema.excluded !== 'object' || schema.excluded === null || Array.isArray(schema.excluded) ||
    Object.entries(schema.excluded).some(([id, docs]) => !id || !Array.isArray(docs) || docs.some(doc => typeof doc !== 'string' || !idPattern.test(doc))))) {
    throw new Error('TaskTree 排除规则配置无效。')
  }
  if (schema.version !== 1 || schema.docID !== docID || typeof schema.ready !== 'boolean' ||
    (schema.recovering !== undefined && typeof schema.recovering !== 'boolean') ||
    fields.some(key => !schema[key] || Object.keys(shape[key]).some(field =>
      !idPattern.test((schema[key] as unknown as Record<string, string>)[field])))) {
    throw new Error('TaskTree 数据库配置无效。')
  }
  return schema
}

export async function readSchema(docID: string) {
  const attrs = await request<Record<string, string>>('attr/getBlockAttrs', { id: docID })
  if (!attrs?.[schemaAttr]) throw new Error('TaskTree 数据库配置缺失。请检查数据库文档是否已打开或恢复。')
  return parseSchema(docID, attrs[schemaAttr])
}

// SiYuan keeps deleted documents in history. Restore the original document so
// existing database IDs, custom views, and edits made outside TaskTree survive.
export async function restoreSchemaFromHistory(docID?: string, backup?: { schema: Schema; databases: Record<'trees' | 'tasks' | 'edges', unknown> }) {
  type Item = { id: string; title: string; path: string }
  const query = docID || dashboardTitle
  const args = { query, op: 'delete', type: 3 }
  const history = await request<{ histories: string[] }>('history/searchHistory', { ...args, page: 1 })
  const candidates = new Map<string, { item: Item; schema: Schema }>()
  for (const created of history.histories ?? []) {
    const { items } = await request<{ items: Item[] }>('history/getHistoryItems', { ...args, created })
    for (const item of items ?? []) {
      if ((docID && item.id !== docID) || (!docID && item.title !== dashboardTitle) || candidates.has(item.id)) continue
      const raw = await jsonFile(item.path).load() as { ID?: string; Properties?: Record<string, string> } | null
      const encoded = raw?.Properties?.[schemaAttr]
      if (raw?.ID !== item.id || !encoded) continue
      const decoded = encoded.replace(/&#(\d+);|&quot;|&amp;|&lt;|&gt;/g, (entity, number: string | undefined) =>
        number ? String.fromCodePoint(Number(number)) : ({ '&quot;': '"', '&amp;': '&', '&lt;': '<', '&gt;': '>' }[entity] ?? entity))
      try { candidates.set(item.id, { item, schema: parseSchema(item.id, decoded) }) } catch { continue }
    }
  }
  if (candidates.size > 1) throw new Error('找到多篇已删除的 TaskTree 数据库文档，请在思源历史中恢复所需的一篇。')
  const candidate = [...candidates.values()][0]
  if (!candidate) return undefined
  const { item, schema } = candidate
  const historyRoot = item.path.split('/').slice(0, 3).join('/')
  for (const role of ['trees', 'tasks', 'edges'] as const) {
    const id = schema[role].avID
    const live = jsonFile(`/data/storage/av/${id}.json`)
    if (await live.load()) continue
    const historyPath = `${historyRoot}/storage/av/${id}.json`
    const historic = await jsonFile(historyPath).load() as { id?: string } | null
    if (historic?.id === id) {
      await request('history/rollbackAttributeViewHistory', { historyPath })
    } else if (backup?.schema[role].avID === id) {
      await live.save(backup.databases[role])
    } else {
      // Do not restore a document pointing at missing AVs; another recovery
      // path may still be able to reconstruct a coherent workspace.
      return undefined
    }
  }
  await request('history/rollbackDocHistory', { historyPath: item.path })
  for (let attempt = 0; attempt < 10; attempt++) {
    const attrs = await request<Record<string, string>>('attr/getBlockAttrs', { id: item.id })
    if (attrs?.[schemaAttr]) return parseSchema(item.id, attrs[schemaAttr])
    await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)))
  }
  throw new Error('思源尚未完成数据库文档恢复，请稍后刷新。')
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
    if (!document || !status || !explicit || !effective || !trees || !legacyID || effective.relation?.avID !== trees.id) continue
    for (const edges of databases.filter(db => db.name === 'TaskTree 依赖')) {
      const tree = field(edges, '任务树', 'relation'), source = field(edges, '前置任务', 'relation')
      const target = field(edges, '后续任务', 'relation'), kind = field(edges, '依赖类型', 'select')
      const origin = field(edges, '来源', 'select'), active = field(edges, '有效边（计算）', 'checkbox')
      const rollup = field(edges, '前置状态', 'rollup')
      if (!tree || !source || !target || !kind || !origin || !active || !rollup ||
          tree.relation?.avID !== trees.id || source.relation?.avID !== tasks.id || target.relation?.avID !== tasks.id) continue
      const rowIDs = new Set(tasks.keyValues.flatMap(item => (item.values ?? []).map(value => value.blockID)))
      candidates.push({ score: rememberedRows.filter(id => rowIDs.has(id)).length, schema: {
        version: 1, docID: nodeID(), ready: false,
        trees: { avID: trees.id, blockID: nodeID(), legacyID: legacyID.id },
        tasks: { avID: tasks.id, blockID: nodeID(), document: document.id, status: status.id, explicit: explicit.id, effective: effective.id },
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
  for (let attempt = 0; attempt < 6; attempt++) {
    const records = await request<{ block_id: string }[] | null>('query/sql', {
      stmt: `SELECT DISTINCT block_id FROM attributes WHERE name = ${quote(schemaAttr)} LIMIT 2`,
    })
    if ((records?.length ?? 0) > 1) throw new Error('找到多个 TaskTree 数据库文档，请保留实际使用的配置。')
    if (!records?.[0]) return undefined
    const id = records[0].block_id
    const attrs = await request<Record<string, string>>('attr/getBlockAttrs', { id })
    if (attrs?.[schemaAttr]) return parseSchema(id, attrs[schemaAttr])
    // Deletion and history rollback can briefly leave an old SQL index entry.
    await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)))
  }
  return undefined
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
  const schema = newSchema(docID)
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

export async function installSchema(schema: Schema) {
  const { trees, tasks, edges, docID } = schema
  await setupDatabase(trees, docID, 'TaskTree 任务树', [
    { id: trees.legacyID, name: '原任务树 ID', type: 'text' },
  ])
  await setupDatabase(tasks, docID, 'TaskTree 任务总库', [
    { id: tasks.status, name: '状态', type: 'select', options: Object.values(statusOptions) },
    { id: tasks.explicit, name: '显式归属', type: 'relation', target: trees.avID },
    { id: tasks.effective, name: membershipLabel, type: 'relation', target: trees.avID },
    { id: tasks.document, name: '文档 ID（恢复用）', type: 'text' },
  ])
  await setupDatabase(edges, docID, 'TaskTree 依赖', [
    { id: edges.tree, name: '任务树', type: 'relation', target: trees.avID },
    { id: edges.source, name: '前置任务', type: 'relation', target: tasks.avID },
    { id: edges.target, name: '后续任务', type: 'relation', target: tasks.avID },
    { id: edges.kind, name: '依赖类型', type: 'select', options: Object.values(kindOptions) },
    { id: edges.origin, name: '来源', type: 'select', options: Object.values(sourceOptions) },
    { id: edges.effective, name: '有效边（计算）', type: 'checkbox' },
    { id: edges.status, name: '前置状态', type: 'rollup', rollup: { relation: edges.source, field: tasks.status } },
  ])
}

export function readOption<T extends string>(options: Record<T, Option>, name: string | undefined, fallback: T): T {
  return (Object.keys(options) as T[]).find(key => options[key].name === name) ?? fallback
}

export type { Schema }
