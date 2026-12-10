/** Pure, replaceable first-version heuristic. Values are decision aids, not scheduling guarantees. */
export const DECISION = { importance: { 高: 85, 中: 45, 低: 20 }, decay: 0.85, reachFactor: 3, reachCap: 10, importanceBoundary: 50, urgencyBoundaryHours: 72 } as const
export interface DecisionTask { id: string; importance?: keyof typeof DECISION.importance; deadline?: number; finished?: boolean }
export interface DecisionEdge { source: string; target: string; kind: 'hard' | 'soft' }
export interface DecisionResult {
  base?: number; importance?: number; ownDeadline?: number; deadline?: number
  importanceSource?: string; deadlineSource?: string; downstreamCount: number; directCount: number; reachBonus: number
}

/** Deduplicated breadth-first traversal provides shortest paths, and terminates even for malformed graphs. */
export function calculateDecisions(tasks: DecisionTask[], edges: DecisionEdge[]): Map<string, DecisionResult> {
  const byId = new Map(tasks.map(t => [t.id, t]))
  const next = new Map<string, Set<string>>()
  for (const edge of edges) {
    if (edge.kind !== 'hard' || !byId.has(edge.source) || !byId.has(edge.target) || byId.get(edge.source)?.finished || byId.get(edge.target)?.finished) continue
    if (!next.has(edge.source)) next.set(edge.source, new Set())
    next.get(edge.source)!.add(edge.target)
  }
  // Reject cycles explicitly: a score derived from an inconsistent network is misleading.
  const degree = new Map(tasks.map(t => [t.id, 0]))
  for (const children of next.values()) for (const id of children) degree.set(id, degree.get(id)! + 1)
  const queue = [...degree].filter(([, n]) => !n).map(([id]) => id)
  for (let i = 0; i < queue.length; i++) for (const child of next.get(queue[i]) ?? []) {
    const n = degree.get(child)! - 1; degree.set(child, n); if (!n) queue.push(child)
  }
  if (queue.length !== tasks.length) throw new Error('有效硬依赖包含循环，无法计算决策建议。')
  const result = new Map<string, DecisionResult>()
  for (const task of tasks) {
    const base = task.importance ? DECISION.importance[task.importance] : undefined
    const ownDeadline = Number.isFinite(task.deadline) ? task.deadline : undefined
    const distance = new Map<string, number>([[task.id, 0]])
    const pending = [task.id]
    let maxContribution = -Infinity, importanceSource: string | undefined
    let deadline = ownDeadline, deadlineSource: string | undefined, downstreamCount = 0
    for (let i = 0; i < pending.length; i++) {
      const id = pending[i]
      for (const child of next.get(id) ?? []) if (!distance.has(child)) {
        const d = distance.get(id)! + 1
        distance.set(child, d); pending.push(child)
        const downstream = byId.get(child)!
        const score = downstream.importance ? DECISION.importance[downstream.importance] : undefined
        if (score !== undefined) {
          downstreamCount++
          const contribution = score * DECISION.decay ** d
          if (contribution > maxContribution) { maxContribution = contribution; importanceSource = child }
        }
        if (downstream.deadline !== undefined && Number.isFinite(downstream.deadline) && (deadline === undefined || downstream.deadline < deadline)) {
          deadline = downstream.deadline; deadlineSource = child
        }
      }
    }
    const reachBonus = Math.min(DECISION.reachCap, DECISION.reachFactor * Math.log1p(downstreamCount))
    const best = Math.max(base ?? -Infinity, maxContribution)
    result.set(task.id, { base, importance: best === -Infinity ? undefined : Math.min(100, best + reachBonus), ownDeadline, deadline, importanceSource, deadlineSource, downstreamCount, directCount: next.get(task.id)?.size ?? 0, reachBonus })
  }
  return result
}

/** Stable time coordinates: 72 hours is 0.5; earlier deadlines lie to the right. */
export function urgencyCoordinate(deadline: number, now: number): number {
  const hours = (deadline - now) / 3_600_000
  // Piecewise linear interpolation, with continuous monotonic compressed tails.
  if (hours < 0) return 0.9 + 0.1 * (1 - 1 / (1 - hours / 24))
  if (hours <= 24) return 0.9 - hours / 24 * 0.2
  if (hours <= 72) return 0.7 - (hours - 24) / 48 * 0.2
  if (hours <= 168) return 0.5 - (hours - 72) / 96 * 0.15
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
