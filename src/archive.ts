import type { TaskStatus, TaskTree } from './graph'

/** Archived is a native task status, independent of tree membership. */
export function archivedTaskIds(tree: TaskTree, statuses: (id: string) => TaskStatus | undefined) {
  return new Set(tree.nodes.filter(node => statuses(node.docId) === 'archived').map(node => node.docId))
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
