import { inheritDecisionAttributes } from './decision-inheritance.ts'
import type { Composition } from './decision-inheritance.ts'
import { aggregateTasks, constraintEdges } from './graph.ts'
import type { Dependency, TaskDocument, TaskTree } from './graph.ts'
import { executionByTree } from './execution.ts'
import { calculateDecisions, effectiveDeadline } from './decision.ts'
import type { DecisionTask } from './decision.ts'

export interface MatrixEdge extends Dependency { treeIds: string[] }
/** Build once from the complete scope; never filter on executability before scoring. */
export function projectDecisionInputs(trees: TaskTree[], allTrees: TaskTree[], documents: Record<string, TaskDocument>) {
  const aggregates = aggregateTasks(documents, allTrees)
  const execution = executionByTree(allTrees, documents, aggregates)
  const ids = new Set(trees.flatMap(tree => tree.nodes.map(node => node.docId)))
  const tasks: DecisionTask[] = [...ids].sort().flatMap(id => {
    const doc = documents[id]
    return doc && !doc.missing ? [{ id, importance: doc.attributes?.importance, deadline: effectiveDeadline(doc.attributes?.due), finished: aggregates[id]?.status === 'done' }] : []
  })
  const valid = new Set(tasks.map(task => task.id))
  const composition: Composition[] = []
  const relations = new Map<string, MatrixEdge>()
  const effective = new Map<string, MatrixEdge>()
  const put = (map: Map<string, MatrixEdge>, edge: Dependency, treeId: string) => {
    if (!valid.has(edge.source) || !valid.has(edge.target)) return
    // Soft and hard edges in different trees remain distinct for display; a hard edge scores once.
    const key = JSON.stringify([edge.source, edge.target, edge.kind])
    const current = map.get(key)
    if (current) { if (!current.treeIds.includes(treeId)) current.treeIds.push(treeId) }
    else map.set(key, { ...edge, treeIds: [treeId] })
  }
  for (const tree of trees) {
    const children = new Map<string, string[]>()
    for (const edge of tree.composition ?? []) {
      composition.push(edge)
      if (!children.has(edge.target)) children.set(edge.target, [])
      children.get(edge.target)!.push(edge.source)
    }
    for (const edge of tree.edges) put(relations, edge, tree.id)
    for (const edge of constraintEdges(tree)) {
      if (edge.kind !== 'hard') continue
      const descendants = (root: string) => {
        const found = [root], seen = new Set(found)
        for (let i = 0; i < found.length; i++) for (const child of children.get(found[i]) ?? []) if (!seen.has(child)) { seen.add(child); found.push(child) }
        return found
      }
      // An aggregate prerequisite is satisfied by its leaves, and an incoming
      // aggregate constraint is inherited by its descendants. Composition alone
      // contributes no edge: it only expands an explicit hard constraint.
      const targets = descendants(edge.target)
      for (const source of descendants(edge.source)) for (const target of targets) {
        put(effective, { source, target, kind: 'hard' }, tree.id)
      }
    }
  }
  return { tasks, execution, composition, relations: [...relations.values()], effective: [...effective.values()] }
}

/** Strict scoring entry point for consumers that require a decision result. */
export function projectDecisions(...args: Parameters<typeof projectDecisionInputs>) {
  const inputs = projectDecisionInputs(...args)
  const inheritance = inheritDecisionAttributes(inputs.tasks, inputs.composition)
  return { ...inputs, inheritance, decisions: calculateDecisions(inputs.tasks, inputs.effective, inheritance) }
}
