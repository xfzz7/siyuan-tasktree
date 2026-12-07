<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Handle, MarkerType, Position, VueFlow } from '@vue-flow/core'
import type { Connection, Edge, Node, NodeDragEvent, NodeMouseEvent, VueFlowStore } from '@vue-flow/core'
import { childProgress, dependenciesFor, edgeId } from './graph'
import type { Point, TaskDocument, TaskTree, Viewport } from './graph'
import TaskEdge from './TaskEdge.vue'
import { compositionEdgeId, taskNodeSize } from './layout'

const props = defineProps<{
  tree: TaskTree
  documents: Record<string, TaskDocument>
  selected: string
  selectedEdge: string
  mobile?: boolean
}>()
const emit = defineEmits<{
  select: [id: string]
  selectEdge: [id: string]
  open: [id: string]
  connect: [connection: Connection]
  move: [id: string, position: Point, settled: () => void]
  viewport: [position: Viewport]
}>()

interface NodeAppearance {
  title: string
  label: string
  tone: string
  symbol: string
  focus: 'active' | 'related' | 'quiet' | undefined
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

const incomingNodes = computed<GraphNode[]>(() => props.tree.nodes.map(node => {
  const doc = props.documents[node.docId]
  const pending = dependenciesFor(props.tree, node.docId, props.documents)
  let state = { label: '可开始', tone: 'available', symbol: '◇' }
  if (!doc) state = { label: '文档不可用', tone: 'missing', symbol: '×' }
  else if (doc.status === 'done') state = { label: '已完成', tone: 'done', symbol: '✓' }
  else if (pending.hard.length) state = { label: '硬依赖待完成', tone: 'locked', symbol: '▣' }
  else if (doc.status === 'doing') state = { label: '进行中', tone: 'doing', symbol: '◐' }
  else if (pending.soft.length) state = { label: '有未完成的软依赖', tone: 'warn', symbol: '!' }
  let focus: NodeAppearance['focus']
  if (props.selected) {
    focus = props.selected === node.docId ? 'active' : focusNeighbors.value.has(node.docId) ? 'related' : 'quiet'
  }
  return {
    id: node.docId, type: 'task', position: { x: node.x, y: node.y },
    sourcePosition: Position.Right, targetPosition: Position.Left,
    selected: props.selected === node.docId,
    zIndex: focus === 'active' ? 3 : focus === 'related' ? 1 : 0,
    data: { title: doc?.title ?? node.title, ...state, label: childProgress(props.tree, node.docId, props.documents).total ? `${state.label} · 子任务 ${childProgress(props.tree, node.docId, props.documents).done}/${childProgress(props.tree, node.docId, props.documents).total}` : state.label, focus },
  }
}))

watch([incomingNodes, dragging], ([next, active]) => {
  if (!active) nodes.value = next
}, { immediate: true })

const edges = computed<Edge[]>(() => [...(props.tree.composition ?? []).map(edge => ({
  id: compositionEdgeId(edge), source: edge.source, target: edge.target, type: 'task',
  data: { bends: dragging.value ? undefined : props.tree.layout?.routes[compositionEdgeId(edge)],
    offset: props.tree.edges.some(dependency => edgeId(dependency) === edgeId(edge)) ? 8 : 0 },
  selectable: false, style: { stroke: 'var(--tt-muted)', strokeWidth: 1.5, strokeDasharray: '2 5', opacity: 0.65 },
})), ...props.tree.edges.map(edge => {
  const id = edgeId(edge)
  const satisfied = props.documents[edge.source]?.status === 'done'
  const stroke = satisfied ? 'var(--tt-edge-done)' : edge.kind === 'soft' ? 'var(--tt-edge-soft)' : 'var(--tt-edge-hard)'
  const direct = !!props.selected && (edge.source === props.selected || edge.target === props.selected)
  const quiet = !!props.selected && !direct
  return {
    id, source: edge.source, target: edge.target, type: 'task',
    data: { bends: dragging.value ? undefined : props.tree.layout?.routes[id] },
    class: quiet ? 'tt-edge-quiet' : direct ? 'tt-edge-direct' : undefined,
    zIndex: direct ? 1 : 0,
    markerEnd: { type: MarkerType.ArrowClosed, color: stroke, width: 16, height: 16 },
    style: { stroke, strokeWidth: id === props.selectedEdge ? 3.5 : direct ? 2.75 : 2,
      strokeDasharray: satisfied ? undefined : '6 6' },
  }
})])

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
  emit('move', node.id, { ...node.position }, () => { dragging.value = false })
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
    :fit-view-on-init="mobile || (!tree.viewport && tree.nodes.some(node => node.automatic))"
    :min-zoom="0.15" :max-zoom="2" :delete-key-code="null" :multi-selection-key-code="null"
    :zoom-on-double-click="false" :edges-updatable="false"
    @init="store => flow = store"
    @connect="connection => emit('connect', connection)"
    @connect-start="connecting = true"
    @connect-end="connecting = false"
    @node-click="selectFromClick"
    @keydown.enter="selectFromKeyboard"
    @node-double-click="({ node }) => emit('open', node.id)"
    @edge-click="({ edge }) => emit('selectEdge', edge.id)"
    @pane-click="emit('select', '')"
    @node-drag-start="dragging = true"
    @node-drag-stop="stopDrag"
    @move-end="({ flowTransform }) => emit('viewport', flowTransform)">
    <template #edge-task="edge"><TaskEdge v-bind="edge" /></template>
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
