<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Handle, MarkerType, Position, VueFlow } from '@vue-flow/core'
import type { Edge, Node, VueFlowStore } from '@vue-flow/core'
import type { TaskDocument, TaskStatus, TaskTree } from './graph'
import type { TaskWorkspace } from './workspace'
import { projectDecisionInputs } from './decision-projection'
import { calculateDecisions, urgencyCoordinate } from './decision'
import { groupDecisionPoints } from './decision-layout'
import { archivedInEveryMembership } from './archive'

const props = defineProps<{ startAll?: boolean; trees: TaskTree[]; currentTree?: TaskTree; documents: Record<string, TaskDocument>; model: TaskWorkspace; openDocument: (id: string) => void; openTaskList: () => void; readOnly: boolean }>()
const scope = ref<'tree' | 'all'>(props.currentTree && !props.startAll ? 'tree' : 'all')
const mode = ref<'action' | 'raw'>('action')
const filter = ref<'executable' | 'unfinished'>('executable')
const showDone = ref(false)
const showArchived = ref(false)
const edgeMode = ref<'hidden' | 'selected' | 'all'>('selected')
const selected = ref('')
const expanded = ref<string[]>([])
const now = ref(Date.now())
const zoom = ref(1)
const error = ref('')
const busy = ref(false)
let timer: ReturnType<typeof setInterval> | undefined
let flow: VueFlowStore | undefined
let initiallyFitted = false
function fitInitial() { if (!initiallyFitted && flow) { initiallyFitted = true; requestAnimationFrame(() => void flow?.fitView({ padding: 0.08, maxZoom: 1 })) } }
const activeTrees = computed(() => scope.value === 'all' ? props.trees : props.currentTree ? [props.currentTree] : [])
const projection = computed(() => projectDecisionInputs(activeTrees.value, props.trees, props.documents))
const rawAttributes = computed(() => calculateDecisions(projection.value.tasks, []))
const archived = computed(() => {
  const finished = new Set(projection.value.tasks.filter(task => task.finished).map(task => task.id))
  return archivedInEveryMembership(activeTrees.value, id => finished.has(id) ? 'done' : undefined)
})
const scoring = computed(() => {
  try { return { decisions: calculateDecisions(projection.value.tasks, projection.value.effective), error: '' } }
  catch (e) { return { decisions: undefined, error: e instanceof Error ? e.message : String(e) } }
})
const missingCount = computed(() => new Set(activeTrees.value.flatMap(t => t.nodes.filter(n => !props.documents[n.docId] || props.documents[n.docId].missing).map(n => n.docId))).size)
const rawResult = computed(() => rawAttributes.value.get(selected.value))
const result = computed(() => scoring.value.decisions?.get(selected.value))
const execution = computed(() => projection.value.execution[selected.value]?.global)
const selectedDoc = computed(() => props.documents[selected.value])
const composite = computed(() => props.trees.some(t => t.composition?.some(e => e.target === selected.value)))
const sourceName = (id?: string) => id ? props.documents[id]?.title ?? id : '无'
const dateText = (value?: number) => value === undefined ? '未设置' : new Date(value).toLocaleString()
const stateText = (id: string) => {
  const task = taskById.value.get(id)
  if (task?.finished) return archived.value.has(id) ? '已完成 · 已归档' : '已完成'
  const status = projection.value.execution[id]?.global.status
  return status === 'blocked' ? '被阻塞' : status === 'executable' ? props.documents[id]?.status === 'doing' ? '进行中' : '可执行' : '不可用'
}
type Group = ReturnType<typeof groupDecisionPoints>[number]
const taskById = computed(() => new Map(projection.value.tasks.map(t => [t.id, t]) ?? []))
const groups = computed<Group[]>(() => {
  const p = projection.value
  const decisions = mode.value === 'raw' ? rawAttributes.value : scoring.value.decisions
  if (!decisions) return []
  const points: { id: string; x: number; y: number; region: string }[] = []
  for (const task of p.tasks) {
    const status = p.execution[task.id]?.global.status
    if (task.finished ? !(archived.value.has(task.id) ? showArchived.value : showDone.value) : filter.value === 'executable' && status !== 'executable') continue
    const result = decisions.get(task.id)!
    const importance = mode.value === 'raw' ? result.base : result.importance
    const deadline = mode.value === 'raw' ? result.ownDeadline : result.deadline
    const x = deadline === undefined ? 105 : 230 + 1100 * urgencyCoordinate(deadline, now.value)
    const y = importance === undefined ? 780 : 80 + (100 - importance) * 6.2
    const region = `${deadline === undefined ? 'no-date' : x >= 780 ? 'urgent' : 'later'}:${importance === undefined ? 'no-importance' : importance >= 50 ? 'important' : 'other'}`
    points.push({ id: task.id, x, y, region })
  }
  return groupDecisionPoints(points)

})
const neighbors = computed(() => {
  const ids = new Set<string>()
  for (const edge of projection.value.relations ?? []) {
    if (edge.source === selected.value) ids.add(edge.target)
    if (edge.target === selected.value) ids.add(edge.source)
  }
  return ids
})
const nodes = computed<Node[]>(() => [
  { id: '__axes', type: 'axes', position: { x: 0, y: 0 }, draggable: false, selectable: false, focusable: false, zIndex: -1, data: {} },
  ...groups.value.map(group => ({ id: group.id, type: 'point', position: { x: group.x, y: group.y }, draggable: false, selectable: false,
    zIndex: group.ids.includes(selected.value) ? 4 : 2,
    data: { ...group, title: sourceName(group.ids[0]), state: stateText(group.ids[0]), active: group.ids.includes(selected.value), related: group.ids.some(id => neighbors.value.has(id)), decision: scoring.value.decisions?.get(group.ids[0]), deadline: (mode.value === 'raw' ? rawAttributes.value : scoring.value.decisions)?.get(group.ids[0])?.deadline } }))
])
const edges = computed<Edge[]>(() => {
  const p = projection.value
  if (edgeMode.value === 'hidden') return []
  const groupOf = new Map<string, string>()
  for (const group of groups.value) for (const id of group.ids) groupOf.set(id, group.id)
  const seen = new Set<string>()
  return p.relations.flatMap((edge, index) => {
    if (edgeMode.value === 'selected' && edge.source !== selected.value && edge.target !== selected.value) return []
    const source = groupOf.get(edge.source), target = groupOf.get(edge.target)
    if (!source || !target || source === target) return []
    const key = `${source}|${target}|${edge.kind}`
    if (seen.has(key)) return []
    seen.add(key)
    const color = edge.kind === 'hard' ? 'var(--tt-edge-hard)' : 'var(--tt-edge-soft)'
    return [{ id: `${index}:${key}`, source, target, markerEnd: { type: MarkerType.ArrowClosed, color }, style: { stroke: color, strokeDasharray: edge.kind === 'soft' ? '5 5' : undefined } }]
  })
})
function choose(group: Group) {
  if (group.ids.length === 1) { selected.value = group.ids[0]; expanded.value = [] }
  else expanded.value = group.ids
}
function chooseTask(id: string) { selected.value = id; expanded.value = [] }
async function changeStatus(status: TaskStatus) {
  const tree = props.trees.find(t => t.nodes.some(n => n.docId === selected.value))
  if (!tree || props.readOnly || busy.value || (status !== 'todo' && execution.value?.status !== 'executable')) return
  busy.value = true; error.value = ''
  try { await props.model.changeStatus(tree.id, selected.value, status) }
  catch (e) { error.value = e instanceof Error ? e.message : String(e) }
  finally { busy.value = false }
}
function tick() { now.value = Date.now() }
onMounted(() => { timer = setInterval(tick, 60_000); window.addEventListener('focus', tick) })
onBeforeUnmount(() => { clearInterval(timer); window.removeEventListener('focus', tick) })
watch(() => props.currentTree, tree => { if (!tree) scope.value = 'all' })
watch(() => projection.value.tasks, tasks => {
  const available = new Set(tasks.map(task => task.id))
  if (selected.value && !available.has(selected.value)) selected.value = ''
  expanded.value = expanded.value.filter(id => available.has(id))
})
watch([archived, showArchived], ([ids, visible]) => {
  if (!visible && ids.has(selected.value)) selected.value = ''
  if (!visible) expanded.value = expanded.value.filter(id => !ids.has(id))
})
watch([mode, () => scoring.value.error], ([current, scoringError]) => {
  if (current === 'action' && scoringError) { selected.value = ''; expanded.value = [] }
})
</script>

<template>
  <div class="tt-decision">
    <div class="tt-decision-controls">
      <label>范围 <select v-model="scope"><option v-if="currentTree" value="tree">当前任务树</option><option value="all">全部任务</option></select></label>
      <label>模式 <select v-model="mode"><option value="action">行动建议</option><option value="raw">原始属性</option></select></label>
      <label>筛选 <select v-model="filter"><option value="executable">仅可执行</option><option value="unfinished">全部未完成</option></select></label>
      <label><input v-model="showDone" type="checkbox"> 已完成</label>
      <label><input v-model="showArchived" type="checkbox"> 已归档</label>
      <label>依赖线 <select v-model="edgeMode"><option value="hidden">隐藏</option><option value="selected">选中时</option><option value="all">全部</option></select></label>
      <button class="tt-btn" @click="flow?.fitView({ padding: 0.1 })">适合画布</button><span class="tt-decision-legend">↑ 依赖提升 · ▣ 被阻塞 · ◐ 进行中 · 实线硬依赖 / 虚线软依赖</span>
    </div>
    <p v-if="scoring.error" class="tt-alert" role="alert">{{ scoring.error }}<template v-if="mode === 'action'"> 可切换到「原始属性」查看任务。</template></p>
    <p v-if="error" class="tt-alert" role="alert">{{ error }}</p>
    <p v-if="missingCount" class="tt-alert" role="status">{{ missingCount }} 个任务文档暂不可用，未纳入评分；不确定的硬依赖仍按现有规则保守阻塞。</p>
    <div class="tt-decision-body">
      <div class="tt-decision-graph">
        <VueFlow id="decision-matrix" :nodes="nodes" :edges="edges" :nodes-draggable="false" :nodes-connectable="false" :elements-selectable="false"
          :min-zoom="0.15" :max-zoom="2" :zoom-on-double-click="false"
          @init="store => flow = store" @nodes-initialized="fitInitial" @move="({ flowTransform }) => zoom = flowTransform.zoom" @pane-click="selected = ''; expanded = []">
          <template #node-axes>
            <svg class="tt-decision-axes" width="1360" height="850" viewBox="0 0 1360 850" aria-label="横轴紧迫性，纵轴重要性">
              <rect x="230" y="80" width="1100" height="620" fill="var(--b3-theme-surface)" stroke="var(--b3-border-color)" />
              <line x1="780" y1="80" x2="780" y2="700" stroke="var(--b3-border-color)" stroke-dasharray="6 6" />
              <line x1="230" y1="390" x2="1330" y2="390" stroke="var(--b3-border-color)" stroke-dasharray="6 6" />
              <g fill="var(--b3-theme-on-surface)" font-size="18">
                <text x="250" y="110">重要 · 不紧急</text><text x="800" y="110">重要 · 紧急</text>
                <text x="250" y="420">不重要 · 不紧急</text><text x="800" y="420">不重要 · 紧急</text>
                <text x="20" y="45">重要性 ↑</text><text x="1250" y="740">紧迫性 →</text>
                <text x="180" y="87">100</text><text x="185" y="396">50</text><text x="195" y="705">0</text>
                <text x="35" y="730">未设置截止时间</text><text x="30" y="785">未设置重要性</text>
                <text x="230" y="730">远期</text><text x="385" y="730">30天</text><text x="605" y="730">7天</text><text x="765" y="730">3天</text><text x="990" y="730">24小时</text><text x="1200" y="730">截止 / 逾期</text>
              </g>
              <line x1="20" y1="750" x2="1330" y2="750" stroke="var(--b3-border-color)" />
              <line x1="210" y1="80" x2="210" y2="820" stroke="var(--b3-border-color)" />
            </svg>
          </template>
          <template #node-point="{ data }">
            <div class="tt-decision-point" role="button" tabindex="0" :class="{ 'is-active': data.active, 'is-related': data.related, 'is-locked': data.state === '被阻塞', 'is-near': zoom >= 1.1 }" :title="data.ids.length > 1 ? `${data.ids.length} 个任务` : `${data.title} · ${data.state}`" @click.stop="choose(data)" @keydown.enter.stop="choose(data)" @keydown.space.stop.prevent="choose(data)" @dblclick.stop="data.ids.length === 1 && openDocument(data.ids[0])">
              <Handle type="target" :position="Position.Left" /><span class="tt-decision-dot">{{ data.ids.length > 1 ? data.ids.length : data.state === '被阻塞' ? '▣' : data.state === '进行中' ? '◐' : (mode === 'action' && data.decision?.importance > (data.decision?.base ?? 0)) ? '↑' : '•' }}</span><Handle type="source" :position="Position.Right" />
              <span v-if="zoom >= 0.55 && data.ids.length === 1" class="tt-decision-label" :class="{ 'is-suppressed': !data.labelVisible && !data.active }">{{ data.title }}<small v-if="zoom >= 1.1">{{ data.state }} · 自身 {{ documents[data.ids[0]]?.attributes?.importance ?? "未设置" }}<br><template v-if="mode === 'action'">决策 {{ data.decision?.importance?.toFixed(1) ?? "未知" }} · </template>截止 {{ dateText(data.deadline) }}</small></span>
            </div>
          </template>
        </VueFlow>
        <div v-if="!groups.length && (mode === 'raw' || !scoring.error)" class="tt-decision-empty">当前筛选下没有任务</div>
      </div>
      <aside v-if="expanded.length" class="tt-detail tt-decision-detail"><h3>同一坐标的任务（{{ expanded.length }}）</h3><button v-for="id in expanded" :key="id" class="tt-relation" @click="chooseTask(id)">{{ sourceName(id) }} <small>{{ stateText(id) }}</small></button></aside>
      <aside v-else-if="selected && rawResult && selectedDoc" class="tt-detail tt-decision-detail">
        <button class="tt-btn tt-icon-btn tt-close" aria-label="关闭详情" @click="selected = ''">×</button>
        <h2>{{ selectedDoc.title }}</h2><button class="tt-btn" @click="openDocument(selected)">打开思源文档 ↗</button>
        <h3>决策依据</h3>
        <p>自身重要性：{{ selectedDoc.attributes?.importance ?? '未设置' }}（{{ rawResult.base ?? '未知' }}）</p>
        <p>自身截止：{{ dateText(rawResult.ownDeadline) }}</p>
        <template v-if="result">
          <p>决策重要性：{{ result.importance?.toFixed(2) ?? '未知' }}</p>
          <p>主要下游来源：<button v-if="result.importanceSource" class="tt-link" @click="openDocument(result.importanceSource)">{{ sourceName(result.importanceSource) }} ↗</button><span v-else>无</span></p>
          <p>有明确重要性的下游：{{ result.downstreamCount }}；直接影响：{{ result.directCount }}</p>
          <p>决策截止：{{ dateText(result.deadline) }}</p>
          <p>截止来源：<button v-if="result.deadlineSource" class="tt-link" @click="openDocument(result.deadlineSource)">{{ sourceName(result.deadlineSource) }} ↗</button><span v-else>自身或无</span></p>
        </template>
        <p v-else>决策建议不可用；上方仅显示任务自身属性。</p>
        <p>全局执行：{{ stateText(selected) }}</p><p v-for="blocker in execution?.blockers" :key="blocker.treeId + blocker.taskId">{{ blocker.treeName }}：{{ blocker.taskTitle }}</p>
        <details v-if="result"><summary>计算说明</summary><p>下游基础分 × 0.85^最短距离，取最大值；范围附加 {{ result.reachBonus.toFixed(2) }}。这是启发式建议，不是排期或最优调度。</p></details>
        <h3>任务状态</h3><div class="tt-states"><button v-for="status in (['todo','doing','done'] as const)" :key="status" class="tt-btn" :disabled="readOnly || busy || composite || selectedDoc.status === status || (status !== 'todo' && execution?.status !== 'executable')" @click="changeStatus(status)">{{ { todo: '未开始', doing: '进行中', done: '已完成' }[status] }}</button></div>
        <button class="tt-btn" @click="openTaskList">在任务清单中编辑 ↗</button>
        <p>相关依赖（含筛选隐藏的任务）：</p><p v-for="edge in projection.relations.filter(e => e.source === selected || e.target === selected)" :key="edge.source + edge.target + edge.kind">{{ sourceName(edge.source) }} → {{ sourceName(edge.target) }} · {{ edge.kind === 'hard' ? '硬' : '软' }} · {{ edge.treeIds.map(id => trees.find(t => t.id === id)?.name ?? id).join('、') }}</p>
      </aside>
    </div>
  </div>
</template>
