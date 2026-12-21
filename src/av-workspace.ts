import { planDocumentReplacement } from './document-repair'
import { removedMemberships } from './membership'
import { verifyOperations } from './native-verification'
import { insertRows, nodeID, primary, readDatabase, relationCell, removeRows, rows, selectCell, textCell, transaction, updateCell } from './av'
import type { Cell, DatabaseRef, Operation, Row } from './av'
import { checkpoint, verifySchema, createSchema, findOrphanedSchema, findSchema, installSchema, kindOptions, migrateTaskFields, readOption, readSchema, saveSchema, sourceOptions, statusOptions, taskFieldSpecs } from './av-schema'
import type { Schema } from './av-schema'
import { formatDashboard } from './av-dashboard'
import { aggregateTasks, parseWorkspace, withSubtasks } from './graph'
import type { Dependency, Point, TaskDocument, TaskStatus, TaskTree, Workspace } from './graph'
import { documentValidity, jsonFile, pluginStorage, readDirectory, readTreeDocuments, request } from './siyuan'
import { maintainPageLayout } from './v3-page-layout'
import { maintainSourceViews } from './v3-source-views'
import { migrateV3 } from './v3-migration'
import { attributeCell, readTaskAttributes } from './task-attributes'
import type { TaskAttributes } from './task-attributes'
import { assertIsolated, planCalculation } from './calculation'

type Origin = keyof typeof sourceOptions
type StoredEdge = Dependency & { tree: string; origin: Origin }
type TreeLayout = Pick<TaskTree, 'viewport' | 'layout' | 'childPositions' | 'collapsed'> & { positions: Record<string, Point> }
type Layouts = Record<string, TreeLayout>
type Documents = Map<string, TaskDocument>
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
  if (schema.nativeStorage === 3) {
    const check = (role: 'tasks' | 'edges' | 'trees', key: string | undefined, type: string) => {
      if (!key || !databases[role].keyValues.some(field => field.key.id === key && field.key.type === type)) {
        throw new Error('V3 源字段缺失或类型异常，已暂停写入。请检查数据库与同步状态。')
      }
    }
    check('trees', treeRef.legacyID, 'text')
    check('tasks', taskRef.document, 'text')
    check('tasks', taskRef.status, 'select')
    for (const key of ['importance', 'scheduled', 'due', 'duration'] as const) {
      check('tasks', schema.taskFields?.[key], taskFieldSpecs[key].type)
    }
    for (const key of [schema.edgeTreeID, schema.edgeDocuments?.source, schema.edgeDocuments?.target]) check('edges', key, 'text')
    for (const key of [edgeRef.kind, edgeRef.origin]) check('edges', key, 'select')
  }
  const relations = [
    [databases.tasks, taskRef.explicit, treeRef.avID],
    ...(taskRef.effective ? [[databases.tasks, taskRef.effective, treeRef.avID] as const] : []),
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
    const binding = row.cells.get(taskPrimary)
    if (binding?.isDetached) continue
    const block = binding?.block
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
    const nativeTree = treeIDs.get(treeItem)
    const nativeSource = docIDs.get(sourceItem)
    const nativeTarget = docIDs.get(targetItem)
    const storedSource = schema.edgeDocuments && text(row, schema.edgeDocuments.source)
    const storedTarget = schema.edgeDocuments && text(row, schema.edgeDocuments.target)
    const v3 = schema.nativeStorage === 3
    const id = v3 && schema.edgeTreeID ? text(row, schema.edgeTreeID) : nativeTree
    const source = v3 ? storedSource : nativeSource
    const target = v3 ? storedTarget : nativeTarget
    const tree = byTree.get(id ?? '')
    // Cleared relations do not invalidate durable IDs. A positive disagreement
    // can indicate a rebind. Keep the native row out of the editable graph.
    const mismatch = v3
      ? (nativeTree && nativeTree !== id) || (nativeSource && nativeSource !== source) ||
        (nativeTarget && nativeTarget !== target) || !validID.test(source ?? '') || !validID.test(target ?? '')
      : (storedSource && storedSource !== source) || (storedTarget && storedTarget !== target)
    const kindName = option(row, schema.edges.kind)
    const unknownKind = kindName !== kindOptions.soft.name && kindName !== kindOptions.hard.name
    if (!tree || !source || !target || source === target || otherTrees.length || otherSources.length || otherTargets.length || mismatch || unknownKind) {
      orphanEdges.push(row)
      // An unknown target conservatively affects every member of the known tree; when
      // the tree itself is unclear, it affects all trees.
      if (option(row, schema.edges.kind) !== kindOptions.soft.name) {
        const affected = tree && !otherTrees.length && (!nativeTree || nativeTree === id) ? [tree] : [...byTree.values()]
        for (const item of affected) (item.unresolvedHard ??= []).push({ id: row.id, ...(target && !otherTargets.length && (!nativeTarget || nativeTarget === target) ? { target } : {}) })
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
      cells(row, [schema.edges.tree, schema.edges.source, schema.edges.target, schema.edges.kind, schema.edges.origin, schema.edgeDocuments?.source, schema.edgeDocuments?.target, schema.edgeTreeID])])),
  })
}

export function planUpdates(schema: Schema, current: ReturnType<typeof readWorkspace>, workspace: Workspace, docs: Documents,
  writeSources: boolean, migrate: boolean) {
  const operations: Operation[] = []
  const treeRows = new Map(current.treeRows)
  const taskRows = new Map(current.tasks)
  if (!writeSources) return { operations }
  if (schema.nativeStorage === 3 && workspace.trees.some(tree => tree.excluded?.length)) throw new Error('本机临时排除不能写入共享数据库。')
  // A normal edit is not an implicit repair. Compare scoped source evidence,
  // never the visibility of a projected card, to authorize changes here.
  for (const before of current.workspace.trees) {
    if (!before.missingDocuments?.length) continue
    const next = workspace.trees.find(t => t.id === before.id)
    const unknown = new Set(before.missingDocuments.map(d => d.id))
    const evidence = (t: TaskTree) => JSON.stringify([
      t.nodes.filter(n => unknown.has(n.docId)).map(n => n.docId).sort(),
      t.edges.filter(e => unknown.has(e.source) || unknown.has(e.target)).map(e => [e.source,e.target,e.kind]).sort(),
      Object.entries(t.childKinds ?? {}).filter(([key]) => key.split(':').some(id => unknown.has(id))).sort(),
    ])
    if (!next || evidence(next) !== evidence(before)) throw new Error('操作涉及尚未确认的文档，已保留原记录。请先检查索引，或使用替换文档。')
  }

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
    } else if (row.cells.get(current.treePrimary)?.block?.content !== tree.name) {
      set(schema.trees, row, current.treePrimary, { type: 'block', isDetached: true, block: { content: tree.name } })
    }
  }

  const explicit = new Map<string, string[]>()
  const effective = new Map<string, string[]>()
  const targetEdges = new Map<string, StoredEdge>()
  for (const tree of workspace.trees) {
    const treeItem = treeRows.get(tree.id)!.id
    const graph = withSubtasks(tree, [...docs.values()])
    for (const node of graph.nodes) {
      effective.set(node.docId, [...(effective.get(node.docId) ?? []), treeItem])
      if (!node.automatic) explicit.set(node.docId, [...(explicit.get(node.docId) ?? []), treeItem])
    }
    function record(edge: Dependency, origin: Origin) {
      const stored = { source: edge.source, target: edge.target, kind: edge.kind, tree: tree.id, origin }
      targetEdges.set(edgeKey(stored), stored)
    }
    for (const edge of tree.edges) record(edge, 'manual')
    for (const [parentChild, kind] of Object.entries(tree.childKinds ?? {})) {
      const [target, source] = parentChild.split(':')
      if (validID.test(target) && validID.test(source)) {
        record({ source, target, kind }, 'override')
      }
    }

  }

  const knownTreeItems = new Set([...treeRows.values()].map(row => row.id))
  const removedTasks = new Set<string>()
  if (!migrate) {
    const lost = removedMemberships(current.workspace, workspace, [...docs.values()])
    // Losing a member in this tree cannot authorize deletion of an
    // unrelated, temporarily unresolved dependency in a different tree.
    for (const [key, edge] of targetEdges) {
      if (lost.get(edge.source)?.has(edge.tree) || lost.get(edge.target)?.has(edge.tree)) {
        if (current.workspace.trees.find(t => t.id === edge.tree)?.missingDocuments?.some(d =>
          d.id === edge.source || d.id === edge.target)) throw new Error('移除将影响尚未确认的依赖，请先核对或替换文档。')
        targetEdges.delete(key)
      }
    }
    for (const [id, row] of current.tasks) {
      const lostTrees = lost.get(id)
      if (!lostTrees) continue
      const explicitItems = relation(row, schema.tasks.explicit)
      if (effective.has(id) || explicitItems.some(item => !knownTreeItems.has(item))) continue
      if (current.workspace.trees.some(tree => tree.missingDocuments?.some(doc =>
        doc.id === id || docs.get(id)?.ancestors?.includes(doc.id)))) throw new Error('尚不能确认该任务的最后归属，已保留任务行。')
      removedTasks.add(row.id)
      taskRows.delete(id)
    }
  }

  const required = new Set(explicit.keys())
  if (migrate) {
    // The legacy reader still resolves endpoints through task rows. Preserve
    // authored child states and links without turning children into roots.
    for (const edge of targetEdges.values()) {
      required.add(edge.source)
      required.add(edge.target)
    }
    for (const [id, doc] of docs) if (doc.status !== 'todo' && effective.has(id)) required.add(id)
  }
  for (const id of required) {
    if (taskRows.has(id)) continue
    const doc = docs.get(id)
    if (!doc) throw new Error('缺少待加入的任务文档。')
    const row = insert(schema.tasks, nodeID(), doc)
    taskRows.set(id, row)
    set(schema.tasks, row, schema.tasks.document, textCell(id))
    set(schema.tasks, row, schema.tasks.status, selectCell(statusOptions[migrate ? doc.status : 'todo']))
  }
  for (const [id, row] of taskRows) {
    const unrecognized = relation(row, schema.tasks.explicit).filter(item => !knownTreeItems.has(item))
    setRelation(schema.tasks, row, schema.tasks.explicit, [...(explicit.get(id) ?? []), ...unrecognized])
  }

  for (const [key, edge] of targetEdges) {
    let row = current.edges.get(key)
    if (!row) {
      row = insert(schema.edges, nodeID(), undefined, '前置依赖')
      set(schema.edges, row, schema.edges.tree, relationCell([treeRows.get(edge.tree)!.id]))
      if (taskRows.has(edge.source)) set(schema.edges, row, schema.edges.source, relationCell([taskRows.get(edge.source)!.id]))
      if (taskRows.has(edge.target)) set(schema.edges, row, schema.edges.target, relationCell([taskRows.get(edge.target)!.id]))
      set(schema.edges, row, schema.edges.origin, selectCell(sourceOptions[edge.origin]))
      if (schema.edgeTreeID) set(schema.edges, row, schema.edgeTreeID, textCell(edge.tree))
      if (schema.edgeDocuments) {
        set(schema.edges, row, schema.edgeDocuments.source, textCell(edge.source))
        set(schema.edges, row, schema.edgeDocuments.target, textCell(edge.target))
      }
    }
    if (option(row, schema.edges.kind) !== kindOptions[edge.kind].name) {
      set(schema.edges, row, schema.edges.kind, selectCell(kindOptions[edge.kind]))
    }
  }

  const staleEdges = [...current.edges].filter(([key, row]) =>
    !targetEdges.has(key) && option(row, schema.edges.origin) !== sourceOptions.generated.name)
    .map(([, row]) => row.id)
  if (staleEdges.length) operations.push(removeRows(schema.edges, staleEdges))
  if (removedTasks.size) operations.push(removeRows(schema.tasks, [...removedTasks]))
  const keepTrees = new Set(workspace.trees.map(tree => tree.id))
  const removed = [...current.treeRows].filter(([id]) => !keepTrees.has(id)).map(([, row]) => row.id)
  if (removed.length) operations.push(removeRows(schema.trees, removed))
  return { operations }
}

export function avWorkspace(plugin: string) {
  // Legacy files are read only while an old, uninitialised schema is migrated.
  // Never use their snapshots as authoritative data or write new backups.
  const legacyFile = pluginStorage(plugin, 'trees.json')
  let schema: Schema
  let current: ReturnType<typeof readWorkspace>
  let legacyReported = false
  let orphanReported = false
  let calculationWarning = ''
  let hierarchyWorkspace = ''
  let lastHierarchy = new Map<string, string[]>()
  let indexBaseline = new Map<string, import('./document-validity').DocumentValidity>()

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
      console.warn('TaskTree 无法完成旧版文件迁移，请在维护入口重试。', error)
      if (needsUser && !legacyReported) {
        legacyReported = true
        await request('notification/pushMsg', { msg: 'TaskTree 无法安全完成历史数据迁移，请检查思源同步状态及历史任务树。', timeout: 12000 }).catch(() => undefined)
      }
    }
  }

  type Notebook = { id: string; name: string; closed: boolean; encrypted: boolean }
  const listInstallationNotebooks = () => request<{ notebooks: Notebook[] }>('notebook/lsNotebooks', {})

  // This pass is deliberately outside passive startup, refresh and V3's data
  // migration fingerprint. Only explicit maintenance may rearrange native UI.
  async function finishPresentation(initial: Schema, replaced = false): Promise<Schema> {
    if (initial.presentationRevision === 1 && !replaced) return initial
    let checked = await verifySchema(initial)
    checked = await maintainSourceViews(checked)
    await verifySchema(checked)
    await maintainPageLayout(checked)
    return checked.presentationRevision === 1 ? verifySchema(checked) : checkpoint(checked, { ...checked, presentationRevision: 1 })
  }

  async function initialize(maintenance: boolean | 'replace-calculation') {
    const { notebooks } = await listInstallationNotebooks()
    if (!Array.isArray(notebooks) || notebooks.some(book => typeof book.closed !== 'boolean' || typeof book.encrypted !== 'boolean' || book.closed || book.encrypted)) {
      throw new Error('无法安全发现 TaskTree 工作空间，请打开所有已关闭或加密的笔记本后重试。')
    }
    const found = await findSchema()
    if (maintenance === 'replace-calculation') {
      if (found?.nativeStorage !== 3 || found.v3Pending || found.recovering) throw new Error('请先完成 V3 升级。')
      await snapshot(found)
      schema = await finishPresentation(await migrateV3(found, true), true)
      return
    }
    if (!maintenance) {
      if (!found) throw new Error('未找到 TaskTree 工作空间。请确认所有设备已同步后再初始化。')
      if (found.recovering || !found.ready || found.nativeStorage !== 3 || found.v3Pending) {
        throw new Error('需要显式升级或继续维护 TaskTree V3。')
      }
      schema = found
      calculationWarning = ''
      return
    }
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
    }
    schema = found ?? await createSchema()
    if (schema.recovering) {
      throw new Error('检测到旧版未完成的数据库恢复；已停止初始化，请先检查原生数据库和保留的历史文件。')
    }
    if (schema.nativeStorage === 3) {
      if (schema.v3Pending !== true) await snapshot(schema)
      schema = await finishPresentation(await migrateV3(schema))
      return
    }
    if (schema.ready) {
      await ensureEdgeDocumentFields(await snapshot(schema))
      schema = await migrateTaskFields(schema)
      await prepareDashboard()
      await migrateLegacyFiles()
      if (schema.nativeStorage !== 2) throw new Error('历史文件尚未完成迁移，请核对后重试。')
      schema = await finishPresentation(await migrateV3(schema))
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
    await installSchema(schema, filenames)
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
    if (schema.nativeStorage !== 2) throw new Error('历史文件尚未完成迁移，请核对后重试。')
    schema = await finishPresentation(await migrateV3(schema))
  }

  async function prepareDashboard() {
    try {
      await formatDashboard(schema)
    } catch (error) {
      console.warn('TaskTree 无法更新原生数据库页的排版。', error)
    }
  }

  async function validateDocuments() {
    // The kernel can remove the bound row when a note disappears. Retain
    // endpoint evidence even if the row and both display relations are gone.
    if (hierarchyWorkspace !== schema.docID) {
      lastHierarchy.clear()
      hierarchyWorkspace = schema.docID
    }
    // Warm instances can also recognize an unbound automatic child without
    // any authored attributes or edges. Never create source rows from this.
    const ids = new Set([...current.tasks.keys(), ...lastHierarchy.keys()])
    const fields = schema.edgeDocuments!
    for (const row of [...current.edges.values(), ...current.orphanEdges]) {
      if (option(row, schema.edges.origin) === sourceOptions.generated.name) continue
      for (const key of [fields.source, fields.target]) {
        const doc = text(row, key)
        if (validID.test(doc)) ids.add(doc)
      }
    }
    indexBaseline = await documentValidity([...ids], true)
    // SQL can lag document-tree metadata. Use positive ID-path evidence (or
    // this instance's last observed path) only to *block* premature progress;
    // it never restores a binding, enrolls a member or proves deletion.
    const unknown = [...indexBaseline].filter(([, state]) => state === 'unknown').map(([id]) => id)
    const ancestry = new Map<string, string[]>()
    for (let i = 0; i < unknown.length; i += 12) {
      await Promise.all(unknown.slice(i, i + 12).map(async id => {
        const previous = lastHierarchy.get(id)
        if (previous) ancestry.set(id, previous)
        const entry = await request<{ path: string; notebook: string }>('filetree/getPathByID', { id }).catch(() => undefined)
        const parts = typeof entry?.path === 'string' ? entry.path.split('/').slice(1) : []
        if (entry && validID.test(entry.notebook) && parts.pop() === id + '.sy' && parts.every(p => validID.test(p))) {
          ancestry.set(id, [entry.notebook, ...parts])
        }
      }))
    }
    for (const tree of current.workspace.trees) {
      const referenced = new Set([...tree.nodes.map(n => n.docId), ...tree.edges.flatMap(e => [e.source, e.target]),
        ...Object.keys(tree.childKinds ?? {}).flatMap(k => k.split(':'))])
      const roots = new Set(tree.nodes.map(n => n.docId))
      tree.missingDocuments = unknown.filter(id => referenced.has(id) || ancestry.get(id)?.some(parent => roots.has(parent))).map(id => ({
        id, title: current.tasks.get(id)?.cells.get(current.taskPrimary)?.block?.content || id,
        path: '', status: 'todo', missing: true, ancestors: ancestry.get(id),
        // A hierarchy hint or override is not authority to reassign a member.
        canReplace: roots.has(id) || tree.edges.some(e => e.source === id || e.target === id),
      }))
    }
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

  async function checkBaseline(docs: Documents) {
    const validity = await documentValidity([...new Set([...indexBaseline.keys(), ...docs.keys()])], true)
    if ([...docs.keys()].some(id => validity.get(id) !== 'exists') ||
        [...indexBaseline].some(([id, state]) => validity.get(id) !== state)) throw new Error('任务文档在同步期间发生变化，请刷新后重试。')
    const latestSchema = await readSchema(schema.docID)
    if (JSON.stringify(latestSchema) !== JSON.stringify(schema)) throw new Error('数据库配置已变化，请刷新。')
    const data = await snapshot(schema)
    if (businessFingerprint(schema, readWorkspace(schema, data, {})) !== businessFingerprint(schema, current)) {
      throw new Error('原生任务或依赖在同步期间发生变化；已保留修改，请刷新后重试。')
    }
    return data
  }

  async function materialize(trees: TaskTree[], input: Record<string, TaskDocument>,
    aggregates: ReturnType<typeof aggregateTasks>, docs: Documents) {
    const calc = schema.calculation!
    const db = await readDatabase(calc)
    const now = Date.now()
    const partial = [...indexBaseline.values()].some(s => s !== 'exists')
    const plan = (database: typeof db) => planCalculation(calc, database, trees, input, aggregates, now, partial)
    const operations = plan(db)
    if (!operations.length) return
    const sources = await checkBaseline(docs)
    if (Object.values(sources).some(source => source.keyValues.some(field => field.key.relation?.avID === calc.avID))) {
      throw new Error('权威库不可关联任务计算库。')
    }
    const fresh = await readDatabase(calc)
    if (JSON.stringify(db.keyValues) !== JSON.stringify(fresh.keyValues)) throw new Error('计算期间数据已变化。')
    assertIsolated(fresh)
    if (operations.some(op => op.avID !== calc.avID)) throw new Error('计算写入目标异常。')
    await transaction(operations)
    if (plan(await readDatabase(calc)).length) throw new Error('计算结果回读未能确认。')
  }

  // Automatic descendants acquire a source row only on an explicit user edit.
  async function editableTask(id: string) {
    requireWritable()
    const docs = await readTreeDocuments(current.workspace.trees.flatMap(tree => tree.nodes.map(node => node.docId)))
    if (!docs.has(id) || !current.workspace.trees.some(tree => withSubtasks(tree, [...docs.values()]).nodes.some(node => node.docId === id))) {
      throw new Error('任务已不在当前任务树中。')
    }
    await checkBaseline(docs)
    if (!current.tasks.has(id)) {
      const row = { id: nodeID(), cells: new Map<string, Cell>() }
      const ops = [insertRows(schema.tasks, [{ id, itemID: row.id, isDetached: false }]),
        updateCell(schema.tasks, row, schema.tasks.document, textCell(id))]
      await transaction(ops)
      current = await verifiedSnapshot(ops)
      if (current.tasks.get(id)?.id !== row.id) throw new Error('任务绑定未能确认。')
    }
    return current
  }

  return {
    dashboardID: () => schema?.docID ?? '',
    calculationWarning: () => calculationWarning,
    async load(maintenance: boolean | 'replace-calculation' = false) {
      await initialize(maintenance)
      current = readWorkspace(schema, await snapshot(schema), {})
      await validateDocuments()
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
      if ([...docs.keys()].some(id => indexBaseline.get(id) === 'unknown') ||
        workspace.trees.some(tree => tree.nodes.some(node => !docs.has(node.docId) && !tree.missingDocuments?.some(d => d.id === node.docId)))) {
        throw new Error('显式任务文档读取不完整，已暂停同步。请检查索引后刷新。')
      }
      if (writeSources) {
        const { operations } = planUpdates(schema, current, workspace, docs, true, false)
        await checkBaseline(docs)
        if (operations.length) {
          await transaction(operations)
          current = await verifiedSnapshot(operations)
        }
      }
      hydrateDocuments(docs)
      const projected = workspace.trees.map(tree => withSubtasks({ ...tree, excluded: undefined }, [...docs.values()]))
      const retainedPaths = new Map<string, string[]>()
      for (const tree of projected) {
        for (const doc of tree.missingDocuments ?? []) if (doc.ancestors) retainedPaths.set(doc.id, doc.ancestors)
        for (const member of tree.nodes) {
          const ancestors = docs.get(member.docId)?.ancestors
          if (ancestors) retainedPaths.set(member.docId, ancestors)
        }
      }
      lastHierarchy = retainedPaths
      const input = Object.fromEntries([...docs].map(([id, doc]) => [id, { ...doc }]))
      for (const tree of projected) for (const doc of tree.missingDocuments ?? []) input[doc.id] ??= doc
      const aggregates = aggregateTasks(input, projected)
      for (const [id, doc] of docs) {
        const summary = aggregates[id]
        if (summary.composite && !(doc.status === 'archived' && summary.status === 'done')) doc.status = summary.status
      }
      try {
        await materialize(projected, input, aggregates, docs)
        calculationWarning = [...indexBaseline.values()].some(s => s !== 'exists')
          ? '部分文档的索引尚未确认。原生计算看板可能保留上次结果，请勿据此推进，请核对并刷新。' : ''
      } catch (error) {
        calculationWarning = '任务计算库未更新，请检查同步后重试或执行 V3 维护。' + (error instanceof Error ? error.message : '')
      }
    },
    async replaceDocument(treeId: string, oldId: string, newId: string) {
      requireWritable()
      const docs = await readTreeDocuments([...current.workspace.trees.flatMap(t => t.nodes.map(n => n.docId)), newId, oldId])
      if (docs.has(oldId)) throw new Error('原文档已恢复，请刷新后重试。')
      const replacement = docs.get(newId)
      if (!replacement || indexBaseline.get(oldId) !== 'unknown') throw new Error('原文档或替换目标的状态已改变，请刷新后重试。')
      const operations = planDocumentReplacement(schema, current, treeId, oldId, replacement, docs)
      await checkBaseline(docs)
      const oldRow = current.tasks.get(oldId)?.id
      const rewrites = current.workspace.trees.find(t => t.id === treeId)!.edges
        .filter(e => e.source === oldId || e.target === oldId).map(edge => {
          const before = { ...edge, tree: treeId, origin: 'manual' as const }
          const after = { ...before, source: edge.source === oldId ? newId : edge.source, target: edge.target === oldId ? newId : edge.target }
          return { row: current.edges.get(edgeKey(before))!.id, after: edgeKey(after) }
        })
      await transaction(operations)
      const checked = await verifiedSnapshot(operations)
      const tree = checked.workspace.trees.find(t => t.id === treeId)
      if (rewrites.some(({ row, after }) => checked.edges.get(after)?.id !== row) ||
        !tree?.nodes.some(n => n.docId === newId) || tree.nodes.some(n => n.docId === oldId) ||
        tree.edges.some(e => e.source === oldId || e.target === oldId) || checked.tasks.get(oldId)?.id !== oldRow) {
        throw new Error('替换未完整确认，请刷新核对，勿重复提交。')
      }
      current = checked
    },
    async createAttributeRow(id: string) {
      await editableTask(id)
    },
    async setStatus(id: string, status: TaskStatus) {
      const latest = await editableTask(id)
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
      const latest = await editableTask(id)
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
