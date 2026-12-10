<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Handle, MarkerType, Position, VueFlow } from '@vue-flow/core'
import type { Connection, Edge, Node, NodeDragEvent, NodeMouseEvent, VueFlowStore } from '@vue-flow/core'
import { aggregateTasks, dependenciesFor, edgeId } from './graph'
import { projectCanvas } from './canvas-projection'
import type { Point, TaskDocument, TaskTree, Viewport } from './graph'
import TaskEdge from './TaskEdge.vue'
import { taskNodeSize } from './layout'
import { urgency } from './execution'
import { withoutArchived } from './archive'

const props = defineProps<{
  tree: TaskTree
  documents: Record<string, TaskDocument>
  selected: string
  selectedEdge: string
  archived: ReadonlySet<string>
  showArchived: boolean
  mobile?: boolean
}>()
const emit = defineEmits<{
  select: [id: string]
  selectEdge: [id: string]
  open: [id: string]
  connect: [connection: Connection]
  move: [id: string, position: Point, settled: () => void]
  viewport: [position: Viewport]
  collapse: [id: string, collapsed: boolean]
  moveMany: [positions: Record<string, Point>, settled: () => void]
}>()

interface NodeAppearance {
  title: string
  label: string
  tone: string
  symbol: string
  focus: 'active' | 'related' | 'quiet' | undefined
  composite: boolean
  collapsed: boolean
  percent: number
  count: string
  width: number
  height: number
}
type GraphNode = Node<NodeAppearance>
const nodes = ref<GraphNode[]>([])
const dragging = ref(false)
const connecting = ref(false)
let flow: VueFlowStore | undefined

const focusNeighbors = computed(() => {
  const neighbors = new Set<string>()
  const id = props.selected
  if (!id) return neighbors
  for (const { source, target } of [...props.tree.edges, ...(props.tree.composition ?? [])]) {
    if (source === id) neighbors.add(target)
    if (target === id) neighbors.add(source)
  }
  return neighbors
})

const visualTree = computed(() => props.showArchived ? props.tree : withoutArchived(props.tree, props.archived))
const projection = computed(() => projectCanvas(visualTree.value))
const aggregates = computed(() => aggregateTasks(props.documents))

const incomingNodes = computed<GraphNode[]>(() => projection.value.visible.map(node => {
  const doc = props.documents[node.docId]
  const pending = dependenciesFor(props.tree, node.docId, props.documents, aggregates.value)
  const aggregate = aggregates.value[node.docId]
  const box = projection.value.boxes.get(node.docId)!
  const parentId = projection.value.parent.get(node.docId)
  const parentBox = parentId ? projection.value.boxes.get(parentId) : undefined
  const composite = !!aggregate?.composite || projection.value.children.has(node.docId)
  let state = { label: '待办 · 可开始', tone: 'available', symbol: '◇' }
  if (!doc || doc.missing) state = { label: '文档不可用', tone: 'missing', symbol: '×' }
  else if ((aggregate?.status ?? doc.status) === 'done') state = { label: pending.hard.length ? '已完成 · 存在依赖冲突' : '已完成', tone: 'done', symbol: '✓' }
  else if (pending.hard.length) state = { label: (aggregate?.status ?? doc.status) === 'doing' ? '进行中 · 硬依赖冲突' : '待办 · 硬依赖待完成', tone: 'locked', symbol: '▣' }
  else if ((aggregate?.status ?? doc.status) === 'doing') state = { label: '进行中', tone: 'doing', symbol: '◐' }
  else if (pending.soft.length) state = { label: '有未完成的软依赖', tone: 'warn', symbol: '!' }
  if (doc && !doc.missing) {
    const due = doc.attributes?.due
    const level = urgency(due && { timestamp: due.end ?? due.timestamp, hasTime: due.hasTime })
    const hints = [doc.attributes?.importance && `重要性${doc.attributes.importance}`, level === 'overdue' ? '逾期' : level === 'urgent' ? '临近截止' : ''].filter(Boolean)
    if (hints.length) state.label += ` · ${hints.join(' · ')}`
  }
  if (props.archived.has(node.docId)) state.label += ' · 已归档'
  let focus: NodeAppearance['focus']
  if (props.selected) {
    focus = props.selected === node.docId ? 'active' : focusNeighbors.value.has(node.docId) ? 'related' : 'quiet'
  }
  return {
    id: node.docId, type: composite ? 'composite' : 'task',
    parentNode: parentId, position: { x: box.x - (parentBox?.x ?? 0), y: box.y - (parentBox?.y ?? 0) },
    style: composite ? { width: `${box.width}px`, height: `${box.height}px` } : undefined,
    sourcePosition: Position.Right, targetPosition: Position.Left,
    selected: props.selected === node.docId,
    zIndex: composite ? 0 : focus === 'active' ? 4 : 2,
    data: { title: doc?.title ?? node.title, ...state, focus, composite, collapsed: !!props.tree.collapsed?.includes(node.docId), percent: aggregate?.percent ?? 0, count: `${aggregate?.done ?? 0}/${aggregate?.total ?? 0}`, width: box.width, height: box.height },
  }
}))

watch([incomingNodes, dragging], ([next, active]) => {
  if (!active) nodes.value = next
}, { immediate: true })

const edges = computed<Edge[]>(() => projection.value.edgeGroups.map(group => {
  const actual = props.tree.edges.find(edge => edgeId(edge) === group.ids[0])!
  const proxy = group.ids.length > 1 || group.ids[0] !== `${group.source}:${group.target}`
  const satisfied = group.ids.every(id => {
    const edge = props.tree.edges.find(item => edgeId(item) === id)!
    return (aggregates.value[edge.source]?.status ?? props.documents[edge.source]?.status) === 'done'
  })
  const stroke = satisfied ? 'var(--tt-edge-done)' : actual.kind === 'soft' ? 'var(--tt-edge-soft)' : 'var(--tt-edge-hard)'
  const direct = !!props.selected && (group.source === props.selected || group.target === props.selected)
  return {
    id: proxy ? `proxy:${group.source}:${group.target}` : group.ids[0], source: group.source, target: group.target, type: 'task',
    data: { bends: !proxy && !dragging.value && !props.tree.composition?.length ? props.tree.layout?.routes[group.ids[0]] : undefined, title: proxy ? `折叠容器内的 ${group.ids.length} 条真实依赖：${group.ids.map(id => {
      const edge = props.tree.edges.find(item => edgeId(item) === id)!
      return `${props.documents[edge.source]?.title ?? edge.source} → ${props.documents[edge.target]?.title ?? edge.target}`
    }).join('；')}` : undefined, count: proxy ? group.ids.length : undefined },
    selectable: !proxy,
    class: props.selected && !direct ? 'tt-edge-quiet' : direct ? 'tt-edge-direct' : undefined,
    zIndex: direct ? 2 : 1,
    markerEnd: { type: MarkerType.ArrowClosed, color: stroke, width: 16, height: 16 },
    style: { stroke, strokeWidth: group.ids[0] === props.selectedEdge && !proxy ? 3.5 : direct ? 2.75 : 2,
      strokeDasharray: satisfied ? undefined : '6 6' },
  }
}))

function borderPath(width: number, height: number) {
  const r = Math.min(12, width / 2, height / 2), x = width - 1, y = height - 1
  return `M ${width / 2} 1 H ${x-r} Q ${x} 1 ${x} ${1+r} V ${y-r} Q ${x} ${y} ${x-r} ${y} H ${1+r} Q 1 ${y} 1 ${y-r} V ${1+r} Q 1 1 ${1+r} 1 Z`
}

watch(() => props.selected, (id, _previous, onCleanup) => {
  if (!id) return
  const frame = requestAnimationFrame(() => keepFocusInView(id))
  onCleanup(() => cancelAnimationFrame(frame))
}, { flush: 'post' })

function keepFocusInView(id: string) {
  const pane = flow?.vueFlowRef.value
  const element = pane?.querySelector(`.vue-flow__node[data-id="${CSS.escape(id)}"]`)
  if (!flow || !pane || !element) return

  const bounds = pane.getBoundingClientRect()
  const card = element.getBoundingClientRect()
  const panel = pane.closest('.tt-body')?.querySelector('.tt-detail')?.getBoundingClientRect()
  const right = Math.min(bounds.right, panel?.left ?? bounds.right)
  const margin = 24
  if (right - bounds.left < card.width + margin * 2 || bounds.height < card.height + margin * 2) return
  const dx = Math.max(bounds.left + margin - card.left, 0) - Math.max(card.right - right + margin, 0)
  const dy = Math.max(bounds.top + margin - card.top, 0) - Math.max(card.bottom - bounds.bottom + margin, 0)
  if (!dx && !dy) return

  const { x, y, zoom } = flow.getViewport()
  void flow.setViewport({ x: x + dx, y: y + dy, zoom })
}

function selectFromClick({ node, event }: NodeMouseEvent) {
  if (event.target instanceof Element) {
    event.target.closest<HTMLElement>('.vue-flow__node')?.focus({ preventScroll: true })
  }
  emit('select', node.id)
}

function selectFromKeyboard(event: KeyboardEvent) {
  if (!(event.target instanceof HTMLElement) || !event.target.matches('.vue-flow__node')) return
  const id = event.target.dataset.id
  if (id) {
    event.preventDefault()
    emit('select', id)
  }
}

function stopDrag({ node }: NodeDragEvent) {
  const old = projection.value.boxes.get(node.id)
  if (!old) { dragging.value = false; return }
  const parentId = projection.value.parent.get(node.id)
  const parent = parentId ? projection.value.boxes.get(parentId) : undefined
  const dx = node.position.x + (parent?.x ?? 0) - old.x
  const dy = node.position.y + (parent?.y ?? 0) - old.y
  const ids = [node.id]
  for (let i = 0; i < ids.length; i++) ids.push(...(projection.value.children.get(ids[i]) ?? []))
  const positions: Record<string, Point> = {}
  for (const id of ids) {
    const point = projection.value.positions.get(id)!
    positions[id] = { x: point.x + dx, y: point.y + dy }
  }
  emit('moveMany', positions, () => { dragging.value = false })
}
async function fit(padding = 0.14) {
  if (flow && await flow.fitView({ padding, maxZoom: 1.15, duration: 180 })) {
    emit('viewport', flow.getViewport())
  }
}
async function zoom(direction: 'in' | 'out') {
  if (!flow) return
  const changed = await (direction === 'in' ? flow.zoomIn() : flow.zoomOut())
  if (changed) emit('viewport', flow.getViewport())
}
defineExpose({ fit })
</script>

<template>
  <VueFlow v-model:nodes="nodes" :edges="edges"
    :style="{ '--tt-node-width': taskNodeSize.width + 'px', '--tt-node-height': taskNodeSize.height + 'px' }"
    :default-viewport="mobile ? { x: 0, y: 0, zoom: 1 } : tree.viewport ?? { x: 72, y: 64, zoom: 1 }"
    :fit-view-on-init="true"
    :min-zoom="0.15" :max-zoom="2" :delete-key-code="null" :multi-selection-key-code="null"
    :zoom-on-double-click="false" :edges-updatable="false"
    @init="store => flow = store"
    @connect="connection => emit('connect', connection)"
    @connect-start="connecting = true"
    @connect-end="connecting = false"
    @node-click="selectFromClick"
    @keydown.enter="selectFromKeyboard"
    @node-double-click="({ node }) => { if (!documents[node.id]?.missing) emit('open', node.id) }"
    @edge-click="({ edge }) => { if (!edge.id.startsWith('proxy:')) emit('selectEdge', edge.id) }"
    @pane-click="emit('select', '')"
    @node-drag-start="dragging = true"
    @node-drag-stop="stopDrag"
    @move-end="({ flowTransform }) => emit('viewport', flowTransform)">
    <template #edge-task="edge"><TaskEdge v-bind="edge" /></template>
    <template #node-composite="{ id, data }">
      <article class="tt-composite" :class="{ 'is-collapsed': data.collapsed }" :data-focus="data.focus">
        <svg class="tt-composite-border" :viewBox="`0 0 ${data.width} ${data.height}`" aria-hidden="true">
          <path :d="borderPath(data.width, data.height)" class="tt-composite-track" />
          <path v-if="data.percent > 0" :d="borderPath(data.width, data.height)" class="tt-composite-progress"
            pathLength="100" :stroke-dasharray="`${Math.min(100, data.percent)} 100`" />
        </svg>
        <Handle type="target" :position="Position.Left" title="前置任务入口" />
        <header class="tt-composite-header">
          <button class="tt-composite-toggle nodrag" :aria-label="data.collapsed ? '展开任务' : '折叠任务'"
            :aria-expanded="!data.collapsed" :title="data.collapsed ? '展开任务' : '折叠任务'" @click.stop="emit('collapse', id, !data.collapsed)">{{ data.collapsed ? '▸' : '▾' }}</button>
          <div class="tt-composite-title" :class="{ popover__block: data.tone !== 'missing' && !dragging && !connecting }" :data-id="id">
            <strong>{{ data.title }}</strong>
            <small>{{ data.label }} · {{ Math.round(data.percent) }}% · {{ data.count }}</small>
          </div>
        </header>
        <Handle type="source" :position="Position.Right" title="拖动以建立依赖" />
      </article>
    </template>
    <template #node-task="{ id, data }">
      <article class="tt-node" :data-tone="data.tone" :data-focus="data.focus">
        <Handle type="target" :position="Position.Left" title="前置任务入口" />
        <div class="tt-node-content" :class="{ popover__block: data.tone !== 'missing' && !dragging && !connecting }"
          :data-id="data.tone !== 'missing' ? id : undefined">
          <span class="tt-node-symbol" aria-hidden="true">{{ data.symbol }}</span>
          <div class="tt-node-text">
            <strong :title="data.tone === 'missing' ? data.title : undefined">{{ data.title }}</strong>
            <small>{{ data.label }}</small>
          </div>
        </div>
        <Handle type="source" :position="Position.Right" title="拖动以建立依赖" />
      </article>
    </template>
  </VueFlow>
  <div class="tt-zoom" v-if="tree.nodes.length">
    <button class="tt-btn" title="缩小" aria-label="缩小" @click="zoom('out')">−</button>
    <button class="tt-btn" title="放大" aria-label="放大" @click="zoom('in')">+</button>
    <button class="tt-btn" @click="fit()">适合画布</button>
  </div>
</template>
