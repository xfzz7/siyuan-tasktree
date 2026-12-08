import { appendDatabaseBlock, insertRows, nodeID, primary, readDatabase, relationCell, removeRows, rows, selectCell, textCell, transaction, updateCell, checkboxCell } from './av'
import type { Cell, DatabaseRef, Operation, Row } from './av'
import { createSchema, findOrphanedSchema, findSchema, installSchema, kindOptions, parseSchema, readOption, readSchema, restoreSchemaFromHistory, saveSchema, schemaAttrs, sourceOptions, statusOptions } from './av-schema'
import type { Schema } from './av-schema'
import { formatDashboard, simplifyTaskMembershipView } from './av-dashboard'
import { aggregateTasks, parseWorkspace, withSubtasks } from './graph'
import type { Dependency, Point, TaskDocument, TaskStatus, TaskTree, Workspace } from './graph'
import { documentValidity, jsonFile, pluginStorage, readDirectory, readTreeDocuments, request } from './siyuan'
import { pruneDeletedDocuments } from './deleted-documents'
import { rememberedUnderRoot } from './recovery-membership'

type Origin = keyof typeof sourceOptions
type StoredEdge = Dependency & { tree: string; origin: Origin }
type TreeLayout = Pick<TaskTree, 'viewport' | 'layout' | 'childPositions' | 'collapsed'> & { positions: Record<string, Point> }
type Layouts = Record<string, TreeLayout>
type Documents = Map<string, TaskDocument>
const databaseRoles = ['trees', 'tasks', 'edges'] as const
const databaseDirectory = '/data/storage/av'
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
  return databases
}

function readWorkspace(schema: Schema, data: Awaited<ReturnType<typeof snapshot>>, layouts: Layouts) {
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

  for (const row of rows(data.trees).values()) {
    const id = text(row, schema.trees.legacyID) || row.id
    const name = row.cells.get(treePrimary)?.block?.content?.trim()
    if (!name) continue
    if (byTree.has(id)) throw new Error('TaskTree 数据库中存在重复的任务树 ID。')
    treeIDs.set(row.id, id)
    treeRows.set(id, row)
    byTree.set(id, { ...layouts[id], id, name, nodes: [], edges: [], excluded: [...(schema.excluded?.[id] ?? [])] })
  }
  for (const row of rows(data.tasks).values()) {
    const block = row.cells.get(taskPrimary)?.block
    const docID = block?.id || text(row, schema.tasks.document)
    if (!validID.test(docID) || (block?.refSubtype && block.refSubtype !== 'd')) continue
    if (tasks.has(docID)) throw new Error('TaskTree 数据库中存在重复的文档绑定。')
    tasks.set(docID, row)
    docIDs.set(row.id, docID)
    statuses.set(docID, readOption(statusOptions, option(row, schema.tasks.status), 'todo'))
    for (const treeItem of relation(row, schema.tasks.explicit)) {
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
    if (!tree || !source || !target || source === target || otherTrees.length || otherSources.length || otherTargets.length) {
      orphanEdges.push(row)
      continue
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
    workspace: { version: 1, trees: [...byTree.values()] } satisfies Workspace,
    treeRows, tasks, edges, orphanEdges, statuses, treePrimary, taskPrimary, edgePrimary,
  }
}

function planUpdates(schema: Schema, current: ReturnType<typeof readWorkspace>, workspace: Workspace, docs: Documents,
  writeSources: boolean, migrate: boolean) {
  const operations: Operation[] = []
  const treeRows = new Map(current.treeRows)
  const taskRows = new Map(current.tasks)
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
  // Exclusion is a per-tree presentation/membership choice. It must not remove
  // descendants from the shared composition of a task that is still in a tree.
  const globalTasks = new Map<string, TaskDocument>()
  const targetEdges = new Map<string, { edge: StoredEdge; effective: boolean }>()
  for (const tree of workspace.trees) {
    const treeItem = treeRows.get(tree.id)!.id
    const graph = withSubtasks(tree, [...docs.values()])
    const globalGraph = withSubtasks({ ...tree, excluded: [] }, [...docs.values()])
    const missing = new Map((tree.missingDocuments ?? []).map(doc => [doc.id, doc]))
    for (const node of globalGraph.nodes) {
      const doc = docs.get(node.docId) ?? missing.get(node.docId)
      if (doc) globalTasks.set(node.docId, docs.has(node.docId) ? doc : { ...doc, missing: true })
      required.set(node.docId, node.title)
    }
    for (const node of graph.nodes) {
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
    const activeManual = new Set(graph.edges.filter(edge => !edge.hierarchy).map(edge => edge.source + ':' + edge.target))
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
    for (const [id, row] of current.tasks) {
      const explicitItems = relation(row, schema.tasks.explicit)
      const previousItems = [...explicitItems, ...relation(row, schema.tasks.effective)]
      if (required.has(id) || effective.has(id) || explicitItems.some(item => !knownTreeItems.has(item)) ||
        !previousItems.some(item => knownTreeItems.has(item))) continue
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
    } else if (!row.cells.get(current.taskPrimary)?.block?.id && doc) {
      set(schema.tasks, row, current.taskPrimary, { type: 'block', isDetached: false, block: { id } })
    }
    if (!text(row, schema.tasks.document)) set(schema.tasks, row, schema.tasks.document, textCell(id))
    if (!statuses.has(id) || (migrate && !option(row, schema.tasks.status))) {
      const status = migrate ? doc?.status ?? 'todo' : 'todo'
      set(schema.tasks, row, schema.tasks.status, selectCell(statusOptions[status]))
      statuses.set(id, status)
    }
  }
  const input = Object.fromEntries([...globalTasks].map(([id, doc]) => [id, {
    // An unavailable document cannot prove completion. Keep its stored status
    // for recovery but conservatively count it as unfinished until it returns.
    ...doc, status: doc.missing ? 'todo' : statuses.get(id) ?? 'todo',
  }]))
  const statusChanges: { id: string; before: TaskStatus; after: TaskStatus }[] = []
  for (const [id, aggregate] of Object.entries(aggregateTasks(input))) {
    if (!aggregate.composite || statuses.get(id) === aggregate.status) continue
    const row = taskRows.get(id)
    if (!row) continue
    statusChanges.push({ id, before: statuses.get(id) ?? 'todo', after: aggregate.status })
    set(schema.tasks, row, schema.tasks.status, selectCell(statusOptions[aggregate.status]))
    statuses.set(id, aggregate.status)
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
    if (option(row, schema.edges.origin) === sourceOptions.generated.name ||
      [schema.edges.source, schema.edges.target].some(key => relation(row, key).some(id => removedTasks.has(id)))) {
      staleEdges.push(row.id)
    } else if (row.cells.get(schema.edges.effective)?.checkbox?.checked) {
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

function layoutData(workspace: Workspace): Layouts {
  return Object.fromEntries(workspace.trees.map(tree => [tree.id, {
    viewport: tree.viewport, layout: tree.layout, childPositions: tree.childPositions, collapsed: tree.collapsed,
    positions: Object.fromEntries(tree.nodes.map(({ docId, x, y }) => [docId, { x, y }])),
  }]))
}

interface Recovery {
  tasks: { id: string; docID: string; title: string; status: TaskStatus; treeItems: string[]; effectiveItems?: string[]; ancestors?: string[] }[]
  edges: { id: string; source: string; target: string }[]
}

interface FullBackup {
  version: 1
  schema: Schema
  databases: Awaited<ReturnType<typeof snapshot>>
  layouts: Layouts
  recovery?: Recovery
}

function recoveryData(schema: Schema, current: ReturnType<typeof readWorkspace>, docs: Documents, previous?: Recovery): Recovery {
  const old = new Map(previous?.tasks.map(task => [task.docID, task]) ?? [])
  return {
    tasks: [...current.tasks].map(([docID, row]) => ({
      id: row.id, docID, title: row.cells.get(current.taskPrimary)?.block?.content || '不可用文档',
      status: current.statuses.get(docID) ?? 'todo',
      treeItems: relation(row, schema.tasks.explicit),
      effectiveItems: relation(row, schema.tasks.effective),
      ancestors: docs.get(docID)?.ancestors ?? old.get(docID)?.ancestors,
    })),
    edges: [...current.edges.values()].filter(row => option(row, schema.edges.origin) !== sourceOptions.generated.name)
      .map(row => ({ id: row.id, source: relation(row, schema.edges.source)[0], target: relation(row, schema.edges.target)[0] })),
  }
}

// Restore only rows for documents that the current index positively identifies.
export async function restoreMissingRows(schema: Schema, data: Awaited<ReturnType<typeof snapshot>>, recovery: Recovery) {
  const taskRows = rows(data.tasks), treeRows = rows(data.trees), edgeRows = rows(data.edges)
  const taskPrimary = primary(data.tasks).key.id
  const boundDocuments = new Set([...taskRows.values()].map(row =>
    row.cells.get(taskPrimary)?.block?.id || text(row, schema.tasks.document)).filter(Boolean))
  const missing = recovery.tasks.filter(task => !taskRows.has(task.id) && !boundDocuments.has(task.docID))
  if (!missing.length) return false
  const validity = await documentValidity(missing.map(task => task.docID))
  if ([...validity.values()].some(state => state === 'unknown')) throw new Error('无法确认备份任务文档状态，请稍后刷新。')
  const backups = new Map(recovery.edges.map(edge => [edge.id, edge]))
  const roots = recovery.tasks.filter(task => task.treeItems.some(id => treeRows.has(id))).map(task => task.docID)
  const candidates = missing.filter(task => validity.get(task.docID) === 'exists' &&
    (task.treeItems.some(id => treeRows.has(id)) || task.effectiveItems?.some(id => treeRows.has(id)) ||
      rememberedUnderRoot(task.ancestors, roots) || [...edgeRows.values()].some(row => {
        const backup = backups.get(row.id)
        return relation(row, schema.edges.tree).length === 1 &&
          ((backup?.source === task.id && !relation(row, schema.edges.source).length) ||
           (backup?.target === task.id && !relation(row, schema.edges.target).length))
      })))
  if (!candidates.length) return false
  // A document could have been deleted while the snapshot was being read.
  const rechecked = await documentValidity(candidates.map(task => task.docID))
  if ([...rechecked.values()].some(state => state === 'unknown')) throw new Error('无法确认备份任务文档状态，请稍后刷新。')
  const restorable = candidates.filter(task => rechecked.get(task.docID) === 'exists')
  const restored = new Set(restorable.map(task => task.id))
  const operations: Operation[] = []
  for (const task of restorable) {
    const row = { id: task.id, cells: new Map<string, Cell>() }
    operations.push(insertRows(schema.tasks, [{ id: task.docID, itemID: task.id, isDetached: false }]))
    operations.push(updateCell(schema.tasks, row, schema.tasks.document, textCell(task.docID)))
    operations.push(updateCell(schema.tasks, row, schema.tasks.status, selectCell(statusOptions[task.status])))
    const trees = task.treeItems.filter(id => treeRows.has(id))
    if (trees.length) operations.push(updateCell(schema.tasks, row, schema.tasks.explicit, relationCell(trees)))
    const effective = task.effectiveItems?.filter(id => treeRows.has(id)) ?? []
    if (effective.length) operations.push(updateCell(schema.tasks, row, schema.tasks.effective, relationCell(effective)))
  }
  for (const backup of recovery.edges) {
    const row = edgeRows.get(backup.id)
    if (!row || relation(row, schema.edges.tree).length !== 1) continue
    for (const [key, item] of [[schema.edges.source, backup.source], [schema.edges.target, backup.target]]) {
      if (restored.has(item) && !relation(row, key).length) operations.push(updateCell(schema.edges, row, key, relationCell([item])))
    }
  }
  await transaction(operations)
  return operations.length > 0
}

export function avWorkspace(plugin: string) {
  const legacyFile = pluginStorage(plugin, 'trees.json')
  const layoutFile = pluginStorage(plugin, 'layout.json')
  const location = pluginStorage(plugin, 'av-location.json')
  const recoveryFile = pluginStorage(plugin, 'av-recovery.json')
  const backupFile = pluginStorage(plugin, 'av-backup.json')
  const compositionBackupFile = pluginStorage(plugin, 'av-before-composition.json')
  const aggregateBackupFile = pluginStorage(plugin, 'av-before-aggregate.json')
  const aggregateReportFile = pluginStorage(plugin, 'aggregate-migration-report.json')
  let schema: Schema
  let current: ReturnType<typeof readWorkspace>
  let recovery: Recovery | undefined
  let layouts: Layouts = {}
  let lastDocuments: Documents = new Map()

  async function readBackup() {
    const raw = await backupFile.load() as FullBackup | null
    if (!raw) return undefined
    if (raw.version !== 1 || !raw.schema || !raw.databases || !raw.layouts) throw new Error('TaskTree 完整备份无效，请保留备份文件并检查。')
    const savedSchema = parseSchema(raw.schema.docID, JSON.stringify(raw.schema))
    for (const role of databaseRoles) {
      const db = raw.databases[role] as (typeof raw.databases)[typeof role] & { id?: string }
      if (!db || db.id !== savedSchema[role].avID || !Array.isArray(db.keyValues) ||
        !db.keyValues.some(field => field?.key?.type === 'block') || !hasConfiguredFields(savedSchema[role], db)) {
        throw new Error('TaskTree 完整备份中的数据库无效，请保留备份文件并检查。')
      }
    }
    return raw
  }

  async function restoreBackup(backup: FullBackup) {
    // Never overwrite an existing AV: it may contain newer edits made directly
    // in SiYuan. Restore a missing file before attaching its original AV ID.
    for (const role of databaseRoles) {
      const file = jsonFile(`${databaseDirectory}/${backup.schema[role].avID}.json`)
      if (!await file.load()) await file.save(backup.databases[role])
    }
    const fresh = await createSchema()
    const restored = { ...backup.schema, docID: fresh.docID, ready: false, recovering: true }
    await saveSchema(restored)
    await layoutFile.save(backup.layouts)
    if (backup.recovery) await recoveryFile.save(backup.recovery)
    return restored
  }

  async function repairDatabases() {
    const files = await readDirectory(databaseDirectory)
    const filenames = new Set(files.filter(file => !file.isDir).map(file => file.name))
    const missing = databaseRoles.filter(role => !filenames.has(`${schema[role].avID}.json`))
    if (missing.length) {
      const backup = await readBackup()
      if (!backup || missing.some(role => backup.schema[role].avID !== schema[role].avID ||
        !hasConfiguredFields(schema[role], backup.databases[role]))) {
        throw new Error('TaskTree 的原生数据库文件缺失，且没有匹配的完整备份。请先从思源数据历史或工作区备份恢复缺失文件，再刷新工作台。')
      }
      for (const role of missing) {
        const file = jsonFile(`${databaseDirectory}/${schema[role].avID}.json`)
        if (!await file.load()) await file.save(backup.databases[role])
      }
    }

    const refs = databaseRoles.map(role => schema[role])
    const attached = await request<Record<string, boolean>>('block/checkBlocksExist', {
      ids: refs.map(ref => ref.blockID),
    })
    for (const ref of refs) {
      if (attached[ref.blockID] === false) await appendDatabaseBlock(ref, schema.docID)
    }
  }

  // The dashboard carries the schema so a reinstall can rediscover the same AVs.
  async function initialize() {
    const pointer = await location.load() as { docID?: string } | null
    let found: Schema | undefined
    if (pointer?.docID) {
      const attrs = await request<Record<string, string>>('attr/getBlockAttrs', { id: pointer.docID })
      if (attrs?.['custom-tasktree-databases']) found = parseSchema(pointer.docID, attrs['custom-tasktree-databases'])
    }
    found ??= await findSchema()
    let recovering = false
    if (!found) {
      const backup = await readBackup()
      const saved = await recoveryFile.load() as Recovery | null
      found = await restoreSchemaFromHistory(pointer?.docID || backup?.schema.docID, backup)
      if (!found && backup) {
        found = await restoreBackup(backup)
        recovering = true
      }
      if (!found) {
        const orphan = await findOrphanedSchema(saved?.tasks?.map(task => task.id) ?? [])
        if (orphan) {
          const fresh = await createSchema()
          found = { ...orphan, docID: fresh.docID, recovering: true }
          await saveSchema(found)
          recovering = true
          await request('notification/pushMsg', { msg: 'TaskTree 已接回原数据库。原文档中保存的排除规则无法从数据库文件恢复，请检查任务树。', timeout: 10000 }).catch(() => undefined)
        } else if (pointer?.docID || saved) {
          // Preserve every older recovery clue, but do not import an outdated
          // pre-AV trees.json or mix its row IDs into a new empty database.
          await pluginStorage(plugin, `av-orphaned-${nodeID()}.json`).save({ pointer, recovery: saved, legacy: await legacyFile.load() })
          await recoveryFile.save({ tasks: [], edges: [] } satisfies Recovery)
          await request('notification/pushMsg', { msg: 'TaskTree 未找到原数据库、备份或历史，已准备建立空数据库；旧恢复记录已另存。', timeout: 10000 }).catch(() => undefined)
          recovering = true
        }
      }
    }
    schema = found ?? await createSchema()
    if (recovering && !schema.ready && !schema.recovering) {
      schema = { ...schema, recovering: true }
      await saveSchema(schema)
    }
    if (pointer?.docID !== schema.docID) await location.save({ docID: schema.docID })
    if (schema.ready) {
      await repairDatabases()
      await prepareDashboard()
      return
    }
    await installSchema(schema)
    const legacy = parseWorkspace(recovering || schema.recovering ? null : await legacyFile.load())
    const layouts = layoutData(legacy)
    current = readWorkspace(schema, await snapshot(schema), layouts)
    if (legacy.trees.length && !current.workspace.trees.length) {
      const docs = await readTreeDocuments(legacy.trees.flatMap(tree => tree.nodes.map(node => node.docId)), true)
      await layoutFile.save(layouts)
      const { operations } = planUpdates(schema, current, legacy, docs, true, true)
      await transaction(operations)
      const migrated = readWorkspace(schema, await snapshot(schema), layouts)
      if (legacy.trees.some(tree => !migrated.treeRows.has(tree.id))) throw new Error('TaskTree 数据库迁移回读失败。')
    }
    const { recovering: _recovering, ...initialized } = schema
    schema = { ...initialized, ready: true }
    await saveSchema(schema)
    await prepareDashboard()
  }

  async function prepareDashboard() {
    try {
      await formatDashboard(schema, plugin)
      await simplifyTaskMembershipView(schema.tasks)
    } catch (error) {
      console.warn('TaskTree 无法更新原生数据库页的排版。', error)
    }
  }

  async function checkpoint() {
    const next = recoveryData(schema, current, lastDocuments, recovery)
    if (JSON.stringify(recovery) !== JSON.stringify(next)) {
      await recoveryFile.save(next)
      recovery = next
    }
    const databases = await snapshot(schema)
    await backupFile.save({ version: 1, schema, databases, layouts, recovery } satisfies FullBackup)
  }

  // A failed or incomplete check must abort the whole sync before any deletion.
  // Closed notebooks are omitted from SiYuan's index, so absence is ambiguous.
  async function cleanupDeleted(workspace: Workspace, documents: Documents = new Map()) {
    const ids = new Set<string>([...current.tasks.keys(), ...documents.keys(), ...(recovery?.tasks.map(task => task.docID) ?? [])])
    for (const tree of workspace.trees) {
      for (const node of tree.nodes) ids.add(node.docId)
      for (const id of [...(tree.excluded ?? []), ...(tree.collapsed ?? []), ...Object.keys(tree.childPositions ?? {})]) ids.add(id)
    }
    for (const layout of Object.values(layouts)) {
      for (const id of Object.keys(layout.positions ?? {})) ids.add(id)
    }
    const all = [...ids].filter(id => validID.test(id))
    const validity = await documentValidity(all)
    // Unknown tasks must remain untouched, including their relationships and
    // checkpoint data. Abort this sync and retry after the index is available.
    if ([...validity.values()].some(state => state === 'unknown')) {
      throw new Error('无法安全确认任务文档状态；请检查思源索引和已关闭或加密的笔记本后刷新。')
    }
    const deleted = new Set(all.filter(id => validity.get(id) === 'deleted'))
    if (!deleted.size) return deleted
    const rowIDs = new Set([...current.tasks].filter(([id]) => deleted.has(id)).map(([, row]) => row.id))
    for (const task of recovery?.tasks ?? []) if (deleted.has(task.docID)) rowIDs.add(task.id)
    const edgeIDs = new Set<string>()
    for (const row of [...current.edges.values(), ...current.orphanEdges]) {
      if ([schema.edges.source, schema.edges.target].some(key => relation(row, key).some(id => rowIDs.has(id)))) edgeIDs.add(row.id)
    }
    const existingEdges = rows((await snapshot(schema)).edges)
    for (const edge of recovery?.edges ?? []) {
      const row = existingEdges.get(edge.id)
      if (!row) continue
      // A user may have rebound an edge since the checkpoint. Only use the
      // backup to identify a deleted endpoint when that endpoint is now empty.
      if ((rowIDs.has(edge.source) && !relation(row, schema.edges.source).length) ||
          (rowIDs.has(edge.target) && !relation(row, schema.edges.target).length)) edgeIDs.add(edge.id)
    }
    const operations: Operation[] = []
    const actualEdges = [...edgeIDs].filter(id => existingEdges.has(id))
    const actualTasks = [...current.tasks].filter(([id]) => deleted.has(id)).map(([, row]) => row.id)
    if (actualEdges.length) operations.push(removeRows(schema.edges, actualEdges))
    if (actualTasks.length) operations.push(removeRows(schema.tasks, actualTasks))
    pruneDeletedDocuments(workspace, deleted)
    const excluded = Object.fromEntries(workspace.trees.filter(tree => tree.excluded?.length).map(tree => [tree.id, tree.excluded!]))
    const nextSchema = { ...schema, excluded }
    if (JSON.stringify(schema.excluded ?? {}) !== JSON.stringify(excluded)) operations.unshift({ action: 'setAttrs', id: schema.docID, data: JSON.stringify(schemaAttrs(nextSchema)) })
    await transaction(operations)
    schema = nextSchema
    for (const layout of Object.values(layouts)) {
      for (const id of deleted) {
        delete layout.positions?.[id]
        if (layout.childPositions) delete layout.childPositions[id]
      }
      layout.collapsed = layout.collapsed?.filter(id => !deleted.has(id))
      delete layout.layout
    }
    await layoutFile.save(layouts)
    if (recovery) {
      recovery = { tasks: recovery.tasks.filter(task => !deleted.has(task.docID)), edges: recovery.edges.filter(edge => !rowIDs.has(edge.source) && !rowIDs.has(edge.target)) }
      await recoveryFile.save(recovery)
    }
    current = readWorkspace(schema, await snapshot(schema), layouts)
    return deleted
  }

  return {
    dashboardID: () => schema?.docID ?? '',
    async load() {
      // Recheck even after initialization: the dashboard can be deleted while
      // the workbench is open.
      await initialize()
      schema = await readSchema(schema.docID)
      const [data, savedLayout, savedRecovery] = await Promise.all([snapshot(schema), layoutFile.load(), recoveryFile.load()])
      layouts = (savedLayout as Layouts | null) ?? {}
      recovery = (savedRecovery as Recovery | null) ?? undefined
      const restored = recovery && await restoreMissingRows(schema, data, recovery)
      current = readWorkspace(schema, restored ? await snapshot(schema) : data, layouts)
      await cleanupDeleted(current.workspace)
      return current.workspace
    },
    async sync(workspace: Workspace, docs: Documents, writeSources: boolean) {
      const deleted = await cleanupDeleted(workspace, docs)
      for (const id of deleted) docs.delete(id)
      lastDocuments = docs
      const { operations, statuses, statusChanges } = planUpdates(schema, current, workspace, docs, writeSources, false)
      let nextSchema = schema
      if (writeSources) {
        const excluded = Object.fromEntries(workspace.trees.filter(tree => tree.excluded?.length)
          .map(tree => [tree.id, tree.excluded!]))
        if (JSON.stringify(schema.excluded ?? {}) !== JSON.stringify(excluded)) {
          nextSchema = { ...schema, excluded }
          operations.unshift({ action: 'setAttrs', id: schema.docID, data: JSON.stringify(schemaAttrs(nextSchema)) })
        }
      }
      // The rolling backup is updated after sync. Preserve the last pre-upgrade
      // database snapshot before deleting generated hierarchy rows, once only.
      if ([...current.edges.values(), ...current.orphanEdges].some(row => option(row, schema.edges.origin) === sourceOptions.generated.name) &&
          !await compositionBackupFile.load()) {
        await compositionBackupFile.save({ version: 1, schema, databases: await snapshot(schema), layouts, recovery } satisfies FullBackup)
      }
      // Keep a separate pre-aggregation checkpoint even for installations that
      // already passed the earlier composition migration. Never replace it.
      if (!await aggregateBackupFile.load()) {
        await aggregateBackupFile.save({ version: 1, schema, databases: await snapshot(schema), layouts, recovery } satisfies FullBackup)
      }
      if (!await aggregateReportFile.load()) {
        const overrides = workspace.trees.flatMap(tree => Object.entries(tree.childKinds ?? {}).map(([pair, kind]) => ({ tree: tree.id, pair, kind })))
        await aggregateReportFile.save({ version: 1, statusChanges, overrides })
        if (overrides.length) await request('notification/pushMsg', { msg: 'TaskTree 保留了旧父子依赖覆盖；它们可能与新的组成规则冲突，请检查迁移报告。', timeout: 10000 }).catch(() => undefined)
      }
      // Backups and migration reports can take time. Do not commit a plan
      // based on documents deleted while those asynchronous writes ran.
      const beforeWrite = await documentValidity([...docs.keys()])
      if ([...beforeWrite.values()].some(state => state !== 'exists')) {
        throw new Error('任务文档在同步期间发生变化，请刷新后重试。')
      }
      await transaction(operations)
      schema = nextSchema
      if (writeSources) {
        const next = layoutData(workspace)
        if (JSON.stringify(layouts) !== JSON.stringify(next)) {
          await layoutFile.save(next)
          layouts = next
        }
      }
      if (operations.length) current = readWorkspace(schema, await snapshot(schema), layouts)
      await checkpoint()
      for (const doc of docs.values()) doc.status = statuses.get(doc.id) ?? 'todo'
      for (const tree of workspace.trees) for (const doc of tree.missingDocuments ?? []) {
        doc.status = statuses.get(doc.id) ?? doc.status
      }
    },
    async setStatus(id: string, status: TaskStatus) {
      const task = current.tasks.get(id) ?? readWorkspace(schema, await snapshot(schema), {}).tasks.get(id)
      if (!task) throw new Error('任务在原生数据库中尚未就绪，请刷新后重试。')
      await transaction([updateCell(schema.tasks, task, schema.tasks.status, selectCell(statusOptions[status]))])
      current.statuses.set(id, status)
      await checkpoint()
    },
  }
}
