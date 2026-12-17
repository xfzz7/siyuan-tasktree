import { withSubtasks } from './graph.ts'
import type { TaskDocument, Workspace } from './graph.ts'

/** A derived AV membership may be stale. Only an edit that actually removes a
 * member from the live projection may retire its row. Both projections must
 * use the same document index, including roots removed by the edit. */
export function removedMemberships(before: Workspace, after: Workspace, documents: TaskDocument[]) {
  const remaining = new Map(after.trees.map(tree => [tree.id, tree]))
  const removed = new Map<string, Set<string>>()
  for (const tree of before.trees) {
    const next = remaining.get(tree.id)
    const roots = new Set(next?.nodes.map(node => node.docId))
    if (next && !next.excluded?.length && tree.nodes.every(node => roots.has(node.docId))) continue
    const retained = new Set(next && withSubtasks(next, documents).nodes.map(node => node.docId))
    for (const { docId } of withSubtasks(tree, documents).nodes) {
      if (retained.has(docId)) continue
      if (!removed.has(docId)) removed.set(docId, new Set())
      removed.get(docId)!.add(tree.id)
    }
  }
  return removed
}

/** What a removal dialog is authorizing. A loss of a membership in a
 * different tree can turn a harmless detach into a final row deletion. */
export function removalContext(trees: Workspace['trees'], treeId: string) {
  const tree = trees.find(item => item.id === treeId)
  if (!tree) throw new Error('这张任务树已不存在。')
  const members = new Set(tree.nodes.map(n => n.docId))
  return JSON.stringify([
    tree.id, tree.name,
    tree.nodes.map(node => [node.docId, !!node.automatic]).sort(),
    (tree.composition ?? []).map(edge => [edge.source, edge.target]).sort(),
    [...tree.edges, ...(tree.hiddenHard ?? [])].map(e => [e.source, e.target, e.kind]).sort(),
    trees.filter(other => other !== tree).flatMap(other =>
      other.nodes.filter(node => members.has(node.docId)).map(node => [other.id, node.docId])).sort(),
  ])
}
