export type TaskStatus = 'todo' | 'doing' | 'done' | 'archived'

export const isComplete = (status?: TaskStatus) => status === 'done' || status === 'archived'
export type DependencyKind = 'soft' | 'hard'
export type Point = { x: number; y: number }
export type Viewport = Point & { zoom: number }

export interface TaskDocument {
  id: string
  title: string
  path: string
  status: TaskStatus
  ancestors?: string[]
  missing?: true
  attributes?: import('./task-attributes').TaskAttributes
}

export interface Member extends Point {
  docId: string
  title: string
  automatic?: true
}

export interface Dependency {
  source: string
  target: string
  kind: DependencyKind
  hierarchy?: true
}

export interface TaskTree {
  id: string
  name: string
  nodes: Member[]
  edges: Dependency[]
  // Runtime-only conservative constraints from incomplete native hard edges.
  // A missing target means the affected member is unknown within this tree.
  unresolvedHard?: { id: string; target?: string }[]
  composition?: { source: string; target: string }[]
  collapsed?: string[]
  viewport?: Viewport
  childPositions?: Record<string, Point>
  // Keys are parent:child, independent of the dependency arrow.
  childKinds?: Record<string, DependencyKind>
  // Runtime only: do not store these document IDs in the native schema.
  excluded?: string[]
  // Last known hierarchy for unavailable automatic documents; never treated as live document data.
  missingDocuments?: TaskDocument[]
  hiddenEdgeCount?: number
  layout?: { key: string; routes: Record<string, Point[]> }
}

export interface Workspace {
  version: 1
  trees: TaskTree[]
  // Ephemeral: display an incomplete snapshot without authorizing mutations.
  readOnlyReason?: string
}

export interface TaskAggregate {
  total: number
  done: number
  doing: number
  percent: number
  status: TaskStatus
  composite: boolean
}

// Use membership projections before presentation filters such as folding and
// archive. A retained native row alone is not a composition relationship.
export function aggregateTasks(documents: Record<string, TaskDocument>, trees?: readonly TaskTree[]): Record<string, TaskAggregate> {
  const children = new Map<string, Set<string>>()
  const parents = new Map<string, string>()
  let sharedDescendants = false
  function addChild(parent: string, child: string) {
    if (parent === child || !documents[parent] || !documents[child]) return
    const existingParent = parents.get(child)
    if (existingParent && existingParent !== parent) sharedDescendants = true
    parents.set(child, parent)
    const nested = children.get(parent) ?? new Set<string>()
    nested.add(child)
    children.set(parent, nested)
  }
  if (trees) {
    for (const tree of trees) for (const { source, target } of tree.composition ?? []) addChild(target, source)
  } else {
    for (const doc of Object.values(documents)) {
      const parent = [...(doc.ancestors ?? [])].reverse().find(id => id !== doc.id && documents[id])
      if (parent) addChild(parent, doc.id)
    }
  }
  const result: Record<string, TaskAggregate> = {}
  const visiting = new Set<string>()
  const uniqueLeaves = new Map<string, Set<string>>()
  function calculate(id: string): TaskAggregate {
    if (result[id]) return result[id]
    // Malformed document hierarchy must not cause an infinite recursion.
    if (visiting.has(id)) throw new Error('任务文档层级包含循环。')
    visiting.add(id)
    const nested = children.get(id)
    let total = 0, done = 0, doing = 0
    if (nested?.size) {
      // Different trees can connect the same leaf both through an intermediate
      // task and directly to an ancestor. Count that document only once.
      const leaves = sharedDescendants ? new Set<string>() : undefined
      for (const child of nested) {
        const value = calculate(child)
        if (leaves) {
          for (const leaf of uniqueLeaves.get(child)!) leaves.add(leaf)
        } else {
          total += value.total
          done += value.done
          doing += value.doing
        }
      }
      if (leaves) {
        uniqueLeaves.set(id, leaves)
        total = leaves.size
        for (const leaf of leaves) {
          done += Number(!documents[leaf].missing && isComplete(documents[leaf].status))
          doing += Number(!documents[leaf].missing && documents[leaf].status === 'doing')
        }
      }
    } else {
      if (sharedDescendants) uniqueLeaves.set(id, new Set([id]))
      total = 1
      done = Number(!documents[id].missing && isComplete(documents[id].status))
      doing = Number(!documents[id].missing && documents[id].status === 'doing')
    }
    visiting.delete(id)
    const status: TaskStatus = done === total ? 'done' : done || doing ? 'doing' : 'todo'
    return result[id] = { total, done, doing, percent: total ? done / total * 100 : 0, status, composite: !!nested?.size }
  }
  for (const id of Object.keys(documents)) calculate(id)
  return result
}

export function dependenciesFor(tree: TaskTree, target: string, documents: Record<string, TaskDocument>, summaries?: Record<string, TaskAggregate>) {
  return dependencyLookup(tree, summaries ?? aggregateTasks(documents))(target)
}

/** Build once per execution snapshot. Keep original edge order for inherited constraints. */
export function dependencyLookup(tree: TaskTree, aggregate: Record<string, TaskAggregate>) {
  if (!tree.edges.length && !tree.unresolvedHard?.length) return () => ({ hard: [], soft: [] })
  const parents = new Map<string, string[]>()
  for (const edge of tree.composition ?? []) {
    if (!parents.has(edge.source)) parents.set(edge.source, [])
    parents.get(edge.source)!.push(edge.target)
  }
  const incoming = new Map<string, number[]>()
  tree.edges.forEach((edge, index) => {
    if (aggregate[edge.source]?.status === 'done') return
    if (!incoming.has(edge.target)) incoming.set(edge.target, [])
    incoming.get(edge.target)!.push(index)
  })
  const members = new Set(tree.nodes.map(node => node.docId))
  return (target: string) => {
    const targets = new Set([target])
    const indices: number[] = []
    for (const id of targets) {
      for (const parent of parents.get(id) ?? []) targets.add(parent)
      for (const index of incoming.get(id) ?? []) indices.push(index)
    }
    if (targets.size > 1) indices.sort((a, b) => a - b)
    const pending = indices.map(index => tree.edges[index])
    const unresolved: Dependency[] = (tree.unresolvedHard ?? [])
      .filter(edge => !edge.target || !members.has(edge.target) || targets.has(edge.target))
      .map(edge => ({ source: `未确认依赖 ${edge.id}`, target: edge.target ?? target, kind: 'hard' }))
    return {
      hard: [...pending.filter(edge => edge.kind === 'hard'), ...unresolved],
      soft: pending.filter(edge => edge.kind === 'soft'),
    }
  }
}

export function edgeId(edge: Pick<Dependency, 'source' | 'target'>) {
  return `${edge.source}:${edge.target}`
}

function adjacency(edges: Dependency[]) {
  const successors = new Map<string, string[]>()
  for (const { source, target } of edges) {
    const next = successors.get(source) ?? []
    next.push(target)
    successors.set(source, next)
  }
  return successors
}

function reaches(successors: Map<string, string[]>, from: string, to: string) {
  const pending = [from]
  const visited = new Set<string>()
  while (pending.length) {
    const node = pending.pop()!
    if (node === to) return true
    if (visited.has(node)) continue
    visited.add(node)
    for (const child of successors.get(node) ?? []) pending.push(child)
  }
  return false
}

export function addDependency(tree: TaskTree, edge: Dependency) {
  const { source, target } = edge
  if (![source, target].every(id => tree.nodes.some(node => node.docId === id))) {
    throw new Error('连线两端必须是当前任务树中的节点。')
  }
  if (tree.edges.some(existing => edgeId(existing) === edgeId(edge))) {
    throw new Error('这条依赖已存在。')
  }
  if (reaches(adjacency(tree.edges), target, source)) throw new Error('这条连线会形成循环依赖。')
  if (edge.kind === 'hard' && wouldCreateExecutionDeadlock(tree, edge)) {
    throw new Error('这条硬依赖与任务组成关系共同形成执行死锁，请调整依赖或任务层级。')
  }
  tree.edges.push(edge)
}

// An aggregate can complete only after each leaf completes, and its incoming
// constraints apply to all those leaves. Project hard edges onto leaves to
// detect cycles that are invisible in the explicit dependency graph.
function effectiveDependencies(tree: TaskTree, edges: Dependency[]): Dependency[] {
  const children = new Map<string, string[]>()
  for (const edge of tree.composition ?? []) children.set(edge.target, [...(children.get(edge.target) ?? []), edge.source])
  function leaves(id: string, seen = new Set<string>()): string[] {
    if (seen.has(id)) return [id]
    const next = children.get(id)
    if (!next?.length) return [id]
    const path = new Set(seen).add(id)
    return next.flatMap(child => leaves(child, path))
  }
  const effective: Dependency[] = []
  for (const edge of edges) if (edge.kind === 'hard') {
    for (const source of leaves(edge.source)) for (const target of leaves(edge.target)) {
      effective.push({ source, target, kind: 'hard' })
    }
  }
  return effective
}

export function hasExecutionDeadlock(tree: TaskTree, edges: Dependency[] = tree.edges): boolean {
  const effective = effectiveDependencies(tree, edges)
  const successors = adjacency(effective)
  return effective.some(edge => reaches(successors, edge.target, edge.source))
}

export function wouldCreateExecutionDeadlock(tree: TaskTree, edge: Dependency): boolean {
  if (edge.kind !== 'hard') return false
  const added = effectiveDependencies(tree, [edge])
  const successors = adjacency([...effectiveDependencies(tree, tree.edges), ...added])
  return added.some(item => reaches(successors, item.target, item.source))
}

export function withSubtasks(tree: TaskTree, documents: TaskDocument[]): TaskTree {
  const roots = new Set(tree.nodes.map(node => node.docId))
  const members = new Map(tree.nodes.map(node => [node.docId, { ...node }]))
  const liveIds = new Set(documents.map(doc => doc.id))
  const candidates = [...documents, ...(tree.missingDocuments ?? []).filter(doc => !liveIds.has(doc.id))]
  const descendants = candidates.filter(doc => doc.ancestors?.some(id => roots.has(id)))
    .sort((a, b) => a.ancestors!.length - b.ancestors!.length || a.id.localeCompare(b.id))
  const locations = new Set(tree.nodes.map(({ x, y }) => `${x}:${y}`))
  for (const doc of descendants) {
    const position = tree.childPositions?.[doc.id]
    if (position) locations.add(`${position.x}:${position.y}`)
  }

  const edges: Dependency[] = []
  const composition: { source: string; target: string }[] = []
  for (const doc of descendants) {
    const parent = members.get(doc.ancestors!.at(-1)!)
    if (!parent || (tree.excluded?.includes(doc.id) && !roots.has(doc.id))) continue
    if (!members.has(doc.id)) {
      const saved = tree.childPositions?.[doc.id]
      const x = saved?.x ?? parent.x - 276
      let y = saved?.y ?? parent.y
      while (!saved && locations.has(`${x}:${y}`)) y += 108
      const position = { x, y }
      locations.add(`${position.x}:${position.y}`)
      members.set(doc.id, { docId: doc.id, title: doc.title, ...position, automatic: true })
    }

    // An explicit legacy override is user-authored, unlike a generated edge.
    const kind = tree.childKinds?.[parent.docId + ':' + doc.id]
    if (kind) {
      edges.push({ source: doc.id, target: parent.docId, kind, hierarchy: true })
    }
  }

  // An explicitly included descendant may remain visible while an intermediate
  // document is excluded. Connect it to its nearest visible task ancestor so
  // inherited constraints and containment do not disappear with that gap.
  for (const doc of [...candidates].sort((a, b) => (a.ancestors?.length ?? 0) - (b.ancestors?.length ?? 0) || a.id.localeCompare(b.id))) {
    if (!members.has(doc.id)) continue
    const parentId = [...(doc.ancestors ?? [])].reverse().find(id => id !== doc.id && members.has(id))
    if (parentId) composition.push({ source: doc.id, target: parentId })
  }

  const successors = adjacency(edges)
  const projectedEdges = new Set(edges.map(edgeId))
  let hiddenEdgeCount = 0
  for (const edge of tree.edges) {
    const { source, target } = edge
    // Legacy overrides took precedence over matching manual edges. Keep both
    // stored records, but project only the override while the hierarchy exists.
    if (projectedEdges.has(edgeId(edge)) || !members.has(source) || !members.has(target)) continue
    if (reaches(successors, target, source)) {
      hiddenEdgeCount++
      continue
    }
    const next = successors.get(source) ?? []
    next.push(target)
    successors.set(source, next)
    edges.push({ ...edge })
  }
  const projected = { ...tree, nodes: [...members.values()], edges, composition, hiddenEdgeCount }
  if (projected.layout?.key !== layoutKey(projected)) delete projected.layout
  return projected
}

// A visible dependency can represent both an old hierarchy override and a
// matching manual edge. Removing it must remove both underlying records.
export function removeDependency(tree: TaskTree, id: string) {
  tree.edges = tree.edges.filter(edge => edgeId(edge) !== id)
  const [source, target] = id.split(':')
  if (tree.childKinds && source && target) delete tree.childKinds[target + ':' + source]
}

export function saveNodePosition(tree: TaskTree, id: string, point: Point) {
  const member = tree.nodes.find(node => node.docId === id)
  if (member) Object.assign(member, point)
  else (tree.childPositions ??= {})[id] = { x: point.x, y: point.y }
}

export function removeMember(tree: TaskTree, docId: string) {
  tree.nodes = tree.nodes.filter(node => node.docId !== docId)
  tree.edges = tree.edges.filter(edge => edge.source !== docId && edge.target !== docId)
}

// Keep the node position and manual dependencies, without merging into an existing projected node.
export function replaceMember(tree: TaskTree, graph: TaskTree, previousId: string, document: Pick<TaskDocument, 'id' | 'title'>) {
  const explicit = tree.nodes.find(node => node.docId === previousId && !node.automatic)
  const previous = explicit ?? graph.nodes.find(node => node.docId === previousId && node.automatic)
  if (!previous || graph.nodes.some(node => node.docId === document.id)) {
    throw new Error('无法替换为当前树中的节点。')
  }
  const replacedEdges = tree.edges.map(edge => ({
    ...edge,
    source: edge.source === previousId ? document.id : edge.source,
    target: edge.target === previousId ? document.id : edge.target,
  }))
  const ids = new Set<string>()
  for (const edge of replacedEdges) {
    const id = edgeId(edge)
    if (edge.source === edge.target || ids.has(id)) throw new Error('替换后依赖会重复或指向自身，请先调整依赖。')
    ids.add(id)
  }
  if (explicit) {
    explicit.docId = document.id
    explicit.title = document.title
  } else {
    tree.nodes.push({ docId: document.id, title: document.title, x: previous.x, y: previous.y })
    if (!tree.excluded?.includes(previousId)) (tree.excluded ??= []).push(previousId)
  }
  tree.excluded = tree.excluded?.filter(id => id !== document.id)
  tree.edges = replacedEdges
}

export function layoutKey(tree: TaskTree) {
  const positions = tree.nodes.map(({ docId, x, y }) => [docId, x, y])
  return JSON.stringify(['composition-routes-v2', positions, tree.edges.map(edgeId), (tree.composition ?? []).map(edgeId)])
}

function isDictionary(value: unknown, valid: (entry: unknown) => boolean) {
  return value === undefined || (typeof value === 'object' && value !== null &&
    !Array.isArray(value) && Object.values(value).every(valid))
}

function isPoint(value: unknown): value is Point {
  return typeof value === 'object' && value !== null &&
    'x' in value && Number.isFinite(value.x) && 'y' in value && Number.isFinite(value.y)
}

export function parseWorkspace(raw: unknown): Workspace {
  if (raw == null) return { version: 1, trees: [] }

  if (typeof raw !== 'object' || !('version' in raw) || raw.version !== 1 ||
      !('trees' in raw) || !Array.isArray(raw.trees)) {
    throw new Error('任务树数据格式无法读取。请检查插件数据文件。')
  }
  const workspace = raw as Workspace
  const ids = new Set<string>()
  for (const tree of workspace.trees) {
    if (!tree || typeof tree.id !== 'string' || !tree.id || ids.has(tree.id) ||
        typeof tree.name !== 'string' || !Array.isArray(tree.nodes) || !Array.isArray(tree.edges) ||
        !isDictionary(tree.childPositions, isPoint) ||
        !isDictionary(tree.childKinds, value => value === 'soft' || value === 'hard') ||
        (tree.collapsed !== undefined && (!Array.isArray(tree.collapsed) || !tree.collapsed.every(id => typeof id === 'string'))) ||
        (tree.layout !== undefined && (!tree.layout || typeof tree.layout.key !== 'string' ||
          !tree.layout.routes || !isDictionary(tree.layout.routes, value => Array.isArray(value) && value.every(isPoint)))) ||
        (tree.viewport !== undefined && (!isPoint(tree.viewport) ||
          !(tree.viewport.zoom >= 0.15 && tree.viewport.zoom <= 2)))) {
      throw new Error('任务树配置无效。')
    }
    ids.add(tree.id)
    const members = new Set<string>()
    for (const node of tree.nodes) {
      if (!isPoint(node) || typeof node.docId !== 'string' || typeof node.title !== 'string' ||
          node.automatic !== undefined || members.has(node.docId)) throw new Error('任务树节点数据无效。')
      members.add(node.docId)
    }
    const edges = new Set<string>()
    for (const edge of tree.edges) {
      if (!edge || typeof edge.source !== 'string' || typeof edge.target !== 'string' ||
          (!members.has(edge.source) && !/^[0-9]{14}-[a-z0-9]{7}$/.test(edge.source)) ||
          (!members.has(edge.target) && !/^[0-9]{14}-[a-z0-9]{7}$/.test(edge.target)) ||
          edge.hierarchy !== undefined || edge.source === edge.target || edges.has(edgeId(edge)) ||
          (edge.kind !== 'hard' && edge.kind !== 'soft')) throw new Error('任务树依赖数据无效。')
      edges.add(edgeId(edge))
    }
  }
  return workspace
}

// Progress is a per-tree summary of immediate children, independent of the parent's own status.
export function childProgress(tree: TaskTree, id: string, documents: Record<string, TaskDocument>) {
  const children = (tree.composition ?? []).filter(edge => edge.target === id)
  return { total: children.length, done: children.filter(edge => isComplete(documents[edge.source]?.status)).length }
}
