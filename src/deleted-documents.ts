import type { Workspace } from './graph'

/** Remove only confirmed deleted IDs; relations never imply document deletion. */
export function pruneDeletedDocuments(workspace: Workspace, deleted: Set<string>) {
  if (!deleted.size) return
  for (const tree of workspace.trees) {
    tree.nodes = tree.nodes.filter(node => !deleted.has(node.docId))
    tree.edges = tree.edges.filter(edge => !deleted.has(edge.source) && !deleted.has(edge.target))
    tree.composition = tree.composition?.filter(edge => !deleted.has(edge.source) && !deleted.has(edge.target))
    tree.missingDocuments = tree.missingDocuments?.filter(doc => !deleted.has(doc.id))
    tree.excluded = tree.excluded?.filter(id => !deleted.has(id))
    tree.archived = tree.archived?.filter(id => !deleted.has(id))
    tree.collapsed = tree.collapsed?.filter(id => !deleted.has(id))
    if (tree.childPositions) for (const id of deleted) delete tree.childPositions[id]
    if (tree.childKinds) for (const pair of Object.keys(tree.childKinds)) {
      if (pair.split(':').some(id => deleted.has(id))) delete tree.childKinds[pair]
    }
    delete tree.layout
  }
}
