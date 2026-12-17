import { nodeID, readDatabase, transaction } from './av'
import { saveSchema, schemaAttrs } from './av-schema'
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

const names = { board: '执行看板', list: '下一步行动', calendar: '任务计划' } as const
const layouts = { board: 'kanban', list: 'list', calendar: 'calendar' } as const

// Persist IDs before creating anything. Completed entries are never recreated,
// so user deletion and later customizations survive normal refreshes.
export async function initializeDefaultViews(initial: Schema): Promise<Schema> {
  let schema = initial
  if (!schema.taskFields?.board) throw new Error('任务字段尚未就绪。')
  if (!schema.defaultViews) {
    const db = await readDatabase(schema.tasks)
    const table = db.views.length === 1 ? db.views[0] : undefined
    const filterLeaves = (filters: any[]): any[] => filters.flatMap(filter => filter.filters?.length ? filterLeaves(filter.filters) : filter.column ? [filter] : [])
    if (table?.table && ['表格', 'Table'].includes(table.name) && table.pageSize === 50 && !table.hideAttrViewName && !table.sorts?.length && !table.group && !filterLeaves(table.filters ?? []).length &&
      !table.conditionalColors?.length && table.table.columns.every(column => !column.hidden && !column.width && !column.pin && !column.wrap && !column.align)) {
      const internal = [schema.tasks.document, schema.tasks.explicit, schema.taskFields.execution, schema.taskFields.blockers, schema.taskFields.urgency, schema.taskFields.composite, schema.taskFields.board]
      await transaction([{ action: 'setAttrViewViewName', ...schema.tasks, id: table.id, data: '任务清单' },
        ...internal.map(id => ({ action: 'setAttrViewColHidden', ...schema.tasks, viewID: table.id, id, data: true }))])
    }
    schema = { ...schema, defaultViews: {
      board: { id: nodeID(), done: false }, list: { id: nodeID(), done: false }, calendar: { id: nodeID(), done: false },
    } }
    await saveSchema(schema)
  }
  let client: Awaited<ReturnType<typeof viewClient>> | undefined
  try {
    for (const kind of ['board', 'list', 'calendar'] as const) {
      const entry = schema.defaultViews![kind]
      if (entry.done) continue
      let db = await readDatabase(schema.tasks)
      let view = db.views.find(item => item.id === entry.id)
      let created = false
      const fields = schema.taskFields!
      if (!view && entry.created) {
        // A previously created view has been removed. Treat this as user
        // deletion even if its initial configuration was interrupted.
        schema = { ...schema, defaultViews: { ...schema.defaultViews!, [kind]: { ...entry, done: true } } }
        await saveSchema(schema)
        continue
      }
      if (!view) {
        const matches = db.views.filter(candidate => candidate.name === names[kind])
        if (matches.length) {
          // Older builds can leave a usable default view without its marker.
          // Record an unambiguous, compatible view as already configured. Never
          // edit it based on its name, wipe its options or switch the active view.
          if (matches.length === 1 && matches[0].type === layouts[kind]) {
            schema = { ...schema, defaultViews: { ...schema.defaultViews!, [kind]: { id: matches[0].id, done: true } } }
            await saveSchema(schema)
          }
          // An ambiguous or incompatible name must not block other defaults.
          continue
        }
        client ??= await viewClient()
        const attrs = await request<Record<string, string>>('attr/getBlockAttrs', { id: schema.tasks.blockID })
        const active = attrs['custom-sy-av-view'] || db.views[0]?.id
        if (!active) throw new Error('无法确认任务清单当前视图。')
        // Creation, initial presentation, and restoring the carrier are
        // submitted together because SiYuan selects a newly added view.
        const hidden = [schema.tasks.document, schema.tasks.explicit, fields.execution, fields.urgency, fields.composite]
        const visible = kind === 'list' ? [schema.tasks.effective, fields.importance, fields.due, fields.duration] : kind === 'calendar' ? [fields.due] : []
        const presentation = [
          ...(kind === 'board' ? hidden.map(id => ({ action: 'setAttrViewColHidden', ...schema.tasks, viewID: entry.id, id, data: true })) : []),
          ...visible.map(id => ({ action: 'setAttrViewColHidden', ...schema.tasks, viewID: entry.id, id, data: false })),
          ...(kind === 'calendar' ? [{ action: 'setAttrViewCalendar', ...schema.tasks, viewID: entry.id, data: { dateKeyID: fields.scheduled, weekStart: 1 } }] : []),
        ]
        const marked = { ...schema, defaultViews: { ...schema.defaultViews!, [kind]: { ...entry, created: true } } }
        await transaction([
          { action: 'addAttrViewView', ...schema.tasks, id: entry.id, name: names[kind], layout: layouts[kind] },
          ...presentation,
          { action: 'setAttrViewBlockView', ...schema.tasks, id: active },
          // SiYuan writes the database block immediately; load the document
          // for setAttrs only afterward to avoid a stale transaction source.
          { action: 'setAttrs', id: schema.docID, data: JSON.stringify(schemaAttrs(marked)) },
        ])
        schema = marked
        db = await readDatabase(schema.tasks)
        view = db.views.find(item => item.id === entry.id)
        if (!view) throw new Error(`创建原生视图「${names[kind]}」失败。`)
        created = true
      }
      if (view.type !== layouts[kind]) throw new Error(`原生视图「${names[kind]}」布局已改变，已保留用户配置。`)
      client ??= await viewClient()
      const args = { id: schema.tasks.avID, blockID: schema.tasks.blockID, viewID: entry.id }
      let info = await client.call({ action: 'view_get', ...args })
      if (kind === 'board') {
        // New kanban views choose the first select by default. Respect any
        // other field a user chose while initialization was interrupted.
        if ((created || !info.group?.field) && info.group?.field !== schema.tasks.status) {
          info = await client.call({ action: 'view_group_set', ...args, revision: info.revision, group: { field: schema.tasks.status } })
        }
      } else if (kind === 'list') {
        const leaves = (filters: any[]): any[] => filters.flatMap(filter => filter.filters?.length ? leaves(filter.filters) : filter.column ? [filter] : [])
        if (!leaves(info.filters ?? []).length) {
          info = await client.call({ action: 'view_filters_set', ...args, revision: info.revision, filters: [
            { column: fields.execution, operator: '=', value: { type: 'select', mSelect: [{ content: '可执行' }] } },
            { column: fields.composite, operator: '=', value: { type: 'checkbox', checkbox: { checked: false } } },
          ] })
        }
        if (!info.sorts?.length) {
          info = await client.call({ action: 'view_sorts_set', ...args, revision: info.revision, sorts: [
            { column: fields.urgency, order: 'ASC' }, { column: fields.importance, order: 'ASC' }, { column: fields.due, order: 'ASC' },
          ] })
        }
      } else {
        const dateKey = view.calendar?.settings?.dateKeyID
        // A different user-selected date field must never be replaced.
        if (!created && (!dateKey || dateKey === db.keyValues.find(field => field.key.type === 'date')?.key.id) && dateKey !== fields.scheduled) await transaction([{ action: 'setAttrViewCalendar', ...schema.tasks, viewID: entry.id, data: { ...view.calendar?.settings, dateKeyID: fields.scheduled, weekStart: view.calendar?.settings?.weekStart ?? 1 } }])
      }
      const visible = kind === 'list' ? [schema.tasks.effective, fields.importance, fields.due, fields.duration] : kind === 'calendar' ? [fields.due] : []
      const columns = kind === 'list' ? view.list?.columns : view.calendar?.columns
      // Only change untouched defaults on an interrupted initialization. Once
      // done, later refreshes never change the user's presentation settings.
      if (!created && visible.length && visible.every(id => columns?.find(column => column.id === id)?.hidden)) {
        await transaction(visible.map(id => ({ action: 'setAttrViewColHidden', ...schema.tasks, viewID: entry.id, id, data: false })))
      }
      if (kind === 'board') {
        const hidden = [schema.tasks.document, schema.tasks.explicit, fields.execution, fields.urgency, fields.composite]
        if (!created && hidden.every(id => view.kanban?.fields?.some(field => field.id === id && !field.hidden))) {
          await transaction(hidden.map(id => ({ action: 'setAttrViewColHidden', ...schema.tasks, viewID: entry.id, id, data: true })))
        }
      }
      schema = { ...schema, defaultViews: { ...schema.defaultViews!, [kind]: { ...schema.defaultViews![kind], done: true } } }
      await saveSchema(schema)
    }
  } finally {
    await client?.close()
  }
  return schema
}
