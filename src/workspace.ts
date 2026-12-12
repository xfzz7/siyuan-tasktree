import { reactive } from 'vue'
import { addDependency, aggregateTasks, dependenciesFor, edgeId, layoutKey, removeDependency, removeMember, replaceMember, saveNodePosition, withSubtasks, wouldCreateExecutionDeadlock } from './graph'
import type { Dependency, DependencyKind, Point, TaskDocument, TaskStatus, TaskTree, Viewport, Workspace } from './graph'
import { readDocuments, readTreeDocuments } from './siyuan'
import { layoutGraph } from './layout'
import { archivedTaskIds, withoutArchived } from './archive'
import type { TaskAttributes } from './task-attributes'

export interface Persistence {
  load(): Promise<Workspace>
  sync(workspace: Workspace, documents: Map<string, TaskDocument>, writeSources: boolean): Promise<void>
  setStatus(id: string, status: TaskStatus): Promise<void>
  setAttribute(id: string, field: keyof TaskAttributes, value: TaskAttributes[keyof TaskAttributes]): Promise<void>
  dashboardID(): string
  requestInitialization?(): void
}

export function createWorkspace(storage: Persistence) {
  const state = reactive({
    workspace: { version: 1, trees: [] } as Workspace,
    documents: {} as Record<string, TaskDocument>,
    ready: false,
    error: '',
  })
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

  function captureView(tree: TaskTree) {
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
    const result = queue.then(() => navigator.locks
      ? navigator.locks.request('siyuan-tasktree-workspace', operation)
      : operation())
    queue = result.catch(() => undefined)
    return result
  }

  async function documentIndex(workspace: Workspace) {
    return readTreeDocuments(workspace.trees.flatMap(tree => tree.nodes.map(node => node.docId)))
  }

  function publish(workspace: Workspace, documents: TaskDocument[]) {
    const global = new Map<string, TaskDocument>(workspace.trees.flatMap(tree => tree.missingDocuments ?? []).map(doc => [doc.id, { ...doc, status: 'todo', missing: true as const }]))
    for (const doc of documents) global.set(doc.id, doc)
    state.documents = Object.fromEntries(global)
    state.workspace = applyViews({ ...workspace, trees: workspace.trees.map(tree => withSubtasks(tree, documents)) })
  }

  async function loadDraft() {
    const workspace = await storage.load()
    // Exclusions belong to this live workspace, not the native schema or AV.
    const previous = new Map(state.workspace.trees.map(tree => [tree.id, tree.excluded]))
    for (const tree of workspace.trees) {
      const excluded = previous.get(tree.id)
      if (excluded?.length) tree.excluded = [...excluded]
    }
    return workspace
  }

  async function load() {
    const workspace = await loadDraft()
    const documents = await documentIndex(workspace)
    await storage.sync(workspace, documents, false)
    publish(workspace, [...documents.values()])
    state.ready = true
    state.error = ''
  }

  function refresh() {
    if (refreshPending) {
      refreshAgain = true
      return refreshPending
    }
    refreshPending = serialize(async () => {
      do {
        refreshAgain = false
        await load()
      } while (refreshAgain)
    }).catch(error => {
      state.error = error instanceof Error ? error.message : String(error)
    }).finally(() => { refreshPending = undefined })
    return refreshPending
  }

  function initializeNewWorkspace() {
    storage.requestInitialization?.()
    return refresh()
  }

  function edit(change: (workspace: Workspace) => void | Promise<void>) {
    return serialize(async () => {
      const draft = await loadDraft()
      if (draft.readOnlyReason) throw new Error(draft.readOnlyReason)
      const original = draft.trees.flatMap(tree => tree.nodes.map(node => node.docId))
      await change(draft)
      const documents = await readTreeDocuments([...original, ...draft.trees.flatMap(tree => tree.nodes.map(node => node.docId))])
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

  function removeNode(id: string, docId: string) {
    return editGraph(id, (tree, graph) => {
      if (!graph.nodes.some(node => node.docId === docId)) throw new Error('这张任务树中已没有该节点。')
      removeMember(tree, docId)
      if (!tree.excluded?.includes(docId)) (tree.excluded ??= []).push(docId)
    })
  }

  async function moveNode(id: string, docId: string, point: Point) {
    const tree = viewTree(id)
    if (tree.nodes.some(node => node.docId === docId)) saveNodePosition(tree, docId, point)
    delete tree.layout
    captureView(tree)
  }

  async function moveNodes(id: string, positions: Record<string, Point>) {
    const tree = viewTree(id)
    const members = new Set(tree.nodes.map(node => node.docId))
    for (const [docId, point] of Object.entries(positions)) {
      if (members.has(docId)) saveNodePosition(tree, docId, point)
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

  function clearViews() { views.clear(); initializedViews.clear() }

  function setViewport(id: string, viewport: Viewport) {
    const tree = viewTree(id)
    tree.viewport = viewport
    captureView(tree)
  }

  async function arrange(id: string, showArchived = false) {
    const tree = viewTree(id)
    // Both the renderer and ELK use the same visible graph. Keep the real
    // dependencies and the last positions of hidden cards untouched.
    const visual = showArchived ? tree : withoutArchived(tree, archivedTaskIds(tree, doc => state.documents[doc]?.status))
    if (!visual.nodes.length) return
    const { positions, routes } = await layoutGraph(visual)
    for (const [docId, point] of positions) saveNodePosition(tree, docId, point)
    const arranged = { ...visual, nodes: visual.nodes.map(node => ({ ...node, ...positions.get(node.docId) })) }
    tree.layout = { key: layoutKey(arranged), routes }
    captureView(tree)
  }

  async function addDocument(treeId: string, id: string, point?: Point, replacement?: string) {
    const [doc] = await readDocuments([id])
    if (!doc) throw new Error('找不到这篇思源文档。')
    await editGraph(treeId, async (tree, graph, documents) => {
      if (replacement) {
        if (documents.has(replacement)) throw new Error('原文档已恢复，请刷新后重试。')
        replaceMember(tree, graph, replacement, doc)
        return
      }
      if (tree.nodes.some(node => node.docId === id)) return
      if (tree.excluded?.length) {
        const subtree = await readTreeDocuments([id])
        if (!subtree.has(id)) throw new Error('找不到这篇思源文档，请刷新后重试。')
        tree.excluded = tree.excluded.filter(item => !subtree.has(item))
      }
      const existing = tree.nodes.at(-1)
      const position = point ?? { x: existing?.x ?? 0, y: existing ? existing.y + 108 : 0 }
      tree.nodes.push({ docId: id, title: doc.title, ...position })
    })
  }

  function changeStatus(treeId: string, id: string, status: Exclude<TaskStatus, 'archived'>) {
    return serialize(async () => {
      const workspace = await loadDraft()
      if (workspace.readOnlyReason) throw new Error(workspace.readOnlyReason)
      const tree = workspace.trees.find(item => item.id === treeId)
      if (!tree) throw new Error('这张任务树已不存在。')
      const index = await documentIndex(workspace)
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
      if (status !== 'todo' && status !== documents[id].status && dependenciesFor(graph, id, global, summaries).hard.length) {
        throw new Error('请先完成当前树中的硬依赖。')
      }
      await storage.setStatus(id, status)
      documents[id].status = status
      // Recompute and materialize all affected ancestors before publishing.
      await storage.sync(workspace, index, false)
      publish(workspace, Object.values(documents))
    })
  }

  function changeArchived(id: string, archive: boolean) {
    return serialize(async () => {
      const workspace = await loadDraft()
      if (workspace.readOnlyReason) throw new Error(workspace.readOnlyReason)
      const index = await documentIndex(workspace)
      await storage.sync(workspace, index, false)
      const doc = index.get(id)
      if (!doc || doc.missing || !workspace.trees.some(tree => withSubtasks(tree, [...index.values()]).nodes.some(node => node.docId === id))) {
        throw new Error('这项任务已不可用。')
      }
      if (doc.status !== (archive ? 'done' : 'archived')) {
        throw new Error(archive ? '只能归档已完成的任务。' : '这项任务未归档。')
      }
      await storage.setStatus(id, archive ? 'archived' : 'done')
      await storage.sync(workspace, index, false)
      publish(workspace, [...index.values()])
    })
  }

  function changeAttribute(id: string, field: keyof TaskAttributes, value: TaskAttributes[keyof TaskAttributes]) {
    return serialize(async () => {
      await storage.load()
      await storage.setAttribute(id, field, value)
      await load()
    })
  }

  return { state, dashboardID: storage.dashboardID, refresh, initializeNewWorkspace, edit, editTree, addDocument, changeStatus, changeArchived, changeAttribute, connect, setEdgeKind, deleteEdge, removeNode, moveNode, moveNodes, setCollapsed, setAllCollapsed, setViewport, initializeView, clearViews, arrange }
}

export type TaskWorkspace = ReturnType<typeof createWorkspace>
