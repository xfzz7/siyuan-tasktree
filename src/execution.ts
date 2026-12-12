import { aggregateTasks, dependencyLookup } from './graph.ts'
import type { TaskAggregate, TaskDocument, TaskTree } from './graph.ts'
import type { TaskStatus } from './graph.ts'

export type Executability = 'executable' | 'blocked' | 'not-applicable'
export function boardStatus(status: TaskStatus, execution: Executability): '已归档' | '已完成' | '被阻塞' | '进行中' | '可开始' | undefined {
  if (status === 'archived') return '已归档'
  if (status === 'done') return '已完成'
  if (execution === 'blocked') return '被阻塞'
  if (execution === 'not-applicable') return undefined
  return status === 'doing' ? '进行中' : '可开始'
}
export interface Blocker { treeId: string; treeName: string; taskId: string; taskTitle: string }
export interface ExecutionResult { status: Executability; blockers: Blocker[] }

/** Trees must be projected with withSubtasks before calculating execution. */
export function executionByTree(
  trees: TaskTree[], documents: Record<string, TaskDocument>, summaries: Record<string, TaskAggregate> = aggregateTasks(documents, trees),
): Record<string, { global: ExecutionResult; local: Record<string, ExecutionResult> }> {
  const results: Record<string, { global: ExecutionResult; local: Record<string, ExecutionResult> }> = {}
  for (const tree of trees) {
    const dependencies = dependencyLookup(tree, summaries)
    for (const node of tree.nodes) {
      const document = documents[node.docId]
      const entry = results[node.docId] ??= { global: { status: 'not-applicable', blockers: [] }, local: {} }
      if (!document || document.missing || summaries[node.docId]?.status === 'done') {
        entry.local[tree.id] = { status: 'not-applicable', blockers: [] }
        continue
      }
      const blockers = dependencies(node.docId).hard.map(edge => ({
        treeId: tree.id, treeName: tree.name, taskId: edge.source,
        taskTitle: documents[edge.source]?.title ?? edge.source,
      }))
      entry.local[tree.id] = { status: blockers.length ? 'blocked' : 'executable', blockers }
    }
  }
  for (const entry of Object.values(results)) {
    const local = Object.values(entry.local)
    const blockers = local.flatMap(item => item.blockers)
    entry.global = { status: blockers.length ? 'blocked' : local.some(item => item.status === 'executable') ? 'executable' : 'not-applicable', blockers }
  }
  return results
}

export type Urgency = 'unset' | 'overdue' | 'urgent' | 'approaching' | 'later'
/** `hasTime` distinguishes a calendar date from a precise local timestamp. */
export function urgency(due: { timestamp: number; hasTime: boolean } | null | undefined, now = Date.now()): Urgency {
  if (!due || !Number.isFinite(due.timestamp)) return 'unset'
  const date = new Date(due.timestamp)
  if (!due.hasTime) date.setHours(23, 59, 59, 999)
  const remaining = date.getTime() - now
  if (remaining < 0) return 'overdue'
  if (remaining <= 24 * 60 * 60 * 1000) return 'urgent'
  if (remaining <= 72 * 60 * 60 * 1000) return 'approaching'
  return 'later'
}
