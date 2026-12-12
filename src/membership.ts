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
