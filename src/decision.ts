import type { Inheritance } from './decision-inheritance.ts'
import { topologicalOrder } from './topology.ts'

/** Pure decision heuristic. Values are decision aids, not scheduling guarantees. */
export const DECISION = {
  importance: { 高: 85, 中: 45, 低: 20 },
  weights: { 高: 1, 中: 0.5, 低: 0.25 },
  K: 4, importanceBoundary: 50, urgencyBoundaryHours: 72,
} as const
export interface DecisionTask { id: string; importance?: keyof typeof DECISION.importance; deadline?: number; finished?: boolean }
export interface DecisionEdge { source: string; target: string; kind: 'hard' | 'soft' }
export interface DecisionResult {
  highest?: number; weight: number; base?: number; importance?: number; ownDeadline?: number; deadline?: number
  importanceVia?: string; deadlineVia?: string
  importanceSource?: string; deadlineSource?: string; downstreamCount: number; directCount: number; reachBonus: number
}

// Only forks need an explicit union. One bit per fork travels forward in
// topological order. OR merges duplicate paths before counting the task.
// Process 32 forks at a time to avoid retaining a quadratic reachability table.
function forkTotals(order: string[], next: Map<string, Set<string>>, tasks: Map<string, DecisionTask>) {
  const forks = order.filter(id => (next.get(id)?.size ?? 0) > 1)
  const totals = new Map<string, { count: number; weight: number }>()
  if (!forks.length) return totals
  const index = new Map(order.map((id, i) => [id, i]))
  const children = order.map(id => Array.from(next.get(id) ?? [], key => index.get(key)!))
  const levels = order.map(id => tasks.get(id)!.importance)
  const masks = new Uint32Array(order.length)
  for (let start = 0; start < forks.length; start += 32) {
    const batch = forks.slice(start, start + 32)
    const counters = batch.map(id => {
      const total = { count: 0, weight: 0 }
      totals.set(id, total)
      return total
    })
    masks.fill(0)
    // Seed the children, not the fork itself.
    batch.forEach((id, bit) => {
      for (const child of children[index.get(id)!]) masks[child] |= 1 << bit
    })
    for (let i = index.get(batch[0])! + 1; i < order.length; i++) {
      const mask = masks[i]
      if (!mask) continue
      for (const child of children[i]) masks[child] |= mask
      const level = levels[i]
      if (!level) continue
      for (let bits = mask; bits; bits &= bits - 1) {
        const total = counters[31 - Math.clz32(bits & -bits)]
        total.count++
        total.weight += DECISION.weights[level]
      }
    }
  }
  return totals
}

// For equal values prefer self, then the lowest source ID and next-hop ID.
function preferSource(source: string, via: string, current?: string, currentVia?: string) {
  return current !== undefined && currentVia !== undefined && (source < current || (source === current && via < currentVia))
}

/** Evaluate the active hard DAG. Scores and provenance are independent of display filters. */
export function calculateDecisions(tasks: DecisionTask[], edges: DecisionEdge[], inherited?: Inheritance): Map<string, DecisionResult> {
  const byId = new Map(tasks.map(t => [t.id, t]))
  const next = new Map<string, Set<string>>()
  for (const edge of edges) {
    if (edge.kind !== 'hard' || !byId.has(edge.source) || !byId.has(edge.target) || byId.get(edge.source)?.finished || byId.get(edge.target)?.finished) continue
    if (!next.has(edge.source)) next.set(edge.source, new Set())
    next.get(edge.source)!.add(edge.target)
  }
  // Reject cycles explicitly: a score derived from an inconsistent network is misleading.
  const queue = topologicalOrder(byId.keys(), next)
  if (!queue || queue.length !== tasks.length) throw new Error('有效硬依赖包含循环，无法计算决策建议。')
  // Reverse topological order. A single successor needs only its totals.
  // At forks, count the union of rated descendants, never inherited scores.
  const result = new Map<string, DecisionResult>()
  const totals = forkTotals(queue, next, byId)
  for (const id of queue.reverse()) {
    const task = byId.get(id)!
    const base = task.importance ? DECISION.importance[task.importance] : undefined
    const ownDeadline = Number.isFinite(task.deadline) ? task.deadline : undefined
    const floor = inherited?.get(id)
    let deadline = floor?.deadline?.value ?? ownDeadline, highest: number | undefined = floor?.importance?.value ?? base
    let importanceSource = floor?.importance?.parent ? floor.importance.source : undefined
    let deadlineSource = floor?.deadline?.parent ? floor.deadline.source : undefined
    let importanceVia: string | undefined, deadlineVia: string | undefined
    const fork = totals.get(id)
    let downstreamCount = fork?.count ?? 0, weight = fork?.weight ?? 0
    const children = next.get(id)
    for (const child of children ?? []) {
      const d = result.get(child)!
      const source = d.importanceSource ?? child
      const dueSource = d.deadlineSource ?? child
      if (d.highest !== undefined && (highest === undefined || d.highest > highest ||
        (d.highest === highest && preferSource(source, child, importanceSource, importanceVia)))) {
        highest = d.highest
        importanceSource = source
        importanceVia = child
      }
      if (d.deadline !== undefined && (deadline === undefined || d.deadline < deadline ||
        (d.deadline === deadline && preferSource(dueSource, child, deadlineSource, deadlineVia)))) {
        deadline = d.deadline
        deadlineSource = dueSource
        deadlineVia = child
      }
      if (children?.size === 1) {
        downstreamCount = d.downstreamCount
        weight = d.weight
        const level = byId.get(child)!.importance
        if (level) {
          downstreamCount++
          weight += DECISION.weights[level]
        }
      }
    }
    const ceiling = highest === DECISION.importance.高 ? 100 :
      highest === DECISION.importance.中 ? DECISION.importanceBoundary : DECISION.importance.中
    const reachBonus = highest === undefined ? 0 : (ceiling - highest) * weight / (weight + DECISION.K)
    const importance = highest === undefined ? undefined : highest + reachBonus
    result.set(id, { base, highest, importance, ownDeadline, deadline, importanceSource, deadlineSource,
      importanceVia, deadlineVia, downstreamCount, weight, directCount: children?.size ?? 0, reachBonus })
  }
  return result
}

// Store one hop per winning source, not full paths for the whole graph.
export function decisionPath(scores: ReadonlyMap<string, DecisionResult>, from: string, axis: 'importance' | 'deadline'): string[] {
  const via = axis === 'importance' ? 'importanceVia' : 'deadlineVia'
  const path = [from]
  // Scores come from the validated DAG. Walk iteratively, including on long chains.
  for (let id = scores.get(from)?.[via]; id; id = scores.get(id)?.[via]) path.push(id)
  return path.length > 1 ? path : []
}

/** Stable time coordinates: 72 hours is 0.5; earlier deadlines lie to the right. */
export function urgencyCoordinate(deadline: number, now: number): number {
  const hours = (deadline - now) / 3_600_000
  // Piecewise linear interpolation, with continuous monotonic compressed tails.
  if (hours < 0) return 0.9 + 0.1 * (1 - 1 / (1 - hours / 24))
  if (hours <= 24) return 0.9 - hours / 24 * 0.2
  const boundary = DECISION.urgencyBoundaryHours
  if (hours <= boundary) return 0.5 + (boundary - hours) / (boundary - 24) * 0.2
  if (hours <= 168) return 0.5 - (hours - boundary) / (168 - boundary) * 0.15
  if (hours <= 720) return 0.35 - (hours - 168) / 552 * 0.2
  return 0.15 / (1 + Math.log1p((hours - 720) / 720))
}

/** Match execution.ts: date-only values expire at the end of their local calendar day. */
export function effectiveDeadline(due?: { timestamp: number; end?: number; hasTime: boolean }): number | undefined {
  if (!due) return undefined
  const date = new Date(due.end ?? due.timestamp)
  if (!Number.isFinite(date.getTime())) return undefined
  if (!due.hasTime) date.setHours(23, 59, 59, 999)
  return date.getTime()
}
