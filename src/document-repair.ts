import { insertRows, nodeID, relationCell, selectCell, textCell, updateCell } from './av'
import type { Operation, Row } from './av'
import { sourceOptions, statusOptions } from './av-schema'
import type { Schema } from './av-schema'
import type { readWorkspace } from './av-workspace'
import { edgeId, hasExecutionDeadlock, withSubtasks } from './graph'
import type { TaskDocument } from './graph'
import { topologicalOrder } from './topology'

const validID = /^\d{14}-[a-z0-9]{7}$/
const text = (row: Row, key: string) => row.cells.get(key)?.text?.content ?? ''
const relation = (row: Row, key: string) => row.cells.get(key)?.relation?.blockIDs ?? []

/** Explicitly relink one tree. This cannot infer deletion from a missing index,
 * manufacture the old binding, or turn a replacement into a task merge. */
export function planDocumentReplacement(schema: Schema, current: ReturnType<typeof readWorkspace>,
  treeId: string, oldId: string, newDoc: TaskDocument, docs: Map<string, TaskDocument>): Operation[] {
  if (current.workspace.readOnlyReason) throw new Error(current.workspace.readOnlyReason)
  const newId = newDoc.id
  const ambiguous = '任务或依赖的原生关联有冲突。请在原生库核对后再替换。'
  const { edgeDocuments, edgeTreeID, tasks, edges } = schema
  if (schema.nativeStorage !== 3 || !edgeDocuments || !edgeTreeID) throw new Error('请先完成 V3 升级。')
  const tree = current.workspace.trees.find(candidate => candidate.id === treeId)
  const treeRow = current.treeRows.get(treeId)
  if (!tree || !treeRow) throw new Error('这张任务树已不存在。')
  const available = docs.get(newId)
  if (!validID.test(oldId) || !validID.test(newId) || oldId === newId || newDoc.missing ||
      !available || available.id !== newId || available.missing) {
    throw new Error('请选择另一篇可用的思源文档。')
  }
  if (!tree.missingDocuments?.some(doc => doc.id === oldId) || (docs.has(oldId) && !docs.get(oldId)?.missing)) {
    throw new Error('原文档已可用或缺少确认依据，请刷新后重试。')
  }
  const oldMember = tree.nodes.find(node => node.docId === oldId)
  const replaces = tree.edges.filter(edge => edge.source === oldId || edge.target === oldId)
  if (!oldMember && !replaces.length) throw new Error('无法确认这张树中原文档的成员身份或手动依赖。')
  const index = [...docs.values()]
  if (withSubtasks(tree, index).nodes.some(node => node.docId === newId) ||
      tree.edges.some(edge => edge.source === newId || edge.target === newId)) {
    throw new Error('不能用当前任务树中已有节点或依赖的文档替换。')
  }
  const relevant = new Set([oldId, newId])
  if (Object.keys(tree.childKinds ?? {}).some(pair => pair.split(':').some(id => relevant.has(id)))) {
    throw new Error('该文档涉及父子关系覆盖；请先在原生依赖库核对组成关系。')
  }
  const oldTask = current.tasks.get(oldId)
  const newTask = current.tasks.get(newId)
  if (oldMember && (!oldTask || !relation(oldTask, tasks.explicit).includes(treeRow.id))) throw new Error(ambiguous)
  for (const row of current.allTaskRows.values()) {
    const recorded = text(row, tasks.document)
    if ((row === oldTask && recorded && recorded !== oldId) ||
        (row === newTask && recorded && recorded !== newId) ||
        (recorded === oldId && row !== oldTask) ||
        (recorded === newId && row !== newTask)) throw new Error(ambiguous)
  }

  // Do not reinterpret a malformed edge's durable ID or overwritten relation.
  // A clearly unrelated edge does not prevent this repair.
  const relevantRows = new Set([oldTask?.id, newTask?.id].filter((id): id is string => !!id))
  const boundRows = new Set([...current.tasks.values()].map(row => row.id))
  for (const row of current.orphanEdges) {
    const storedTree = text(row, edgeTreeID)
    const nativeTrees = relation(row, edges.tree)
    if (storedTree !== treeId && !nativeTrees.includes(treeRow.id) && (storedTree || nativeTrees.length)) continue
    const intersects = ([['source', edges.source], ['target', edges.target]] as const).some(([role, key]) => {
      const stored = text(row, edgeDocuments[role])
      const native = relation(row, key)
      if (relevant.has(stored) || native.some(id => relevantRows.has(id))) return true
      return !validID.test(stored) && (native.length !== 1 || !boundRows.has(native[0]))
    })
    if (intersects) throw new Error(ambiguous)
  }

  const nextEdges = tree.edges.map(edge => ({
    ...edge,
    source: edge.source === oldId ? newId : edge.source,
    target: edge.target === oldId ? newId : edge.target,
  }))
  const nextNodes = tree.nodes.filter(node => node.docId !== oldId)
  nextNodes.push({ docId: newId, title: newDoc.title, x: oldMember?.x ?? 0, y: oldMember?.y ?? nextNodes.length * 108 })
  const next = withSubtasks({ ...tree, nodes: nextNodes, edges: nextEdges }, index)
  const seen = new Set<string>()
  const successors = new Map<string, Set<string>>()
  for (const edge of nextEdges) {
    if (edge.source === edge.target || seen.has(edgeId(edge))) throw new Error('替换会产生重复或指向自身的依赖。')
    seen.add(edgeId(edge))
    if (!successors.has(edge.source)) successors.set(edge.source, new Set())
    successors.get(edge.source)!.add(edge.target)
  }
  // Test durable edges even when an endpoint has not yet synced; also test
  // activated parent/child constraints with the replacement subtree expanded.
  if (!topologicalOrder(successors.keys(), successors) || next.hiddenEdgeCount || hasExecutionDeadlock(next)) {
    throw new Error('替换后存在循环依赖或执行死锁，请先调整依赖。')
  }

  const operations: Operation[] = []
  const newRow: Row = newTask ?? { id: nodeID(), cells: new Map() }
  if (!newTask) {
    operations.push(insertRows(tasks, [{ id: newId, itemID: newRow.id, isDetached: false }]),
      updateCell(tasks, newRow, tasks.document, textCell(newId)),
      updateCell(tasks, newRow, tasks.status, selectCell(statusOptions.todo)))
  }
  const memberships = relation(newRow, tasks.explicit)
  if (memberships.includes(treeRow.id)) throw new Error(ambiguous)
  operations.push(updateCell(tasks, newRow, tasks.explicit, relationCell([...memberships, treeRow.id])))
  const manualRows = new Map<string, Row>()
  for (const row of current.edges.values()) {
    const origin = row.cells.get(edges.origin)?.mSelect?.[0]?.content
    if (text(row, edgeTreeID) === treeId && (!origin || origin === sourceOptions.manual.name)) {
      manualRows.set(edgeId({ source: text(row, edgeDocuments.source), target: text(row, edgeDocuments.target) }), row)
    }
  }
  for (const edge of replaces) {
    const row = manualRows.get(edgeId(edge))
    if (!row) throw new Error(ambiguous)
    const role = edge.source === oldId ? 'source' : 'target'
    const linked = relation(row, edges[role])
    if (text(row, edgeDocuments[role]) !== oldId || linked.length > 1 ||
        (linked.length && linked[0] !== oldTask?.id && current.allTaskRows.has(linked[0]))) throw new Error(ambiguous)
    operations.push(updateCell(edges, row, edgeDocuments[role], textCell(newId)),
      updateCell(edges, row, edges[role], relationCell([newRow.id])))
  }
  if (oldTask && oldMember) {
    operations.push(updateCell(tasks, oldTask, tasks.explicit,
      relationCell(relation(oldTask, tasks.explicit).filter(id => id !== treeRow.id))))
  }
  return operations
}
