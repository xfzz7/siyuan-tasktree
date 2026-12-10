import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { TaskDocument, TaskTree } from './graph'
import { projectDecisionInputs } from './decision-projection'
import { calculateDecisions, urgencyCoordinate } from './decision'
import { groupDecisionPoints } from './decision-layout'
import type { PointGroup } from './decision-layout'
import { archivedInEveryMembership } from './archive'

export interface DecisionView {
  groups: PointGroup[]
  lines: { source: string; target: string; kind: 'hard' | 'soft'; satisfied: boolean }[]
  tones: Record<string, 'locked' | 'done' | 'doing' | 'available'>
  archived: ReadonlySet<string>
  lifted: ReadonlySet<string>
}
export const matrixFrame = { width: 1360, height: 850, left: 230, top: 80, plotWidth: 1100, plotHeight: 620 }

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
    try { return { decisions: calculateDecisions(projection.value.tasks, projection.value.effective), error: '' } }
    catch (e) { return { decisions: undefined, error: e instanceof Error ? e.message : String(e) } }
  })
  const archived = computed(() => {
    const finished = new Set(projection.value.tasks.filter(task => task.finished).map(task => task.id))
    return archivedInEveryMembership(active.value, id => finished.has(id) ? 'done' : undefined)
  })
  const groups = computed(() => {
    const p = projection.value
    const raw = mode.value === 'raw'
    const values = raw ? own.value : scoring.value.decisions
    if (!values) return []
    const { left, top, plotWidth, plotHeight } = matrixFrame
    return groupDecisionPoints(p.tasks.flatMap(task => {
      const status = p.execution[task.id]?.global.status
      if (task.finished ? !(archived.value.has(task.id) ? showArchive.value : showDone.value) : filter.value === 'executable' && status !== 'executable') return []
      const value = values.get(task.id)!
      const importance = raw ? value.base : value.importance
      const deadline = raw ? value.ownDeadline : value.deadline
      const urgency = deadline === undefined ? undefined : urgencyCoordinate(deadline, now.value)
      const x = urgency === undefined ? 105 : left + plotWidth * urgency
      const y = importance === undefined ? 780 : top + plotHeight * (100 - importance) / 100
      return [{ id: task.id, x, y, region: `${urgency === undefined ? 'undated' : urgency >= .5 ? 'urgent' : 'later'}:${importance === undefined ? 'unrated' : importance >= 50 ? 'important' : 'other'}` }]
    }))
  })
  const cardData = computed<DecisionView>(() => {
    const p = projection.value
    const tones: DecisionView['tones'] = Object.fromEntries(p.tasks.map(t => [t.id, t.finished ? 'done' :
      p.execution[t.id]?.global.status === 'blocked' ? 'locked' : docs()[t.id]?.status === 'doing' ? 'doing' : 'available']))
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
    return { groups: groups.value, lines: visibleLines, tones, archived: archived.value, lifted }
  })
  return { scope, mode, filter, lines, showDone, showArchive, own, scoring, cardData }
}
