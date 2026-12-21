import { removalContext } from './membership'
import { reactive } from 'vue'
import { addDependency, aggregateTasks, dependenciesFor, edgeId, layoutKey, removeDependency, removeMember, saveNodePosition, withSubtasks, wouldCreateExecutionDeadlock } from './graph'
import type { Dependency, DependencyKind, Point, TaskDocument, TaskStatus, TaskTree, Viewport, Workspace } from './graph'
import { readDocuments, readTreeDocuments } from './siyuan'
import { executionByTree } from './execution'
import { initialPlacement } from './initial-placement'
import { projectCanvas, type Box } from './canvas-projection'
import { layoutGraph } from './layout'
import { archivedTaskIds, withoutArchived } from './archive'
import type { TaskAttributes } from './task-attributes'

type Maintenance = boolean | 'replace-calculation'

export interface Persistence {
  createAttributeRow(id: string): Promise<void>
  load(maintenance?: Maintenance): Promise<Workspace>
  replaceDocument(treeId: string, oldId: string, newId: string): Promise<void>
  sync(workspace: Workspace, documents: Map<string, TaskDocument>, writeSources: boolean): Promise<void>
  setStatus(id: string, status: TaskStatus): Promise<void>
  setAttribute(id: string, field: keyof TaskAttributes, value: TaskAttributes[keyof TaskAttributes]): Promise<void>
  dashboardID(): string
  calculationWarning?(): string
}

export function createWorkspace(storage: Persistence) {
  const state = reactive({
    workspace: { version: 1, trees: [] } as Workspace,
    documents: {} as Record<string, TaskDocument>,
    ready: false,
    error: '',
  })
  let disposed = false
  const arrangements = reactive(new Map<string, symbol>())
  function ensureActive() {
    if (disposed) throw new Error('TaskTree 已停用。')
  }
  let queue: Promise<unknown> = Promise.resolve()
  let refreshPending: Promise<void> | undefined
  let refreshAgain = false
  const views = new Map<string, Pick<TaskTree, 'viewport' | 'collapsed' | 'childPositions' | 'layout'> & { positions: Record<string, Point> }>()
  const initializedViews = new Set<string>()

  function applyViews(workspace: Workspace) {
    for (const tree of workspace.trees) {
      const view = views.get(tree.id)
      // Saved layouts from older versions are deliberately ignored.
      tree.viewport = view?.viewport
      tree.collapsed = view?.collapsed
      tree.childPositions = view?.childPositions
      tree.layout = view?.layout
      for (const node of tree.nodes) {
        const position = view?.positions[node.docId]
        if (position) Object.assign(node, position)
      }
    }
    return workspace
  }

  function captureView(tree: TaskTree, cancelLayout = true) {
    if (cancelLayout) arrangements.delete(tree.id)
    for (const node of tree.nodes) if (node.automatic) {
      (tree.childPositions ??= {})[node.docId] = { x: node.x, y: node.y }
    }
    views.set(tree.id, { viewport: tree.viewport, collapsed: tree.collapsed, childPositions: tree.childPositions,
      layout: tree.layout, positions: Object.fromEntries(tree.nodes.map(node => [node.docId, { x: node.x, y: node.y }])) })
  }

  function viewTree(id: string) {
    const tree = state.workspace.trees.find(item => item.id === id)
    if (!tree) throw new Error('这张任务树已不存在。')
    return tree
  }

  function serialize<T>(operation: () => Promise<T>) {
    // Reject via a Promise even when the instance was disposed while waiting.
    const run = async () => { ensureActive(); return operation() }
    const result = queue.then(() => navigator.locks
      ? navigator.locks.request('siyuan-tasktree-workspace', run)
      : run())
    queue = result.catch(() => undefined)
    return result
  }

  async function documentIndex(workspace: Workspace) {
    return readTreeDocuments(workspace.trees.flatMap(tree => tree.nodes.map(node => node.docId)))
  }

  function publish(workspace: Workspace, documents: TaskDocument[]) {
    ensureActive()
    const retained = new Set(workspace.trees.map(tree => tree.id))
    for (const id of views.keys()) if (!retained.has(id)) {
      views.delete(id)
      initializedViews.delete(id)
      arrangements.delete(id)
    }
    const global = new Map<string, TaskDocument>(workspace.trees.flatMap(tree => tree.missingDocuments ?? []).map(doc => [doc.id, { ...doc, status: 'todo', missing: true as const }]))
    for (const doc of documents) global.set(doc.id, doc)
    state.documents = Object.fromEntries(global)
    state.workspace = applyViews({ ...workspace, trees: workspace.trees.map(tree => withSubtasks(tree, documents)) })
  }

  async function loadDraft(maintenance: Maintenance = false) {
    const workspace = await storage.load(maintenance)
    ensureActive()
    return workspace
  }

  async function load(maintenance: Maintenance = false) {
    const workspace = await loadDraft(maintenance)
    const documents = await documentIndex(workspace)
    ensureActive()
    await storage.sync(workspace, documents, false)
    publish(workspace, [...documents.values()])
    state.ready = true
    state.error = storage.calculationWarning?.() ?? ''
  }

  function refresh(): Promise<void> {
    if (disposed) return Promise.resolve()
    if (refreshPending) {
      refreshAgain = true
      return refreshPending
    }
    // Each pass releases the cross-window lock and yields to queued edits.
    // Coalesce hints while a pass is active, including hints during failure.
    refreshAgain = false
    refreshPending = serialize(load).catch(error => {
      if (!disposed) {
        state.error = error instanceof Error ? error.message : String(error)
        // Keep the last view visible, but do not present a failed structural
        // read as a current, editable snapshot. Successful load replaces it.
        state.workspace.readOnlyReason = state.error
      }
    }).then(() => {
      refreshPending = undefined
      if (refreshAgain && !disposed) return refresh()
    })
    return refreshPending
  }

  function verifyWritable() {
    return serialize(async () => {
      const draft = await loadDraft()
      if (draft.readOnlyReason) throw new Error(draft.readOnlyReason)
    })
  }

  function initializeNewWorkspace(replaceCalculation = false) {
    // Never leave a permission flag for a later timer or queued refresh.
    return serialize(() => load(replaceCalculation ? 'replace-calculation' : true))
  }

  function edit(change: (workspace: Workspace) => void | Promise<void>) {
    return serialize(async () => {
      const draft = await loadDraft()
      if (draft.readOnlyReason) throw new Error(draft.readOnlyReason)
      const original = draft.trees.flatMap(tree => tree.nodes.map(node => node.docId))
      await change(draft)
      const documents = await readTreeDocuments([...original, ...draft.trees.flatMap(tree => tree.nodes.map(node => node.docId))])
      ensureActive()
      await storage.sync(draft, documents, true)
      publish(draft, [...documents.values()])
    })
  }

  function editTree(id: string, change: (tree: TaskTree) => void | Promise<void>) {
    return edit(workspace => {
      const tree = workspace.trees.find(candidate => candidate.id === id)
      if (!tree) throw new Error('这张任务树已不存在。')
      return change(tree)
    })
  }

  function editGraph(id: string, change: (tree: TaskTree, graph: TaskTree, documents: Map<string, TaskDocument>) => void | Promise<void>) {
    return editTree(id, async tree => {
      const documents = await readTreeDocuments(tree.nodes.map(node => node.docId))
      await change(tree, withSubtasks(tree, [...documents.values()]), documents)
    })
  }

  function connect(id: string, dependency: Dependency) {
    return editGraph(id, (tree, graph) => {
      const existing = tree.edges.find(item => edgeId(item) === edgeId(dependency))
      addDependency(graph, dependency)
      if (!existing) tree.edges.push(dependency)
      else existing.kind = dependency.kind
    })
  }

  function setEdgeKind(id: string, dependencyId: string, kind: DependencyKind) {
    return editGraph(id, (tree, graph) => {
      const edge = graph.edges.find(item => edgeId(item) === dependencyId)
      if (!edge) throw new Error('这条依赖已不存在。')
      if (kind === 'hard' && edge.kind !== 'hard' &&
          wouldCreateExecutionDeadlock({ ...graph, edges: graph.edges.filter(item => item !== edge) }, { ...edge, kind })) {
        throw new Error('这条硬依赖与任务组成关系共同形成执行死锁，请调整依赖或任务层级。')
      }
      if (edge.hierarchy) (tree.childKinds ??= {})[edge.target + ':' + edge.source] = kind
      else tree.edges.find(item => edgeId(item) === dependencyId)!.kind = kind
    })
  }

  function deleteEdge(id: string, dependencyId: string) {
    return editGraph(id, (tree, graph) => {
      if (!graph.edges.some(edge => edgeId(edge) === dependencyId)) throw new Error('这条依赖已不存在。')
      removeDependency(tree, dependencyId)
    })
  }

  function prepareRemoval(treeId: string, docId?: string) {
    const context = removalContext(state.workspace.trees, treeId)
    return async () => serialize(async () => {
      const draft = await loadDraft()
      if (draft.readOnlyReason) throw new Error(draft.readOnlyReason)
      const index = await documentIndex(draft)
      const docs = [...index.values()]
      const graphs = draft.trees.map(tree => withSubtasks(tree, docs))
      if (context !== removalContext(graphs, treeId)) {
        throw new Error('任务树、依赖或共享归属已改变。请关闭对话框，刷新并重新确认。')
      }
      if (docId !== undefined) {
        const graph = graphs.find(tree => tree.id === treeId)!
        const node = graph.nodes.find(node => node.docId === docId)
        if (!node) throw new Error('这张任务树中已没有该节点。')
        const tree = draft.trees.find(tree => tree.id === treeId)!
        const ancestors = new Set(index.get(docId)?.ancestors)
        // Even an explicit member can be inherited through another root. A
        // local-only exclusion would let it reappear elsewhere after we had
        // already retired its native attributes and dependent relations.
        if (node.automatic || tree.nodes.some(member => ancestors.has(member.docId))) {
          throw new Error('自动纳入的子任务暂不支持从此树单独移除；已保留任务属性和依赖。')
        }
        removeMember(tree, docId)
      } else {
        draft.trees = draft.trees.filter(tree => tree.id !== treeId)
      }
      ensureActive()
      await storage.sync(draft, index, true)
      publish(draft, docs)
    })
  }

  function removeNode(treeId: string, docId: string) {
    return prepareRemoval(treeId, docId)()
  }

  async function moveNode(id: string, docId: string, point: Point) {
    const tree = viewTree(id)
    if (tree.nodes.some(node => node.docId === docId)) saveNodePosition(tree, docId, point)
    delete tree.layout
    captureView(tree)
  }

  async function moveNodes(id: string, positions: Record<string, Point>) {
    const tree = viewTree(id)
    for (const node of tree.nodes) {
      const point = positions[node.docId]
      if (point) Object.assign(node, point)
    }
    delete tree.layout
    captureView(tree)
  }

  async function setCollapsed(id: string, docId: string, collapsed: boolean) {
    const tree = viewTree(id)
    const next = new Set(tree.collapsed ?? [])
    if (collapsed) next.add(docId)
    else next.delete(docId)
    tree.collapsed = [...next]
    captureView(tree)
  }

  async function setAllCollapsed(id: string, collapsed: boolean) {
    const tree = viewTree(id)
    tree.collapsed = collapsed ? [...new Set((tree.composition ?? []).map(edge => edge.target))] : []
    captureView(tree)
  }

  async function initializeView(id: string) {
    if (initializedViews.has(id)) return false
    const tree = viewTree(id)
    initializedViews.add(id)
    const parent = new Map((tree.composition ?? []).map(edge => [edge.source, edge.target]))
    tree.collapsed = [...new Set((tree.composition ?? []).map(edge => edge.target))]
      .filter(id => parent.has(id))
    try { await arrange(id) } catch (error) { initializedViews.delete(id); throw error }
    return true
  }

  function clearViews() { views.clear(); initializedViews.clear(); arrangements.clear() }

  function dispose() {
    disposed = true
    refreshAgain = false
    clearViews()
  }

  function setViewport(id: string, viewport: Viewport) {
    const tree = viewTree(id)
    tree.viewport = viewport
    const view = views.get(id)
    if (view) view.viewport = viewport
    else captureView(tree, false)
  }

  async function arrange(id: string, showArchived = false) {
    const tree = viewTree(id)
    // Both the renderer and ELK use the same visible graph. Keep the real
    // dependencies and the last positions of hidden cards untouched.
    const visual = showArchived ? tree : withoutArchived(tree, archivedTaskIds(tree, doc => state.documents[doc]?.status))
    if (!visual.nodes.length) return
    const ticket = Symbol()
    arrangements.set(id, ticket)
    const input = layoutKey(visual)
    let result: Awaited<ReturnType<typeof layoutGraph>>
    try {
      result = await layoutGraph(visual)
      if (arrangements.get(id) !== ticket) return
    } finally {
      if (arrangements.get(id) === ticket) arrangements.delete(id)
    }
    const { positions, routes } = result
    const active = state.workspace.trees.find(item => item.id === id)
    if (!active) return
    const current = showArchived ? active : withoutArchived(active, archivedTaskIds(active, doc => state.documents[doc]?.status))
    if (layoutKey(current) !== input) {
      initializedViews.delete(id)
      return
    }
    for (const node of active.nodes) {
      const point = positions.get(node.docId)
      if (point) Object.assign(node, point)
    }
    const arranged = { ...visual, nodes: visual.nodes.map(node => ({ ...node, ...positions.get(node.docId) })) }
    active.layout = { key: layoutKey(arranged), routes }
    captureView(active)
  }

  // This is a view operation after a successful native write. The projected tree
  // now includes the actual descendants, dimensions and inherited visual parents.
  function placeAddedRoot(treeId: string, id: string, previous: ReadonlySet<string>, area: Box, showArchived: boolean) {
    const tree = viewTree(treeId)
    const visual = showArchived ? tree : withoutArchived(tree, archivedTaskIds(tree, key =>
      state.documents[key]?.missing ? undefined : state.documents[key]?.status))
    const projection = projectCanvas(visual)
    const box = projection.boxes.get(id)
    if (!box || previous.has(id) || projection.parent.has(id)) return
    const descendants = [id]
    for (let i = 0; i < descendants.length; i++) descendants.push(...(projection.children.get(descendants[i]) ?? []))
    // An existing explicit descendant belongs to the user's hand-placed layout.
    if (descendants.some(key => previous.has(key))) return
    const obstacles = projection.visible.filter(n => n.docId !== id && !projection.parent.has(n.docId))
      .map(n => projection.boxes.get(n.docId)!)
    const target = initialPlacement(area, box, obstacles)
    const dx = target.x - box.x, dy = target.y - box.y
    const view = views.get(treeId) ?? { positions: {} as Record<string, Point> }
    // Leave auto-projected children auto-projected; only translate saved points.
    // Capture just this insertion so a refresh cannot reset it to the AV row index.
    const group = new Set(descendants)
    for (const node of tree.nodes) {
      if (!group.has(node.docId) || (node.automatic && !tree.childPositions?.[node.docId])) continue
      node.x += dx; node.y += dy
      const point = { x: node.x, y: node.y }
      view.positions[node.docId] = point
      if (node.automatic) tree.childPositions![node.docId] = point
    }
    delete tree.layout
    views.set(treeId, { ...view, childPositions: tree.childPositions, layout: undefined })
    return { ...box, ...target }
  }

  async function addDocument(treeId: string, id: string, point?: Point, replacement?: string) {
    if (replacement) return serialize(async () => {
      await loadDraft()
      await storage.replaceDocument(treeId, replacement, id)
      await load()
    })
    const [doc] = await readDocuments([id])
    if (!doc) throw new Error('找不到这篇思源文档。')
    await editTree(treeId, tree => {
      if (tree.nodes.some(node => node.docId === id)) return
      const position = point ?? { x: 0, y: 0 }
      tree.nodes.push({ docId: id, title: doc.title, ...position })
    })
  }

  function changeStatus(treeId: string, id: string, status: Exclude<TaskStatus, 'archived'>, scope: 'tree' | 'global' = 'tree') {
    const expected = state.documents[id]?.status
    return serialize(async () => {
      const workspace = await loadDraft()
      if (workspace.readOnlyReason) throw new Error(workspace.readOnlyReason)
      const tree = workspace.trees.find(item => item.id === treeId)
      if (!tree) throw new Error('这张任务树已不存在。')
      const index = await documentIndex(workspace)
      ensureActive()
      await storage.sync(workspace, index, false)
      const projected = workspace.trees.map(item => withSubtasks(item, [...index.values()]))
      const graph = projected.find(item => item.id === tree.id)!
      if (!graph.nodes.some(node => node.docId === id)) throw new Error('这张任务树中已没有该节点。')
      const documents = Object.fromEntries(index)
      if (!documents[id]) throw new Error('找不到这篇思源文档。')
      const global = Object.fromEntries(workspace.trees.flatMap(item => item.missingDocuments ?? []).map(doc => [doc.id, { ...doc, status: 'todo' as const, missing: true as const }]))
      Object.assign(global, documents)
      const summaries = aggregateTasks(global, projected)
      if (summaries[id]?.composite) throw new Error('聚合任务状态由子任务计算，请修改原子任务的状态。')
      if (documents[id].status === status) return publish(workspace, [...index.values()])
      if (documents[id].status === 'archived' || (expected && documents[id].status !== expected)) {
        throw new Error('任务状态已改变，请刷新确认后重试。')
      }
      if (status !== 'todo') {
        if (scope === 'global') {
          if (executionByTree(projected, global, summaries)[id]?.global.status !== 'executable') {
            throw new Error('其他任务或依赖已变化，请刷新并检查所有任务树中的前置条件。')
          }
        } else if (dependenciesFor(graph, id, global, summaries).hard.length) {
          throw new Error('请先完成当前树中的硬依赖。')
        }
      }
      ensureActive()
      await storage.setStatus(id, status)
      documents[id].status = status
      // Recompute and materialize all affected ancestors before publishing.
      ensureActive()
      await storage.sync(workspace, index, false)
      publish(workspace, Object.values(documents))
    })
  }

  function changeArchived(id: string, archive: boolean) {
    return serialize(async () => {
      const workspace = await loadDraft()
      if (workspace.readOnlyReason) throw new Error(workspace.readOnlyReason)
      const index = await documentIndex(workspace)
      ensureActive()
      await storage.sync(workspace, index, false)
      const doc = index.get(id)
      if (!doc || doc.missing || !workspace.trees.some(tree => withSubtasks(tree, [...index.values()]).nodes.some(node => node.docId === id))) {
        throw new Error('这项任务已不可用。')
      }
      if (doc.status !== (archive ? 'done' : 'archived')) {
        throw new Error(archive ? '只能归档已完成的任务。' : '这项任务未归档。')
      }
      ensureActive()
      await storage.setStatus(id, archive ? 'archived' : 'done')
      ensureActive()
      await storage.sync(workspace, index, false)
      publish(workspace, [...index.values()])
    })
  }

  function createAttributeRow(id: string) {
    return serialize(async () => {
      const draft = await loadDraft()
      if (draft.readOnlyReason) throw new Error(draft.readOnlyReason)
      await storage.createAttributeRow(id)
      await load()
    })
  }

  function changeAttribute(id: string, field: keyof TaskAttributes, value: TaskAttributes[keyof TaskAttributes]) {
    return serialize(async () => {
      await storage.load()
      ensureActive()
      await storage.setAttribute(id, field, value)
      await load()
    })
  }

  return { state, dispose, dashboardID: storage.dashboardID, refresh, verifyWritable, initializeNewWorkspace, edit, editTree, addDocument, placeAddedRoot, changeStatus, changeArchived, createAttributeRow, changeAttribute, connect, setEdgeKind, deleteEdge, prepareRemoval, removeNode, moveNode, moveNodes, setCollapsed, setAllCollapsed, setViewport, initializeView, clearViews, arrange, isArranging: (id: string) => arrangements.has(id) }
}

export type TaskWorkspace = ReturnType<typeof createWorkspace>
