import { removedMemberships } from './membership'
import { verifyOperations } from './native-verification'
import { isEmptyLocalWorkspace, isUntouchedStarterDocument, starterTitle } from './first-install'
import { insertRows, nodeID, primary, readDatabase, relationCell, removeRows, rows, selectCell, textCell, transaction, updateCell, checkboxCell } from './av'
import type { Cell, DatabaseRef, Operation, Row } from './av'
import { createSchema, findOrphanedSchema, findSchema, installSchema, kindOptions, migrateTaskFields, readOption, readSchema, saveSchema, sourceOptions, statusOptions } from './av-schema'
import type { Schema } from './av-schema'
import { formatDashboard } from './av-dashboard'
import { aggregateTasks, constraintEdges, parseWorkspace, withSubtasks } from './graph'
import type { Dependency, Point, TaskDocument, TaskStatus, TaskTree, Workspace } from './graph'
import { documentValidity, jsonFile, pluginStorage, readDirectory, readTreeDocuments, request } from './siyuan'
import { pruneDeletedDocuments } from './deleted-documents'
import { attributeCell, readTaskAttributes } from './task-attributes'
import type { TaskAttributes } from './task-attributes'
import { boardStatus, executionByTree, urgency } from './execution'
import { initializeDefaultViews } from './native-views'

type Origin = keyof typeof sourceOptions
type StoredEdge = Dependency & { tree: string; origin: Origin }
type TreeLayout = Pick<TaskTree, 'viewport' | 'layout' | 'childPositions' | 'collapsed'> & { positions: Record<string, Point> }
type Layouts = Record<string, TreeLayout>
type Documents = Map<string, TaskDocument>
class UnconfirmedDocuments extends Error {
  constructor(count: number) {
    super(`有 ${count} 篇任务文档暂时无法确认。已保留任务和依赖，画布可查看；TaskTree 暂停写入和刷新派生字段。请检查思源索引、同步和笔记本状态后刷新。`)
  }
}
const databaseRoles = ['trees', 'tasks', 'edges'] as const
const validID = /^\d{14}-[a-z0-9]{7}$/
const relation = (row: Row, key: string) => row.cells.get(key)?.relation?.blockIDs ?? []
const text = (row: Row, key: string) => row.cells.get(key)?.text?.content ?? ''
const option = (row: Row, key: string) => row.cells.get(key)?.mSelect?.[0]?.content
const edgeKey = ({ tree, source, target, origin }: StoredEdge) => JSON.stringify([tree, source, target, origin])
const sameSet = (left: string[], right: string[]) =>
  left.length === right.length && right.every(id => left.includes(id))

function hasConfiguredFields(spec: Schema[typeof databaseRoles[number]], database: Awaited<ReturnType<typeof readDatabase>>) {
  return Object.entries(spec).every(([key, id]) => key === 'avID' || key === 'blockID' ||
    database.keyValues.some(field => field?.key?.id === id))
}

async function snapshot(schema: Schema) {
  const [trees, tasks, edges] = await Promise.all(databaseRoles.map(role => readDatabase(schema[role])))
  const databases = { trees, tasks, edges }
  for (const role of databaseRoles) {
    if (!hasConfiguredFields(schema[role], databases[role])) throw new Error('TaskTree 数据库缺少配置中的字段。')
  }
  const { tasks: taskRef, trees: treeRef, edges: edgeRef } = schema
  const relations = [
    [databases.tasks, taskRef.explicit, treeRef.avID], [databases.tasks, taskRef.effective, treeRef.avID],
    [databases.edges, edgeRef.tree, treeRef.avID], [databases.edges, edgeRef.source, taskRef.avID],
    [databases.edges, edgeRef.target, taskRef.avID],
  ] as const
  for (const [db, id, target] of relations) {
    const field = db.keyValues.find(item => item.key.id === id)?.key
    if (field?.type !== 'relation' || field.relation?.avID !== target) {
      throw new Error('TaskTree 原生关联字段或指向的数据库已改变，请检查配置。')
    }
  }
  return databases
}

export function readWorkspace(schema: Schema, data: Awaited<ReturnType<typeof snapshot>>, layouts: Layouts) {
  const treePrimary = primary(data.trees).key.id
  const taskPrimary = primary(data.tasks).key.id
  const edgePrimary = primary(data.edges).key.id
  const treeRows = new Map<string, Row>()
  const tasks = new Map<string, Row>()
  const edges = new Map<string, Row>()
  const orphanEdges: Row[] = []
  const treeIDs = new Map<string, string>()
  const docIDs = new Map<string, string>()
  const byTree = new Map<string, TaskTree>()
  const statuses = new Map<string, TaskStatus>()
  const allTaskRows = rows(data.tasks)

  for (const row of rows(data.trees).values()) {
    const id = text(row, schema.trees.legacyID) || row.id
    const name = row.cells.get(treePrimary)?.block?.content?.trim()
    if (!name) continue
    if (byTree.has(id)) throw new Error('TaskTree 数据库中存在重复的任务树 ID。')
    treeIDs.set(row.id, id)
    treeRows.set(id, row)
    byTree.set(id, { ...layouts[id], id, name, nodes: [], edges: [] })
  }
  for (const row of allTaskRows.values()) {
    const block = row.cells.get(taskPrimary)?.block
    // The native binding is authoritative. A remembered document ID cannot
    // recreate a binding which the user may have explicitly removed.
    const docID = block?.id
    if (!docID || !validID.test(docID) || (block?.refSubtype && block.refSubtype !== 'd')) continue
    if (tasks.has(docID)) throw new Error('TaskTree 数据库中存在重复的文档绑定。')
    tasks.set(docID, row)
    docIDs.set(row.id, docID)
    const status = option(row, schema.tasks.status)
    if (status && !Object.values(statusOptions).some(value => value.name === status)) {
      throw new Error('任务总库存在无法识别的状态，请检查原生状态选项后刷新。')
    }
    statuses.set(docID, readOption(statusOptions, option(row, schema.tasks.status), 'todo'))
    for (const treeItem of new Set(relation(row, schema.tasks.explicit))) {
      const tree = byTree.get(treeIDs.get(treeItem) ?? '')
      if (!tree) continue
      const point = layouts[tree.id]?.positions?.[docID] ?? tree.childPositions?.[docID] ?? { x: 0, y: tree.nodes.length * 108 }
      tree.nodes.push({ docId: docID, title: block?.content || '不可用文档', ...point })
    }
  }
  for (const tree of byTree.values()) {
    const order = new Map(Object.keys(layouts[tree.id]?.positions ?? {}).map((id, index) => [id, index]))
    tree.nodes.sort((a, b) => (order.get(a.docId) ?? Infinity) - (order.get(b.docId) ?? Infinity))
  }
  for (const row of rows(data.edges).values()) {
    const [treeItem, ...otherTrees] = relation(row, schema.edges.tree)
    const [sourceItem, ...otherSources] = relation(row, schema.edges.source)
    const [targetItem, ...otherTargets] = relation(row, schema.edges.target)
    const id = treeIDs.get(treeItem)
    const source = docIDs.get(sourceItem)
    const target = docIDs.get(targetItem)
    const tree = byTree.get(id ?? '')
    const mismatch = !!schema.edgeDocuments && (
      (!!text(row, schema.edgeDocuments.source) && text(row, schema.edgeDocuments.source) !== source) ||
      (!!text(row, schema.edgeDocuments.target) && text(row, schema.edgeDocuments.target) !== target))
    const kindName = option(row, schema.edges.kind)
    const unknownKind = kindName !== kindOptions.soft.name && kindName !== kindOptions.hard.name
    if (!tree || !source || !target || source === target || otherTrees.length || otherSources.length || otherTargets.length || mismatch || unknownKind) {
      orphanEdges.push(row)
      // Never infer an endpoint from the auxiliary document ID. An unknown
      // target conservatively affects every member of the known tree; when
      // the tree itself is unclear, it affects all trees.
      if (option(row, schema.edges.kind) !== kindOptions.soft.name) {
        const affected = tree && !otherTrees.length ? [tree] : [...byTree.values()]
        for (const item of affected) (item.unresolvedHard ??= []).push({ id: row.id, ...(target && !otherTargets.length ? { target } : {}) })
      }
      continue
    }
    const sourceName = option(row, schema.edges.origin)
    if (sourceName && !Object.values(sourceOptions).some(item => item.name === sourceName)) {
      throw new Error('依赖来源无法识别，已保留原生关系，请检查依赖清单。')
    }
    const origin = readOption<Origin>(sourceOptions, option(row, schema.edges.origin), 'manual')
    const kind = readOption(kindOptions, option(row, schema.edges.kind), 'soft')
    const key = edgeKey({ tree: tree.id, source, target, kind, origin })
    if (edges.has(key)) throw new Error('TaskTree 数据库中存在重复的树内依赖。')
    edges.set(key, row)
    if (origin === 'manual') tree.edges.push({ source, target, kind })
    if (origin === 'override') (tree.childKinds ??= {})[target + ':' + source] = kind
  }
  return {
    workspace: { version: 1, trees: [...byTree.values()] } as Workspace,
    treeRows, tasks, allTaskRows, edges, orphanEdges, statuses, treePrimary, taskPrimary, edgePrimary,
  }
}

// Compare the source cells used by a planned write. Derived cells may change
// independently and are deliberately excluded from this conflict check.
function businessFingerprint(schema: Schema, current: ReturnType<typeof readWorkspace>, changingStatusRow?: string) {
  const cells = (row: Row, keys: (string | undefined)[]) => keys.map(key => {
    const cell = key ? row.cells.get(key) : undefined
    // SiYuan touches the primary cell timestamps when any field in its row
    // changes. Preserve the document binding and title when checking our write.
    if (row.id === changingStatusRow && key === current.taskPrimary && cell?.block) {
      const { id, content, refSubtype } = cell.block
      return [cell.id, id, content, refSubtype, cell.isDetached]
    }
    return cell ?? null
  })
  const ordered = (entries: [string, unknown][]) => entries.sort(([a], [b]) => a.localeCompare(b))
  return JSON.stringify({
    trees: ordered([...current.treeRows].map(([id, row]) => [id, [row.id, ...cells(row, [current.treePrimary, schema.trees.legacyID])]])),
    tasks: ordered([...current.allTaskRows].map(([id, row]) => [id, cells(row, [current.taskPrimary, id === changingStatusRow ? undefined : schema.tasks.status, schema.tasks.explicit, schema.tasks.effective, schema.tasks.document,
      schema.taskFields?.importance, schema.taskFields?.scheduled, schema.taskFields?.due, schema.taskFields?.duration])])),
    edges: ordered([...current.edges.values(), ...current.orphanEdges].map(row => [row.id,
      cells(row, [schema.edges.tree, schema.edges.source, schema.edges.target, schema.edges.kind, schema.edges.origin, schema.edgeDocuments?.source, schema.edgeDocuments?.target])])),
  })
}

export function planUpdates(schema: Schema, current: ReturnType<typeof readWorkspace>, workspace: Workspace, docs: Documents,
  writeSources: boolean, migrate: boolean) {
  const operations: Operation[] = []
  const treeRows = new Map(current.treeRows)
  const taskRows = new Map(current.tasks)
  const initializeStatus = new Set<string>()
  const statuses = new Map(current.statuses)

  function insert(ref: DatabaseRef, id: string, document?: TaskDocument, title?: string): Row {
    operations.push(insertRows(ref, [{ id: document?.id ?? id, itemID: id, content: title, isDetached: !document }]))
    return { id, cells: new Map<string, Cell>() }
  }

  function set(ref: DatabaseRef, row: Row, key: string, value: Cell) {
    operations.push(updateCell(ref, row, key, value))
  }

  function setRelation(ref: DatabaseRef, row: Row, key: string, ids: string[]) {
    if (!sameSet(relation(row, key), ids)) set(ref, row, key, relationCell(ids))
  }

  for (const tree of workspace.trees) {
    let row = treeRows.get(tree.id)
    if (!row) {
      row = insert(schema.trees, validID.test(tree.id) ? tree.id : nodeID(), undefined, tree.name)
      treeRows.set(tree.id, row)
      if (row.id !== tree.id) set(schema.trees, row, schema.trees.legacyID, textCell(tree.id))
    } else if (writeSources && row.cells.get(current.treePrimary)?.block?.content !== tree.name) {
      set(schema.trees, row, current.treePrimary, { type: 'block', isDetached: true, block: { content: tree.name } })
    }
  }

  const explicit = new Map<string, string[]>()
  const effective = new Map<string, string[]>()
  const required = new Map<string, string>()
  // Use actual memberships for both composition and native row lifetime.
  const projected: TaskTree[] = []
  const globalTasks = new Map<string, TaskDocument>()
  const targetEdges = new Map<string, { edge: StoredEdge; effective: boolean }>()
  for (const tree of workspace.trees) {
    const treeItem = treeRows.get(tree.id)!.id
    const graph = withSubtasks(tree, [...docs.values()])
    projected.push(graph)
    const missing = new Map((tree.missingDocuments ?? []).map(doc => [doc.id, doc]))
    for (const node of graph.nodes) {
      const doc = docs.get(node.docId) ?? missing.get(node.docId)
      if (doc) globalTasks.set(node.docId, docs.has(node.docId) ? doc : { ...doc, missing: true })
      required.set(node.docId, node.title)
      effective.set(node.docId, [...(effective.get(node.docId) ?? []), treeItem])
      if (!node.automatic) explicit.set(node.docId, [...(explicit.get(node.docId) ?? []), treeItem])
    }
    function record(edge: Dependency, origin: Origin, active: boolean) {
      required.set(edge.source, required.get(edge.source) || edge.source)
      required.set(edge.target, required.get(edge.target) || edge.target)
      const stored = { source: edge.source, target: edge.target, kind: edge.kind, tree: tree.id, origin }
      targetEdges.set(edgeKey(stored), { edge: stored, effective: active })
    }
    const activeManual = new Set(constraintEdges(graph).filter(edge => !edge.hierarchy).map(edge => edge.source + ':' + edge.target))
    const activeParent = new Set(graph.edges.filter(edge => edge.hierarchy).map(edge => edge.source + ':' + edge.target))
    for (const edge of tree.edges) record(edge, 'manual', activeManual.has(edge.source + ':' + edge.target))
    for (const [parentChild, kind] of Object.entries(tree.childKinds ?? {})) {
      const [target, source] = parentChild.split(':')
      if (validID.test(target) && validID.test(source)) {
        record({ source, target, kind }, 'override', activeParent.has(source + ':' + target))
      }
    }

  }

  const knownTreeItems = new Set([...treeRows.values()].map(row => row.id))
  const removedTasks = new Set<string>()
  if (writeSources && !migrate) {
    const lost = removedMemberships(current.workspace, workspace, [...docs.values()])
    for (const [id, row] of current.tasks) {
      const lostTrees = lost.get(id)
      if (!lostTrees) continue
      const explicitItems = relation(row, schema.tasks.explicit)
      const previousItems = [...explicitItems, ...relation(row, schema.tasks.effective)]
      // Only retire a previously enrolled row during an explicit edit.
      // Dormant edges do not keep it alive; resolved incident edges are
      // removed below with the row, while unrelated or ambiguous data stays.
      if (effective.has(id) || previousItems.some(item => !knownTreeItems.has(item)) ||
        ![...lostTrees].some(treeId => previousItems.includes(treeRows.get(treeId)!.id))) continue
      removedTasks.add(row.id)
      taskRows.delete(id)
      required.delete(id)
      statuses.delete(id)
    }
  }

  for (const [id, title] of required) {
    const doc = docs.get(id)
    let row = taskRows.get(id)
    if (!row) {
      if (!doc) continue
      row = insert(schema.tasks, nodeID(), doc, doc ? undefined : title)
      taskRows.set(id, row)
    }
    if (!text(row, schema.tasks.document)) set(schema.tasks, row, schema.tasks.document, textCell(id))
    if (!statuses.has(id) || (migrate && !option(row, schema.tasks.status))) {
      const status = migrate ? doc?.status ?? 'todo' : 'todo'
      initializeStatus.add(id)
      statuses.set(id, status)
    }
  }
  const input = Object.fromEntries([...globalTasks].map(([id, doc]) => [id, {
    // An unavailable document cannot prove completion. Keep its stored status
    // for recovery but conservatively count it as unfinished until it returns.
    ...doc, status: doc.missing ? 'todo' : statuses.get(id) ?? 'todo',
  }]))
  const statusChanges: { id: string; before: TaskStatus; after: TaskStatus }[] = []
  const aggregates = aggregateTasks(input, projected)
  for (const [id, aggregate] of Object.entries(aggregates)) {
    if (!aggregate.composite) continue
    const before = statuses.get(id) ?? 'todo'
    // A completed parent may be archived independently. Reopening a child
    // makes the parent active again, so its computed status replaces archive.
    const after = before === 'archived' && aggregate.status === 'done' ? 'archived' : aggregate.status
    const row = taskRows.get(id)
    if (!row || before === after) continue
    statusChanges.push({ id, before, after })
    initializeStatus.add(id)
    statuses.set(id, after)
  }
  // A new composite may immediately be doing or done. Emit the final value
  // once, so verification never expects both a default and its replacement.
  for (const id of initializeStatus) {
    set(schema.tasks, taskRows.get(id)!, schema.tasks.status, selectCell(statusOptions[statuses.get(id)!]))
  }
  if (schema.taskFields) {
    const fields = schema.taskFields
    const execution = executionByTree(projected, input, aggregates)
    const executionOptions = { executable: { name: '可执行', color: '4' }, blocked: { name: '被阻塞', color: '6' }, 'not-applicable': { name: '不适用', color: '1' } }
    const urgencyOptions = { overdue: { name: '逾期', color: '6' }, urgent: { name: '紧急', color: '5' }, approaching: { name: '临近', color: '3' }, later: { name: '暂不紧急', color: '1' } }
    for (const [id, row] of taskRows) {
      // Rows without an effective tree must not retain a stale executable flag.
      const result = execution[id]?.global ?? { status: 'not-applicable' as const, blockers: [] }
      const desired = executionOptions[result.status]
      if (option(row, fields.execution) !== desired.name) set(schema.tasks, row, fields.execution, selectCell(desired))
      if (fields.board) {
        const name = boardStatus(statuses.get(id) ?? 'todo', result.status)
        const colors = { 已归档: '7', 已完成: '1', 被阻塞: '6', 进行中: '3', 可开始: '4' }
        const board = name ? { name, color: colors[name] } : undefined
        if (option(row, fields.board) !== board?.name) set(schema.tasks, row, fields.board, board ? selectCell(board) : { type: 'select', mSelect: [] })
      }
      const reasons = result.blockers.map(item => `${item.treeName}：${item.taskTitle}`).join('；')
      if (text(row, fields.blockers) !== reasons) set(schema.tasks, row, fields.blockers, textCell(reasons))
      const due = readTaskAttributes(row, fields).due
      const level = urgency(due && { timestamp: due.end ?? due.timestamp, hasTime: due.hasTime })
      const choice = level === 'unset' ? undefined : urgencyOptions[level]
      if (option(row, fields.urgency) !== choice?.name) set(schema.tasks, row, fields.urgency, choice ? selectCell(choice) : { type: 'select', mSelect: [] })
      const composite = !!aggregates[id]?.composite
      if (Boolean(row.cells.get(fields.composite)?.checkbox?.checked) !== composite) set(schema.tasks, row, fields.composite, checkboxCell(composite))
    }
  }
  for (const [id, row] of taskRows) {
    if (writeSources) {
      const unrecognized = relation(row, schema.tasks.explicit).filter(item => !knownTreeItems.has(item))
      setRelation(schema.tasks, row, schema.tasks.explicit, [...(explicit.get(id) ?? []), ...unrecognized])
    }
    setRelation(schema.tasks, row, schema.tasks.effective, effective.get(id) ?? [])
  }

  for (const [key, { edge, effective: active }] of targetEdges) {
    if (!taskRows.has(edge.source) || !taskRows.has(edge.target)) {
      targetEdges.delete(key)
      continue
    }
    let row = current.edges.get(key)
    if (!row) {
      if (!writeSources && edge.origin !== 'generated') continue
      row = insert(schema.edges, nodeID(), undefined, '前置依赖')
      set(schema.edges, row, schema.edges.tree, relationCell([treeRows.get(edge.tree)!.id]))
      set(schema.edges, row, schema.edges.source, relationCell([taskRows.get(edge.source)!.id]))
      set(schema.edges, row, schema.edges.target, relationCell([taskRows.get(edge.target)!.id]))
      set(schema.edges, row, schema.edges.origin, selectCell(sourceOptions[edge.origin]))
    }
    if (schema.edgeDocuments) {
      for (const [field, docID] of [[schema.edgeDocuments.source, edge.source], [schema.edgeDocuments.target, edge.target]]) {
        if (text(row, field) !== docID) set(schema.edges, row, field, textCell(docID))
      }
    }
    if ((writeSources || edge.origin === 'generated') && option(row, schema.edges.kind) !== kindOptions[edge.kind].name) {
      set(schema.edges, row, schema.edges.kind, selectCell(kindOptions[edge.kind]))
    }
    if (Boolean(row.cells.get(schema.edges.effective)?.checkbox?.checked) !== active) {
      set(schema.edges, row, schema.edges.effective, checkboxCell(active))
    }
  }

  const staleEdges = [...current.edges].filter(([key, row]) =>
    !targetEdges.has(key) && (writeSources || option(row, schema.edges.origin) === sourceOptions.generated.name))
    .map(([, row]) => row.id)
  for (const row of current.orphanEdges) {
    if (row.cells.get(schema.edges.effective)?.checkbox?.checked) {
      set(schema.edges, row, schema.edges.effective, checkboxCell(false))
    }
  }
  if (staleEdges.length) operations.push(removeRows(schema.edges, staleEdges))
  if (removedTasks.size) operations.push(removeRows(schema.tasks, [...removedTasks]))
  if (writeSources) {
    const keepTrees = new Set(workspace.trees.map(tree => tree.id))
    const removed = [...current.treeRows].filter(([id]) => !keepTrees.has(id)).map(([, row]) => row.id)
    if (removed.length) operations.push(removeRows(schema.trees, removed))
  }
  return { operations, statuses, statusChanges }
}

export function avWorkspace(plugin: string) {
  // Legacy files are read only while an old, uninitialised schema is migrated.
  // Never use their snapshots as authoritative data or write new backups.
  const legacyFile = pluginStorage(plugin, 'trees.json')
  let schema: Schema
  let current: ReturnType<typeof readWorkspace>
  let legacyReported = false
  let initializeRequested = false
  let orphanReported = false
  let viewWarningShown = false

  async function ensureEdgeDocumentFields(data: Awaited<ReturnType<typeof snapshot>>) {
    // Persist IDs before creating fields so interruption can retry the same IDs.
    if (!schema.edgeDocuments) {
      schema = { ...schema, edgeDocuments: { source: nodeID(), target: nodeID() } }
      await saveSchema(schema)
      schema = await readSchema(schema.docID)
    }
    const fields = schema.edgeDocuments!
    for (const [id, name] of [[fields.source, '前置文档 ID（TaskTree）'], [fields.target, '后续文档 ID（TaskTree）']]) {
      const existing = data.edges.keyValues.find(field => field.key.id === id)
      if (existing && existing.key.type !== 'text') throw new Error(`TaskTree 依赖字段「${name}」类型不正确。`)
      if (!existing) {
        if (data.edges.keyValues.some(field => field.key.name === name)) throw new Error(`存在同名字段「${name}」，请先重命名后重试。`)
        // Only the original managed table is eligible. Never change user views
        // or fields that already existed before this initialization attempt.
        const managed = data.edges.views.filter(view => view.table && view.name === '依赖清单')
        const defaultView = managed.length === 1 ? managed[0] :
          data.edges.views.length === 1 && data.edges.views[0].table && ['表格', 'Table'].includes(data.edges.views[0].name) ? data.edges.views[0] : undefined
        const previousKeyID = data.edges.keyValues.at(-1)?.key.id
        await request('av/addAttributeViewKey', { avID: schema.edges.avID, blockID: schema.edges.blockID,
          keyID: id, keyName: name, keyType: 'text', keyIcon: '', previousKeyID })
        data = await snapshot(schema)
        if (!data.edges.keyValues.some(field => field.key.id === id && field.key.type === 'text')) throw new Error('TaskTree 依赖字段创建回读失败。')
        if (defaultView) {
          await transaction([{ action: 'setAttrViewColHidden', ...schema.edges, viewID: defaultView.id, id, data: true }])
          data = await snapshot(schema)
          if (!data.edges.views.find(view => view.id === defaultView.id)?.table?.columns.find(column => column.id === id)?.hidden) {
            throw new Error('TaskTree 依赖辅助字段显示状态回读失败。')
          }
        }
      }
    }
    const taskIDs = new Map([...rows(data.tasks).values()].map(row => {
      const block = row.cells.get(primary(data.tasks).key.id)?.block
      return [row.id, block?.id]
    }))
    const operations: Operation[] = []
    const expected: { row: string; key: string; doc: string }[] = []
    for (const row of rows(data.edges).values()) {
      // Never refresh identity on a partial relation: the remaining endpoint
      // may have been rebound while the plugin was offline.
      if (relation(row, schema.edges.source).length !== 1 || relation(row, schema.edges.target).length !== 1) continue
      for (const [relationKey, textKey] of [[schema.edges.source, fields.source], [schema.edges.target, fields.target]]) {
        const ids = relation(row, relationKey)
        const doc = ids.length === 1 ? taskIDs.get(ids[0]) : undefined
        if (!doc || !validID.test(doc)) continue
        // A nonempty, different ID is a conflict, not authority to rewrite
        // either side of a user-edited relation.
        if (doc && validID.test(doc) && !text(row, textKey)) {
          operations.push(updateCell(schema.edges, row, textKey, textCell(doc)))
          expected.push({ row: row.id, key: textKey, doc })
        }
      }
    }
    await transaction(operations)
    if (operations.length) {
      const checked = rows((await snapshot(schema)).edges)
      if (expected.some(item => !checked.has(item.row) || text(checked.get(item.row)!, item.key) !== item.doc)) {
        throw new Error('TaskTree 依赖端点文档 ID 回读失败，请稍后重试。')
      }
    }
  }

  async function migrateLegacyFiles() {
    if (schema.nativeStorage === 2) return
    let needsUser = false
    try {
      const verified = readWorkspace(schema, await snapshot(schema), {})
      if (verified.orphanEdges.length) {
        needsUser = true
        throw new Error('原生依赖存在不完整关联，无法确认同步完成。')
      }
      const dir = `/data/storage/petal/${plugin}`
      const files = await readDirectory(dir)
      if (files.some(file => !file.isDir && file.name === 'trees.json') && !schema.legacyTreesMigrated) {
        needsUser = true
        throw new Error('历史任务树尚无法确认已迁移，已保留历史文件。')
      }
      const obsolete = new Set(['av-location.json', 'av-backup.json', 'av-recovery.json', 'av-before-aggregate.json',
        'av-before-composition.json', 'aggregate-migration-report.json', 'layout.json'])
      const discard = files.filter(file => !file.isDir && (obsolete.has(file.name) ||
        /^av-orphaned-\d{14}-[a-z0-9]{7}\.json$/.test(file.name) || (file.name === 'trees.json' && schema.legacyTreesMigrated)))
      for (const file of discard) await request('file/removeFile', { path: `${dir}/${file.name}` })
      const remaining = await readDirectory(dir)
      if (discard.some(file => remaining.some(item => !item.isDir && item.name === file.name))) throw new Error('旧文件清理回读失败。')
      const migrated = { ...schema, nativeStorage: 2 as const }
      await saveSchema(migrated)
      const checked = await readSchema(schema.docID)
      if (checked.nativeStorage !== 2) throw new Error('原生迁移标记回读失败。')
      schema = checked
    } catch (error) {
      console.warn('TaskTree 无法完成旧版文件迁移，将在下次加载时重试。', error)
      if (needsUser && !legacyReported) {
        legacyReported = true
        await request('notification/pushMsg', { msg: 'TaskTree 无法安全完成历史数据迁移，请检查思源同步状态及历史任务树。', timeout: 12000 }).catch(() => undefined)
      }
    }
  }

  type Notebook = { id: string; name: string; closed: boolean; encrypted: boolean }
  const listInstallationNotebooks = () => request<{ notebooks: Notebook[] }>('notebook/lsNotebooks', {})

  async function canBootstrap(notebooks: Notebook[], legacyFiles: Awaited<ReturnType<typeof readDirectory>>) {
    const starter = notebooks.length === 1 && starterTitle(notebooks[0].name)
    if (legacyFiles.length || (notebooks.length && !starter)) return false
    const [data, av] = await Promise.all([readDirectory('/data'), readDirectory('/data/storage/av')])
    if (!starter) return isEmptyLocalWorkspace(notebooks, data, av, legacyFiles)
    const id = notebooks[0].id
    if (!validID.test(id) || av.length ||
      data.filter(entry => entry.isDir && (validID.test(entry.name))).map(entry => entry.name).join() !== id) return false
    const contents = (await readDirectory(`/data/${id}`)).filter(entry => entry.name !== '.siyuan')
    if (contents.length !== 1 || contents[0].isDir || !/^\d{14}-[a-z0-9]{7}\.sy$/.test(contents[0].name)) return false
    const name = contents[0].name
    const doc = await jsonFile(`/data/${id}/${name}`).load()
    return isUntouchedStarterDocument(doc, starter, name.slice(0, -3))
  }

  async function initialize() {
    const { notebooks } = await listInstallationNotebooks()
    if (!Array.isArray(notebooks) || notebooks.some(book => typeof book.closed !== 'boolean' || typeof book.encrypted !== 'boolean' || book.closed || book.encrypted)) {
      throw new Error('无法安全发现 TaskTree 工作空间，请打开所有已关闭或加密的笔记本后重试。')
    }
    const found = await findSchema()
    if (!found) {
      // A missing SQL result can also mean a closed notebook or an incomplete
      // sync. Refuse initialization whenever an earlier installation is visible.
      if (notebooks.some(book => book.name === 'TaskTree 原生任务管理')) {
        throw new Error('无法确认 TaskTree 是首次安装。请打开所有笔记本并检查原数据库文档，稍后重试。')
      }
      const legacyFiles = await readDirectory(`/data/storage/petal/${plugin}`)
      if (legacyFiles.some(file => /^(av-(location|backup|recovery|orphaned)|av-before-|aggregate-migration-report)/.test(file.name))) {
        throw new Error('发现旧版数据库线索，但未找到原生数据库文档。请先在思源中检查或恢复该文档；旧文件已保留。')
      }
      if (await findOrphanedSchema([])) throw new Error('找到孤立的 TaskTree 数据库，请先恢复原数据库文档。')
      if (!initializeRequested) {
        if (!(await canBootstrap(notebooks, legacyFiles))) {
          throw new Error('未找到 TaskTree 工作空间。请确认思源同步完成后，选择初始化新工作空间。')
        }
        // Re-read notebook state before creating. If the client just inserted
        // its starter notebook, let the next refresh verify that notebook.
        const checked = (await listInstallationNotebooks()).notebooks
        if (!Array.isArray(checked) || checked.length !== notebooks.length || checked.some((book, i) =>
          book.id !== notebooks[i].id || book.name !== notebooks[i].name || book.closed || book.encrypted)) {
          throw new Error('检查期间笔记本发生变化。请等待思源同步完成后刷新。')
        }
      }
    }
    schema = found ?? await createSchema()
    initializeRequested = false
    if (schema.recovering) {
      throw new Error('检测到旧版未完成的数据库恢复；已停止初始化，请先检查原生数据库和保留的历史文件。')
    }
    if (schema.ready) {
      // A failed or incomplete snapshot is never evidence that the AV should
      // be recreated from a stale backup.
      await ensureEdgeDocumentFields(await snapshot(schema))
      schema = await migrateTaskFields(schema)
      await migrateLegacyFiles()
      await prepareDashboard()
      await prepareViews()
      return
    }
    const files = await readDirectory('/data/storage/av')
    const filenames = new Set(files.filter(file => !file.isDir).map(file => file.name))
    const refs = databaseRoles.map(role => schema[role])
    const attached = await request<Record<string, boolean>>('block/checkBlocksExist', { ids: refs.map(ref => ref.blockID) })
    if (!attached || refs.some(ref => typeof attached[ref.blockID] !== 'boolean' ||
      attached[ref.blockID] !== filenames.has(`${ref.avID}.json`))) {
      throw new Error('数据库初始化状态不完整或暂时不可读；已停止写入，请检查思源同步后重试。')
    }
    await installSchema(schema)
    await prepareDashboard()
    await ensureEdgeDocumentFields(await snapshot(schema))
    const legacy = parseWorkspace(await legacyFile.load())
    current = readWorkspace(schema, await snapshot(schema), {})
    if (legacy.trees.length) {
      // A partial native import is indistinguishable from a user deleting a
      // row after interruption. Only an empty database or an exact, completed
      // import can proceed automatically; never recreate a missing native row.
      const existingTrees = current.workspace.trees
      const exact = existingTrees.length === legacy.trees.length && existingTrees.every(tree => {
        const old = legacy.trees.find(item => item.id === tree.id)
        return !!old && old.name === tree.name &&
          sameSet(tree.nodes.map(node => node.docId), old.nodes.map(node => node.docId)) &&
          sameSet(tree.edges.map(edge => JSON.stringify(edge)), old.edges.map(edge => JSON.stringify(edge))) &&
          JSON.stringify(Object.entries(tree.childKinds ?? {}).sort()) === JSON.stringify(Object.entries(old.childKinds ?? {}).sort())
      })
      const empty = !existingTrees.length && !current.tasks.size && !current.edges.size && !current.orphanEdges.length
      if (!empty && !exact) throw new Error('发现无法判定的部分迁移结果；已停止写入并保留旧文件，请检查原生数据库。')
      const docs = await readTreeDocuments(legacy.trees.flatMap(tree => tree.nodes.map(node => node.docId)), true)
      const ids = legacy.trees.flatMap(tree => tree.nodes.map(node => node.docId))
      const validity = await documentValidity(ids)
      if (ids.some(id => !docs.has(id)) || [...validity.values()].some(state => state !== 'exists')) {
        throw new Error('旧任务树包含无法确认的文档；已保留旧数据，请检查后重试迁移。')
      }
      const operations = empty ? planUpdates(schema, current, legacy, docs, true, true).operations : []
      if (operations.length) await transaction(operations)
      const migrated = await verifiedSnapshot(operations)
      if (ids.some(id => {
        const row = migrated.tasks.get(id)
        return !row || !option(row, schema.tasks.status)
      })) throw new Error('无法确认旧任务执行状态已迁移，已保留旧文件。')
      if (legacy.trees.some(tree => {
        const actual = migrated.workspace.trees.find(item => item.id === tree.id)
        return !actual || actual.name !== tree.name ||
          tree.nodes.some(node => !actual.nodes.some(item => item.docId === node.docId)) ||
          tree.edges.some(edge => !actual.edges.some(item => item.source === edge.source && item.target === edge.target && item.kind === edge.kind)) ||
          Object.entries(tree.childKinds ?? {}).some(([key, kind]) => actual.childKinds?.[key] !== kind)
      })) throw new Error('TaskTree 数据库迁移回读失败；旧文件已保留，可检查后重试。')
    }
    const { recovering: _recovering, ...initialized } = schema
    schema = { ...initialized, ready: true, legacyTreesMigrated: true }
    await saveSchema(schema)
    schema = await readSchema(schema.docID)
    if (!schema.ready || !schema.legacyTreesMigrated) throw new Error('历史任务树迁移标记回读失败；旧文件已保留。')
    await migrateLegacyFiles()
    schema = await migrateTaskFields(schema)
    await prepareDashboard()
    await prepareViews()
  }

  async function prepareViews() {
    try {
      schema = await initializeDefaultViews(schema)
      viewWarningShown = false
    } catch (error) {
      // View initialization must not prevent task synchronization. Its
      // persisted IDs and incomplete steps are retried on the next refresh.
      console.warn('TaskTree 默认视图初始化尚未完成。', error)
      if (!viewWarningShown) {
        viewWarningShown = true
        await request('notification/pushMsg', { msg: 'TaskTree 默认视图初始化未完成，请检查控制台；稍后会自动重试。', timeout: 8000 }).catch(() => undefined)
      }
      schema = await readSchema(schema.docID)
    }
  }

  async function prepareDashboard() {
    try {
      await formatDashboard(schema)
    } catch (error) {
      console.warn('TaskTree 无法更新原生数据库页的排版。', error)
    }
  }

  async function cleanupDeleted(workspace: Workspace, documents: Documents = new Map(), previous?: ReturnType<typeof readWorkspace>) {
    const ids = new Set<string>([...current.tasks.keys(), ...documents.keys(), ...(previous?.tasks.keys() ?? [])])
    if (schema.edgeDocuments) for (const row of current.orphanEdges) {
      for (const key of [schema.edgeDocuments.source, schema.edgeDocuments.target]) {
        const id = text(row, key)
        if (validID.test(id)) ids.add(id)
      }
    }
    for (const tree of workspace.trees) {
      for (const node of tree.nodes) ids.add(node.docId)
    }
    const all = [...ids].filter(id => validID.test(id))
    const validity = await documentValidity(all)
    const unknown = [...validity.values()].filter(state => state === 'unknown').length
    if (unknown) throw new UnconfirmedDocuments(unknown)
    const deleted = new Set(all.filter(id => validity.get(id) === 'deleted'))
    if (!deleted.size) return deleted
    const rowIDs = new Set([...current.tasks].filter(([id]) => deleted.has(id)).map(([, row]) => row.id))
    for (const [id, row] of previous?.tasks ?? []) if (deleted.has(id)) rowIDs.add(row.id)
    // Only fully resolved relations can establish identity. Empty relation
    // cells have indistinguishable causes and are never deleted from ID clues.
    const edgeRows = [...current.edges.values()].filter(row =>
      [schema.edges.source, schema.edges.target].some(key => relation(row, key).some(id => rowIDs.has(id))))
    const edgeIDs = edgeRows.map(row => row.id)
    // Re-read the native database and recheck deleted documents immediately
    // before cleanup; abandon the entire cleanup if a user edited a candidate.
    const fresh = readWorkspace(schema, await snapshot(schema), {})
    const freshEdges = new Map([...fresh.edges.values(), ...fresh.orphanEdges].map(row => [row.id, row]))
    for (const row of edgeRows) {
      const latest = freshEdges.get(row.id)
      if (!latest || [schema.edges.tree, schema.edges.source, schema.edges.target].some(key => !sameSet(relation(row, key), relation(latest, key))) ||
        option(row, schema.edges.kind) !== option(latest, schema.edges.kind) ||
        (schema.edgeDocuments && [schema.edgeDocuments.source, schema.edgeDocuments.target].some(key => text(row, key) !== text(latest, key)))) {
        throw new Error('依赖在清理期间发生变化；已保留数据，请刷新重试。')
      }
    }
    for (const [id, row] of current.tasks) if (rowIDs.has(row.id) && fresh.tasks.get(id)?.id !== row.id) {
      throw new Error('任务在清理期间发生变化；已保留数据，请刷新重试。')
    }
    const checked = await documentValidity([...deleted])
    if ([...deleted].some(id => checked.get(id) !== 'deleted')) throw new Error('无法再次确认文档删除；已保留数据，请刷新重试。')
    const operations: Operation[] = []
    if (edgeIDs.length) operations.push(removeRows(schema.edges, [...new Set(edgeIDs)]))
    const existingTaskRows = [...current.tasks.values()].filter(row => rowIDs.has(row.id)).map(row => row.id)
    if (existingTaskRows.length) operations.push(removeRows(schema.tasks, existingTaskRows))
    pruneDeletedDocuments(workspace, deleted)
    await transaction(operations)
    current = readWorkspace(schema, await snapshot(schema), {})
    return deleted
  }

  async function verifiedSnapshot(operations: Operation[]) {
    const data = await snapshot(schema)
    const checked = readWorkspace(schema, data, {})
    verifyOperations(operations, new Map([
      [schema.tasks.avID, checked.allTaskRows],
      [schema.trees.avID, rows(data.trees)],
      [schema.edges.avID, rows(data.edges)],
    ]))
    return checked
  }

  function hydrateDocuments(docs: Documents, statuses = current.statuses) {
    for (const [id, doc] of docs) {
      doc.status = statuses.get(id) ?? 'todo'
      const row = current.tasks.get(id)
      if (row && schema.taskFields) doc.attributes = readTaskAttributes(row, schema.taskFields)
    }
  }

  function requireWritable() {
    if (current.workspace.readOnlyReason) throw new Error(current.workspace.readOnlyReason)
  }

  return {
    dashboardID: () => schema?.docID ?? '',
    requestInitialization() { initializeRequested = true },
    async load() {
      const previous = current
      await initialize()
      schema = await readSchema(schema.docID, true)
      current = readWorkspace(schema, await snapshot(schema), {})
      try {
        await cleanupDeleted(current.workspace, new Map(), previous)
      } catch (error) {
        if (!(error instanceof UnconfirmedDocuments)) throw error
        current.workspace.readOnlyReason = error.message
        return structuredClone(current.workspace)
      }
      if (current.orphanEdges.length && !orphanReported) {
        orphanReported = true
        await request('notification/pushMsg', { msg: 'TaskTree 发现端点不完整的依赖；已保留，请在原生依赖库中检查。', timeout: 10000 }).catch(() => undefined)
      }
      return structuredClone(current.workspace)
    },
    async sync(workspace: Workspace, docs: Documents, writeSources: boolean) {
      if (current.workspace.readOnlyReason || workspace.readOnlyReason) {
        if (writeSources) throw new Error(current.workspace.readOnlyReason ?? workspace.readOnlyReason)
        hydrateDocuments(docs)
        return
      }
      const deleted = await cleanupDeleted(workspace, docs)
      for (const id of deleted) docs.delete(id)
      if (workspace.trees.some(tree => tree.nodes.some(node => !docs.has(node.docId)))) {
        throw new Error('显式任务文档读取不完整，已暂停同步。请检查索引后刷新。')
      }
      const { operations, statuses } = planUpdates(schema, current, workspace, docs, writeSources, false)
      if (!operations.length && !writeSources) {
        hydrateDocuments(docs)
        return
      }
      const beforeWrite = await documentValidity([...docs.keys()])
      if ([...beforeWrite.values()].some(state => state !== 'exists')) {
        throw new Error('任务文档在同步期间发生变化，请刷新后重试。')
      }
      const latest = readWorkspace(schema, await snapshot(schema), {})
      if (businessFingerprint(schema, latest) !== businessFingerprint(schema, current)) {
        throw new Error('原生任务或依赖在同步期间发生变化；已保留修改，请刷新后重试。')
      }
      await transaction(operations)
      if (operations.length) current = await verifiedSnapshot(operations)
      hydrateDocuments(docs)
      for (const tree of workspace.trees) for (const doc of tree.missingDocuments ?? []) {
        doc.status = statuses.get(doc.id) ?? doc.status
      }
    },
    async setStatus(id: string, status: TaskStatus) {
      requireWritable()
      const latest = readWorkspace(schema, await snapshot(schema), {})
      if (businessFingerprint(schema, latest) !== businessFingerprint(schema, current)) {
        throw new Error('原生任务或依赖在修改状态前发生变化，请刷新后重试。')
      }
      const task = latest.tasks.get(id)
      if (!task) throw new Error('任务在原生数据库中尚未就绪，请刷新后重试。')
      await transaction([updateCell(schema.tasks, task, schema.tasks.status, selectCell(statusOptions[status]))])
      const checked = readWorkspace(schema, await snapshot(schema), {})
      if (businessFingerprint(schema, latest, task.id) !== businessFingerprint(schema, checked, task.id)) {
        throw new Error('写入状态期间其他原生数据发生变化，状态可能已保存，请刷新核对。')
      }
      if (checked.tasks.get(id)?.id !== task.id || checked.statuses.get(id) !== status) throw new Error('任务状态写入未能确认，请刷新后重试。')
      current = checked
    },
    async setAttribute(id: string, field: keyof TaskAttributes, value: TaskAttributes[keyof TaskAttributes]) {
      requireWritable()
      const data = await snapshot(schema)
      const latest = readWorkspace(schema, data, {})
      if (businessFingerprint(schema, latest) !== businessFingerprint(schema, current)) {
        throw new Error('原生任务或依赖在修改属性前发生变化；已保留修改，请刷新后重试。')
      }
      const row = latest.tasks.get(id)
      if (!row || !schema.taskFields) throw new Error('任务在原生数据库中尚未就绪，请刷新后重试。')
      const before = readTaskAttributes(row, schema.taskFields)[field]
      if (JSON.stringify(before) === JSON.stringify(value)) return
      const cell = attributeCell(field, value)
      await transaction([updateCell(schema.tasks, row, schema.taskFields[field], cell)])
      const checked = readWorkspace(schema, await snapshot(schema), {})
      const updated = checked.tasks.get(id)
      if (!updated || updated.id !== row.id ||
          JSON.stringify(readTaskAttributes(updated, schema.taskFields)[field]) !== JSON.stringify(readTaskAttributes({
            id: row.id, cells: new Map([[schema.taskFields[field], cell]]),
          }, schema.taskFields)[field])) throw new Error('原生属性写入未能确认，请刷新后核对。')
      current = checked
    },
  }
}
