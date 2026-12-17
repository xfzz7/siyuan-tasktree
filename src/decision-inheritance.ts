import { DECISION, decisionPath } from './decision.ts'
import type { DecisionResult, DecisionTask } from './decision.ts'
import { topologicalOrder } from './topology.ts'

export interface Composition { source: string; target: string } // child → parent
export interface Origin {
  value: number
  source: string
  parent?: string
}
export type DecisionAxis = 'importance' | 'deadline'
export type Inheritance = ReadonlyMap<string, Partial<Record<DecisionAxis, Origin>>>

export function inheritDecisionAttributes(tasks: DecisionTask[], composition: Composition[]): Inheritance {
  const active = new Map(tasks.filter(task => !task.finished).map(task => [task.id, task]))
  const children = new Map<string, Set<string>>()
  const parents = new Map<string, Set<string>>()
  for (const { source: child, target: parent } of composition) {
    if (!active.has(child) || !active.has(parent)) continue
    if (!children.has(parent)) children.set(parent, new Set())
    if (!parents.has(child)) parents.set(child, new Set())
    children.get(parent)!.add(child)
    parents.get(child)!.add(parent)
  }
  const order = topologicalOrder(active.keys(), children)
  if (!order) throw new Error('有效组成关系包含循环，无法计算决策建议。')
  const result = new Map<string, Partial<Record<DecisionAxis, Origin>>>()
  for (const id of order) {
    const task = active.get(id)!
    const own: Partial<Record<DecisionAxis, Origin>> = {}
    if (task.importance) own.importance = { value: DECISION.importance[task.importance], source: id }
    if (task.deadline !== undefined) own.deadline = { value: task.deadline, source: id }
    for (const parent of parents.get(id) ?? []) for (const axis of ['importance', 'deadline'] as const) {
      const incoming = result.get(parent)?.[axis], current = own[axis]
      if (!incoming) continue
      const better = !current || (axis === 'importance' ? incoming.value > current.value : incoming.value < current.value)
      const tie = current?.value === incoming.value && current.parent !== undefined &&
        (incoming.source < current.source || (incoming.source === current.source && parent < current.parent))
      if (better || tie) own[axis] = { value: incoming.value, source: incoming.source, parent }
    }
    result.set(id, own)
  }
  return result
}

/** Trace the existing winning hard hops, then the contributing composition hops. */
export function decisionExplanation(scores: ReadonlyMap<string, DecisionResult>, inheritance: Inheritance, id: string, axis: DecisionAxis) {
  const hard = decisionPath(scores, id, axis)
  const contributor = hard.at(-1) ?? id
  const ancestors: string[] = []
  for (let parent = inheritance.get(contributor)?.[axis]?.parent; parent; parent = inheritance.get(parent)?.[axis]?.parent) {
    ancestors.push(parent)
  }
  return { hard, ancestors }
}
