import { inheritDecisionAttributes } from './decision-inheritance'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { TaskDocument, TaskTree } from './graph'
import { projectDecisionInputs } from './decision-projection'
import { DECISION, calculateDecisions, urgencyCoordinate } from './decision'
import { groupDecisionPoints } from './decision-layout'
import type { PointGroup } from './decision-layout'
import { urgencyX, importanceY } from './matrix-frame'

export interface DecisionView {
  groups: PointGroup[]
  lines: { source: string; target: string; kind: 'hard' | 'soft'; satisfied: boolean }[]
  tones: Record<string, 'locked' | 'done' | 'doing' | 'available'>
  archived: ReadonlySet<string>
  overdue: ReadonlySet<string>
  lifted: ReadonlySet<string>
}

export function useDecisionLayout(
  current: () => TaskTree | undefined, trees: () => TaskTree[], docs: () => Record<string, TaskDocument>, selected: () => string,
) {
  const scope = ref<'tree' | 'all'>('tree')
  const mode = ref<'action' | 'raw'>('action')
  const filter = ref<'executable' | 'unfinished'>('executable')
  const lines = ref<'hidden' | 'selected' | 'all'>('selected')
  const showDone = ref(false), showArchive = ref(false)
  const now = ref(Date.now())
  let timer: ReturnType<typeof setInterval> | undefined
  const tick = () => { now.value = Date.now() }
  onMounted(() => { timer = setInterval(tick, 60_000); window.addEventListener('focus', tick) })
  onBeforeUnmount(() => { clearInterval(timer); window.removeEventListener('focus', tick) })

  const active = computed(() => scope.value === 'all' || !current() ? trees() : [current()!])
  const projection = computed(() => projectDecisionInputs(active.value, trees(), docs()))
  const own = computed(() => calculateDecisions(projection.value.tasks, []))
  const scoring = computed(() => {
    try {
      const p = projection.value
      const inheritance = inheritDecisionAttributes(p.tasks, p.composition)
      return { inheritance, decisions: calculateDecisions(p.tasks, p.effective, inheritance), error: '' }
    }
    catch (e) { return { decisions: undefined, error: e instanceof Error ? e.message : String(e) } }
  })
  const archived = computed(() => new Set(projection.value.tasks.filter(task =>
    task.finished && docs()[task.id]?.status === 'archived').map(task => task.id)))
  const values = computed(() => mode.value === 'raw' ? own.value : scoring.value.decisions)
  const groups = computed(() => {
    const p = projection.value
    const scores = values.value
    if (!scores) return []
    const points = groupDecisionPoints(p.tasks.flatMap(task => {
      const status = p.execution[task.id]?.global.status
      if (task.finished ? !(archived.value.has(task.id) ? showArchive.value : showDone.value) : filter.value === 'executable' && status !== 'executable') return []
      const value = scores.get(task.id)!
      const importance = value.importance
      const deadline = value.deadline
      const urgency = deadline === undefined ? undefined : urgencyCoordinate(deadline, now.value)
      const x = urgency === undefined ? 90 : urgencyX(urgency)
      const y = importance === undefined ? 780 : importanceY(importance)
      return [{ id: task.id, x, y, region: `${urgency === undefined ? 'undated' : urgency >= .5 ? 'urgent' : 'later'}:${importance === undefined ? 'unrated' : importance >= DECISION.importanceBoundary ? 'important' : 'other'}` }]
    }))
    // Put actionable work first in a cluster, then the earliest deadline.
    // Keep the anchor (and its group ID) stable across status changes.
    function rank(id: string) {
      const status = p.execution[id]?.global.status
      return status === 'executable' ? 0 : status === 'blocked' ? 1 : 2
    }
    for (const group of points) group.ids.sort((a, b) => {
      const first = scores.get(a)!, second = scores.get(b)!
      return rank(a) - rank(b) || (first.deadline ?? Infinity) - (second.deadline ?? Infinity) ||
        (second.importance ?? 0) - (first.importance ?? 0) || a.localeCompare(b)
    })
    return points
  })
  const cardData = computed<DecisionView>(() => {
    const p = projection.value
    const tones: DecisionView['tones'] = Object.fromEntries(p.tasks.map(t => [t.id, t.finished ? 'done' :
      p.execution[t.id]?.global.status === 'blocked' ? 'locked' : docs()[t.id]?.status === 'doing' ? 'doing' : 'available']))
    const overdue = new Set<string>()
    for (const [id, d] of values.value ?? []) {
      if (d.deadline !== undefined && d.deadline < now.value && tones[id] !== 'done') overdue.add(id)
    }
    const lifted = new Set<string>()
    if (mode.value === 'action' && scoring.value.decisions) for (const [id, d] of scoring.value.decisions)
      if ((d.importance ?? 0) > (d.base ?? 0) || d.deadlineSource) lifted.add(id)
    const byDoc = new Map(groups.value.flatMap(group => group.ids.map(id => [id, group.id] as const)))
    const unique = new Set<string>()
    const visibleLines: DecisionView['lines'] = []
    if (lines.value !== 'hidden') for (const e of p.relations) {
      if (lines.value === 'selected' && e.source !== selected() && e.target !== selected()) continue
      const source = byDoc.get(e.source), target = byDoc.get(e.target)
      if (!source || !target || source === target) continue
      const key = `${source}|${target}|${e.kind}`
      if (unique.has(key)) continue
      unique.add(key)
      visibleLines.push({ source, target, kind: e.kind, satisfied: tones[e.source] === 'done' })
    }
    return { overdue, groups: groups.value, lines: visibleLines, tones, archived: archived.value, lifted }
  })
  return { now, values, projection, scope, mode, filter, lines, showDone, showArchive, own, scoring, cardData }
}
