import type { TaskStatus, TaskTree } from './graph'

/** A tree's archive is only a visibility choice; never feed this into execution or aggregation. */
export function completedArchiveIds(tree: TaskTree, statuses: (id: string) => TaskStatus | undefined) {
  const members = new Set(tree.nodes.map(node => node.docId))
  return new Set((tree.archived ?? []).filter(id => members.has(id) && statuses(id) === 'done'))
}

export function withoutArchived(tree: TaskTree, hidden: ReadonlySet<string>): TaskTree {
  if (!hidden.size) return tree
  const parent = new Map((tree.composition ?? []).map(edge => [edge.source, edge.target]))
  const nodes = tree.nodes.filter(node => !hidden.has(node.docId))
  const retained = new Set(nodes.map(node => node.docId))
  // A separately visible child still belongs on the canvas even when its own
  // completed container is archived. Reparent visually, not in the database.
  const composition = (tree.composition ?? []).flatMap(edge => {
    if (!retained.has(edge.source)) return []
    let target = edge.target
    const seen = new Set([edge.source])
    while (hidden.has(target) && !seen.has(target)) {
      seen.add(target)
      target = parent.get(target) ?? ''
    }
    return retained.has(target) && !seen.has(target) ? [{ source: edge.source, target }] : []
  })
  return { ...tree, nodes, composition, edges: tree.edges.filter(edge => retained.has(edge.source) && retained.has(edge.target)) }
}

export function archivedInEveryMembership(trees: TaskTree[], statuses: (id: string) => TaskStatus | undefined) {
  const archived = new Set<string>(), visible = new Set<string>()
  for (const tree of trees) {
    const ids = completedArchiveIds(tree, statuses)
    for (const node of tree.nodes) (ids.has(node.docId) ? archived : visible).add(node.docId)
  }
  for (const id of visible) archived.delete(id)
  return archived
}
