import { nodeID, readDatabase, transaction } from './av'
import { checkpoint, schemaAttrs, verifySchema } from './av-schema'
import type { Schema } from './av-schema'
import { request } from './siyuan'

type ViewInfo = { revision: string; group?: { field?: string }; filters?: any[]; sorts?: any[] }

// The MCP view actions take an exact view ID and an optimistic revision; the
// older transaction filter actions address whichever view is currently active.
async function viewClient() {
  let serial = 1
  let session = ''
  async function rpc(method: string, params: unknown, notification = false): Promise<any> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
    if (session) headers['Mcp-Session-Id'] = session
    const response = await fetch('/mcp', { method: 'POST', headers, signal: AbortSignal.timeout(15000), body: JSON.stringify({ jsonrpc: '2.0', ...(notification ? {} : { id: serial++ }), method, params }) })
    if (!response.ok) throw new Error(`思源原生视图接口不可用（HTTP ${response.status}）。`)
    session ||= response.headers.get('Mcp-Session-Id') ?? ''
    if (notification) return
    const result = await response.json()
    if (result.error) throw new Error(result.error.message || '思源原生视图接口失败。')
    return result.result
  }
  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'TaskTree', version: '1.1.0' } })
  if (!session) throw new Error('思源原生视图接口没有提供会话。')
  await rpc('notifications/initialized', {}, true)
  const call = async (args: Record<string, unknown>): Promise<ViewInfo> => {
    const result = await rpc('tools/call', { name: 'database', arguments: args })
    const content = result?.content?.find((item: { type?: string }) => item.type === 'text')?.text
    if (result?.isError || !content) throw new Error(`思源原生视图配置失败：${content || '结果为空'}`)
    return JSON.parse(content).data as ViewInfo
  }
  return { call, close: () => fetch('/mcp', { method: 'DELETE', headers: { 'Mcp-Session-Id': session }, signal: AbortSignal.timeout(5000) }).catch(() => undefined) }
}

type Fields = NonNullable<Schema['calculation']>['fields']
type Entry = { id: string; done: boolean; created?: boolean }
type Preset = {
  name: string
  layout: 'kanban' | 'list' | 'calendar' | 'table'
  group?: string
  filters?: unknown[]
  sorts?: unknown[]
  show?: string[]
  hide?: string[]
}

function presets(f: Fields): Record<string, Preset> {
  const select = (column: string, content: string, operator = '=') => ({ column, operator, value: { type: 'select', mSelect: [{ content }] } })
  const checkbox = (column: string, checked: boolean) => ({ column, operator: '=', value: { type: 'checkbox', checkbox: { checked } } })
  const asc = (column: string) => ({ column, order: 'ASC' })
  const show = [f.link, f.effective, f.importance, f.due, f.duration]
  return {
    board: {
      name: '执行看板', layout: 'kanban', group: f.board, show: [f.link],
      hide: [f.document, f.explicit, f.execution, f.urgency, f.composite, f.manual, f.urgent],
    },
    list: {
      name: '下一步行动', layout: 'list', show,
      filters: [select(f.execution, '可执行'), checkbox(f.composite, false)],
      sorts: [asc(f.urgency), asc(f.importance), asc(f.due)],
    },
    calendar: { name: '任务计划', layout: 'calendar', show: [f.link, f.due] },
    blocked: { name: '被阻塞任务', layout: 'list', show: [...show, f.blockers], filters: [select(f.execution, '被阻塞')] },
    urgent: { name: '紧急任务', layout: 'list', show: [...show, f.urgency], filters: [checkbox(f.urgent, true), select(f.execution, '不适用', '!=')], sorts: [asc(f.due)] },
    priority: { name: '优先级', layout: 'list', show: [...show, f.priority], sorts: [{ column: f.priority, order: 'DESC' }, asc(f.due)] },
    completed: { name: '已完成任务', layout: 'list', show, filters: [select(f.status, '已完成')] },
    project: { name: '项目筛选', layout: 'table', group: f.effective },
  }
}

type Filter = { column?: string; filters?: Filter[] }
const hasFilters = (filters?: Filter[]): boolean => !!filters?.some(item => item.column || hasFilters(item.filters))

// Only called by explicit setup. V2 view IDs refer to another database and
// must survive unchanged, even when its defaults have been customized.
export async function initializeDefaultViews(initial: Schema): Promise<Schema> {
  if (!initial.calculation) throw new Error('任务计算库尚未就绪。')
  const { avID, blockID, fields } = initial.calculation
  const ref = { avID, blockID }
  const defaults = presets(fields)
  let schema = initial
  function withViews(entries: Record<string, Entry>): Schema {
    return { ...schema, calculation: { ...schema.calculation!, views: { ...schema.calculation?.views, ...entries } } }
  }
  const missing = Object.keys(defaults).filter(key => !initial.calculation?.views?.[key])
  if (missing.length) {
    const ids = Object.fromEntries(missing.map(key => [key, { id: nodeID(), done: false }]))
    schema = await checkpoint(schema, withViews(ids))
  }
  let client: Awaited<ReturnType<typeof viewClient>> | undefined
  try {
    for (const [kind, preset] of Object.entries(defaults)) {
      const entry = schema.calculation!.views![kind]!
      if (entry.done) continue
      const { name, layout, group, filters, sorts, show = [], hide = [] } = preset
      const db = await readDatabase(ref)
      let view = db.views.find(item => item.id === entry.id)
      let created = false
      if (!view && entry.created) {
        // A user deleted this view before setup could finish.
        schema = await checkpoint(schema, withViews({ [kind]: { ...entry, done: true } }))
        continue
      }
      if (!view) {
        const matches = db.views.filter(candidate => candidate.name === name)
        if (matches.length) {
          if (matches.length === 1 && matches[0].type === layout) {
            schema = await checkpoint(schema, withViews({ [kind]: { id: matches[0].id, done: true } }))
          }
          continue
        }
        client ??= await viewClient()
        const attrs = await request<Record<string, string>>('attr/getBlockAttrs', { id: blockID })
        // A recreated AV starts with a new table, while the carrier may
        // still remember the active view of the lost file.
        const selected = attrs['custom-sy-av-view']
        const active = schema.v3Pending === 'rebuild' && !db.views.some(item => item.id === selected)
          ? db.views[0]?.id : selected || db.views[0]?.id
        if (!db.views.some(item => item.id === active)) throw new Error('无法确认任务计算库当前视图。')
        const marked = withViews({ [kind]: { ...entry, created: true } })
        await verifySchema(schema)
        // Creating a view selects it. Restore the user's active view and mark
        // creation together, so retries never resurrect a deleted view.
        await transaction([
          { action: 'addAttrViewView', ...ref, id: entry.id, name, layout },
          ...hide.map(id => ({ action: 'setAttrViewColHidden', ...ref, viewID: entry.id, id, data: true })),
          ...show.map(id => ({ action: 'setAttrViewColHidden', ...ref, viewID: entry.id, id, data: false })),
          ...(layout === 'calendar' ? [{ action: 'setAttrViewCalendar', ...ref, viewID: entry.id, data: { dateKeyID: fields.scheduled, weekStart: 1 } }] : []),
          { action: 'setAttrViewBlockView', ...ref, id: active },
          { action: 'setAttrs', id: schema.docID, data: JSON.stringify(schemaAttrs(marked)) },
        ])
        schema = await verifySchema(marked)
        view = (await readDatabase(ref)).views.find(item => item.id === entry.id)
        if (!view || (layout === 'calendar' && view.calendar?.settings?.dateKeyID !== fields.scheduled)) {
          throw new Error(`创建原生视图「${name}」失败。`)
        }
        created = true
      }
      if (view.type !== layout) throw new Error(`原生视图「${name}」布局已改变，已保留用户配置。`)
      client ??= await viewClient()
      const args = { id: avID, blockID, viewID: entry.id }
      let info = await client.call({ action: 'view_get', ...args })
      if (group && (created || !info.group?.field) && info.group?.field !== group) {
        info = await client.call({ action: 'view_group_set', ...args, revision: info.revision, group: { field: group } })
      }
      if (filters && !hasFilters(info.filters)) {
        info = await client.call({ action: 'view_filters_set', ...args, revision: info.revision, filters })
      }
      if (sorts && !info.sorts?.length) {
        await client.call({ action: 'view_sorts_set', ...args, revision: info.revision, sorts })
      }
      schema = await checkpoint(schema, withViews({ [kind]: { ...schema.calculation!.views![kind]!, done: true } }))
    }
  } finally {
    await client?.close()
  }
  return schema
}
