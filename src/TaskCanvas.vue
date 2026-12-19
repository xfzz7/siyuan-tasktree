<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { Handle, MarkerType, Position, VueFlow } from '@vue-flow/core'
import type { Connection, Edge, Node, NodeDragEvent, NodeMouseEvent, VueFlowStore } from '@vue-flow/core'
import { dependencyLookup, edgeId, isComplete, layoutKey as treeLayoutKey } from './graph'
import { visibleRegion, revealPan } from './initial-placement'
import type { Box } from './canvas-projection'
import { projectCanvas } from './canvas-projection'
import { compoundRoutes, cooperativeRoutes, dependencyCrossingGaps, dependencyPorts, immediateRouting } from './compound-routing'
import type { Point, TaskAggregate, TaskDocument, TaskTree, Viewport } from './graph'
import TaskEdge from './TaskEdge.vue'
import { taskNodeSize } from './layout'
import { urgency } from './execution'
import { withoutArchived } from './archive'
import DecisionAxes from './DecisionAxes.vue'
import { matrixFrame, matrixViewport } from './matrix-frame'
import type { DecisionView } from './decision-view'

const props = defineProps<{
  tree: TaskTree
  documents: Record<string, TaskDocument>
  aggregates: Record<string, TaskAggregate>
  selected: string
  selectedEdge: string
  archived: ReadonlySet<string>
  showArchived: boolean
  mobile?: boolean
  matrix?: DecisionView
  matrixKey: string
}>()
const emit = defineEmits<{
  select: [id: string]
  cluster: [ids: string[]]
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
  groupIds?: string[]
  labelVisible?: boolean
  lifted?: boolean
  overdue?: boolean
}
type GraphNode = Node<NodeAppearance>
const nodes = ref<GraphNode[]>([])
const dragging = ref(false)
const connecting = ref(false)
let flow: VueFlowStore | undefined
const zoomLevel = ref(1)
const viewports = new Map<string, Viewport>()
const layoutKey = computed(() => props.matrix ? `matrix:${props.matrixKey}` : `tree:${props.tree.id}`)
let changingLayout = false
onBeforeUnmount(() => { flow = undefined })
watch(layoutKey, async (key, previous, onCleanup) => {
  if (!flow) return
  if (!changingLayout) viewports.set(previous, flow.getViewport())
  changingLayout = true
  let cancelled = false
  onCleanup(() => { cancelled = true })
  await nextTick()
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  if (cancelled) return
  const viewport = viewports.get(key) ?? (!props.matrix ? props.tree.viewport : undefined)
  if (viewport) await flow.setViewport(viewport)
  else if (props.matrix) await fitMatrix()
  else await flow.fitView({ padding: .12, maxZoom: 1.1 })
  if (!cancelled) changingLayout = false
})
function saveViewport(position: Viewport) {
  zoomLevel.value = position.zoom
  if (!changingLayout && !props.matrix) emit('viewport', position)
}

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

const treeDependencies = computed(() => dependencyLookup(props.tree, props.aggregates))
const treeNodes = computed<GraphNode[]>(() => projection.value.visible.map(node => {
  const doc = props.documents[node.docId]
  const pending = treeDependencies.value(node.docId)
  const aggregate = props.aggregates[node.docId]
  const box = projection.value.boxes.get(node.docId)!
  const parentId = projection.value.parent.get(node.docId)
  const parentBox = parentId ? projection.value.boxes.get(parentId) : undefined
  const composite = !!aggregate?.composite || projection.value.children.has(node.docId)
  let state = { label: '待办', tone: 'available', symbol: '◇' }
  if (!doc || doc.missing) state = { label: '文档不可用', tone: 'missing', symbol: '×' }
  else if (isComplete(aggregate?.status ?? doc.status)) state = { label: pending.hard.length ? '已完成 · 存在依赖冲突' : '已完成', tone: 'done', symbol: '✓' }
  else if (pending.hard.length) state = { label: (aggregate?.status ?? doc.status) === 'doing' ? '进行中 · 硬依赖冲突' : '待前置', tone: 'locked', symbol: '▣' }
  else if ((aggregate?.status ?? doc.status) === 'doing') state = { label: '进行中', tone: 'doing', symbol: '◐' }
  else if (pending.soft.length) state = { label: '有未完成的软依赖', tone: 'warn', symbol: '!' }
  if (doc && !doc.missing && !isComplete(aggregate?.status ?? doc.status)) {
    const due = doc.attributes?.due
    const level = urgency(due && { timestamp: due.end ?? due.timestamp, hasTime: due.hasTime })
    const hints = level === 'overdue' ? ['逾期'] : level === 'urgent' ? ['临近截止'] : []
    if (hints.length) state.label += ` · ${hints.join(' · ')}`
  }
  if (props.archived.has(node.docId)) state.label = '已归档'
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

const incomingNodes = computed<GraphNode[]>(() => {
  if (!props.matrix) return treeNodes.value
  const m = props.matrix
  const blank: NodeAppearance = { title: '', label: '', tone: '', symbol: '', focus: undefined,
    composite: false, collapsed: false, percent: 0, count: '', width: matrixFrame.width, height: matrixFrame.height }
  return [
    { id: '__matrix_axes', type: 'matrix-axes', position: { x: 0, y: 0 }, draggable: false, selectable: false, focusable: false, zIndex: -1,
      style: { width: `${matrixFrame.width}px`, height: `${matrixFrame.height}px`, pointerEvents: 'none' }, data: blank },
    ...m.groups.map(group => {
      const picked = group.ids.includes(props.selected)
      const id = picked ? props.selected : group.ids[0]
      const tone = picked || group.ids.every(key => m.tones[key] === m.tones[id]) ? m.tones[id] : 'mixed'
      const overdue = picked ? m.overdue.has(id) : group.ids.some(key => m.overdue.has(key))
      const title = !picked && group.ids.length > 1 ? `${group.ids.length} 个任务` : props.documents[id]?.title ?? id
      return { id: group.id, type: 'matrix-point', position: { x: group.x - 14, y: group.y - 14 },
        draggable: false, connectable: false, selectable: false, zIndex: picked ? 5 : 2,
        data: { ...blank, overdue, groupIds: group.ids, labelVisible: group.labelVisible, title, tone,
          symbol: group.ids.length > 1 ? String(group.ids.length) : tone === 'done' ? '✓' : tone === 'locked' ? '▣' : tone === 'doing' ? '◐' : m.lifted.has(id) ? '↑' : '·',
          focus: picked ? 'active' as const : undefined, width: 28, height: 28, lifted: m.lifted.has(id) } }
    }),
  ]
})
watch([incomingNodes, dragging], ([next, active]) => {
  if (!active) nodes.value = next
}, { immediate: true })

// Derive from the rendered boxes, including archive filtering and collapsed proxy endpoints.
const routedPorts = computed(() => visualTree.value.composition?.length ? dependencyPorts(projection.value) : undefined)
const storedRoutes = computed(() => {
  const tree=visualTree.value
  return tree.layout && tree.layout.key===treeLayoutKey(tree) ? tree.layout.routes : undefined
})
const pendingView = computed(() => !props.matrix && !dragging.value && !storedRoutes.value && routedPorts.value &&
  !immediateRouting(projection.value) ? projection.value : undefined)
const settled = shallowRef<{view: typeof projection.value; paths: Record<string,Point[]>}>()
watch(pendingView, async (view,_,onCleanup) => {
  settled.value=undefined
  if (!view) return
  let current=true
  onCleanup(()=>{current=false})
  try {
    const paths=await cooperativeRoutes(view,routedPorts.value!,()=>current)
    if (paths && current) settled.value={view,paths}
  } catch (error) {
    // The live preview still has real endpoints and inspectable bundles.
    if (current) console.warn('TaskTree: using live dependency paths',error)
  }
},{immediate:true})
const routes = computed(() => {
  if (dragging.value || props.matrix) return
  if (storedRoutes.value) return storedRoutes.value
  const ports=routedPorts.value
  if (!ports) return
  const view=projection.value
  return immediateRouting(view) ? compoundRoutes(view,ports) : settled.value?.view===view ? settled.value.paths : undefined
})

const crossingGaps = computed(() => {
  const ports = routedPorts.value, paths = routes.value
  return ports && paths ? dependencyCrossingGaps(ports, paths) : undefined
})

const dependenciesById = computed(() => new Map(props.tree.edges.map(edge => [edgeId(edge),edge])))
const projectedByKey = computed(() => new Map(projection.value.edgeGroups.map(edge => [edge.source+':'+edge.target,edge])))
function relationLabel(id: string) {
  const edge = dependenciesById.value.get(id)!
  const title = (doc: string) => props.documents[doc]?.title ?? doc
  return `${title(edge.source)} → ${title(edge.target)}（${edge.kind === 'hard' ? '硬' : '软'}依赖）`
}
const treeEdges = computed<Edge[]>(() => projection.value.edgeGroups.map(group => {
  const key = group.source + ':' + group.target
  const path = routes.value?.[key]
  const kinds = new Set(group.ids.map(id => dependenciesById.value.get(id)!.kind))
  const proxy = group.ids.length > 1 || group.ids[0] !== `${group.source}:${group.target}`
  const satisfied = group.ids.every(id => {
    const edge = dependenciesById.value.get(id)!
    return isComplete(props.aggregates[edge.source]?.status ?? props.documents[edge.source]?.status)
  })
  const stroke = satisfied ? 'var(--tt-edge-done)' : kinds.size > 1 ? 'var(--tt-muted)' : kinds.has('soft') ? 'var(--tt-edge-soft)' : 'var(--tt-edge-hard)'
  const direct = !!props.selected && (group.source === props.selected || group.target === props.selected)
  const ports = dragging.value ? undefined : routedPorts.value?.get(key)
  const shared = ports?.sharedSource
  const bundle = ports?.bundledTarget
  // Render each common segment only once. Branch routes still carry the
  // original style and remain individually selectable.
  const sharedSource = shared && shared.edgeKeys[0] === key ? shared : undefined
  const bundleIds = bundle && bundle.edgeKeys[0] === key
    ? bundle.edgeKeys.flatMap(id => projectedByKey.value.get(id)!.ids) : undefined
  const targetBundle = bundleIds && bundle ? { ...bundle, items: bundleIds.map(id => ({ id, label: relationLabel(id) })) } : undefined
  return {
    id: proxy ? `proxy:${group.source}:${group.target}` : group.ids[0], source: group.source, target: group.target, type: 'task',
    data: { bends: path, targetOffset: ports?.targetOffset, targetAnchor: ports?.target, gaps: crossingGaps.value?.get(key),
      sourceLead: shared?.outer, targetLead: bundle?.outer, sharedSource, targetBundle,
      title: proxy && !bundle ? `折叠容器内的 ${group.ids.length} 条真实依赖：${group.ids.map(relationLabel).join('；')}` : undefined,
      proxyItems: proxy && !bundle ? group.ids.map(id=>({id,label:relationLabel(id)})) : undefined,
      count: proxy ? group.ids.length : undefined },
    selectable: !proxy,
    class: props.selected && !direct ? 'tt-edge-quiet' : direct ? 'tt-edge-direct' : undefined,
    zIndex: direct ? 2 : 1,
    markerEnd: bundle && !targetBundle ? undefined : { type: MarkerType.ArrowClosed, color: targetBundle ? 'var(--tt-muted)' : stroke, width: 16, height: 16 },
    style: { stroke, strokeWidth: group.ids[0] === props.selectedEdge && !proxy ? 3.5 : direct ? 2.75 : 2,
      strokeDasharray: satisfied ? undefined : '6 6' },
  }
}))

const edges = computed<Edge[]>(() => props.matrix ? props.matrix.lines.map(e => {
  const stroke = e.satisfied ? 'var(--tt-edge-done)' : e.kind === 'soft' ? 'var(--tt-edge-soft)' : 'var(--tt-edge-hard)'
  return { id: `matrix:${e.source}:${e.target}:${e.kind}`, source: e.source, target: e.target,
    selectable: false, markerEnd: { type: MarkerType.ArrowClosed, color: stroke, width: 15, height: 15 },
    style: { stroke, strokeWidth: 1.5, opacity: .72, strokeDasharray: e.kind === 'soft' ? '4 4' : undefined } }
}) : treeEdges.value)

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
  const group = props.matrix?.groups.find(entry => entry.ids.includes(id))
  const element = pane?.querySelector(`.vue-flow__node[data-id="${CSS.escape(group?.id ?? id)}"]`)
  if (!flow || !pane || !element) return

  const bounds = pane.getBoundingClientRect()
  const card = element.getBoundingClientRect()
  const panel = pane.closest('.tt-body')?.querySelector('.tt-detail')?.getBoundingClientRect()
  const right = Math.min(bounds.right, panel?.left ?? bounds.right)
  const margin = props.matrix ? 42 : 24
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
  chooseNode(node.id)
}

function selectFromKeyboard(event: KeyboardEvent) {
  if (!(event.target instanceof HTMLElement) || !event.target.matches('.vue-flow__node')) return
  const id = event.target.dataset.id
  if (id) {
    event.preventDefault()
    chooseNode(id)
  }
}

function chooseNode(id: string) {
  if (!props.matrix) return emit('select', id)
  const group = props.matrix.groups.find(point => point.id === id)
  if (!group) return
  if (group.ids.length > 1) emit('cluster', group.ids)
  else emit('select', group.ids[0])
}
function openNode(id: string) {
  const group = props.matrix?.groups.find(point => point.id === id)
  const task = props.matrix ? group?.ids.length === 1 ? group.ids[0] : undefined : id
  if (task && !props.documents[task]?.missing) emit('open', task)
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
async function fitMatrix(duration = 0) {
  const size = flow?.vueFlowRef.value?.getBoundingClientRect()
  const viewport = size && matrixViewport(size.width, size.height)
  if (!flow || !viewport) return false
  return flow.setViewport(viewport, { duration })
}
function initFlow(store: VueFlowStore) {
  flow = store
  if (props.matrix) requestAnimationFrame(() => { if (props.matrix) void fitMatrix() })
}
async function fit(padding = 0.14) {
  if (flow && await (props.matrix ? fitMatrix(160) : flow.fitView({ padding, maxZoom: 1.15, duration: 180 }))) {
    saveViewport(flow.getViewport())
  }
}
async function zoom(direction: 'in' | 'out') {
  if (!flow) return
  const changed = await (direction === 'in' ? flow.zoomIn() : flow.zoomOut())
  if (changed) saveViewport(flow.getViewport())
}
async function insertionArea(treeId: string, stored?: Viewport) {
  await nextTick()
  // A tree switch restores its own camera on the next animation frame.
  while (flow && changingLayout && props.tree.id === treeId && !props.matrix) {
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  }
  const size = flow?.vueFlowRef.value?.getBoundingClientRect()
  if (!size?.width || !size.height) return
  const view = !props.matrix && props.tree.id === treeId ? flow!.getViewport() : stored
  return visibleRegion(size, view ?? { x: 0, y: 0, zoom: 1 })
}
function revealAdded(treeId: string, box: Box) {
  if (!flow || props.matrix || changingLayout || props.tree.id !== treeId) return
  const size = flow.vueFlowRef.value?.getBoundingClientRect()
  if (!size?.width || !size.height) return
  const view = flow.getViewport()
  const delta = revealPan(visibleRegion(size, view), box, view.zoom)
  if (delta.x || delta.y) return flow.setViewport({ ...view, x: view.x + delta.x, y: view.y + delta.y })
}
defineExpose({ fit, insertionArea, revealAdded })
</script>

<template>
  <VueFlow v-model:nodes="nodes" :edges="edges"
    :style="{ '--tt-node-width': taskNodeSize.width + 'px', '--tt-node-height': taskNodeSize.height + 'px' }"
    :default-viewport="mobile ? { x: 0, y: 0, zoom: 1 } : tree.viewport ?? { x: 72, y: 64, zoom: 1 }"
    :fit-view-on-init="!matrix"
    :min-zoom="0.15" :max-zoom="2" :delete-key-code="null" :multi-selection-key-code="null"
    :nodes-draggable="!matrix" :nodes-connectable="!matrix" :zoom-on-double-click="false" :edges-updatable="false"
    @init="initFlow"
    @connect="connection => emit('connect', connection)"
    @connect-start="connecting = true"
    @connect-end="connecting = false"
    @node-click="selectFromClick"
    @keydown.enter="selectFromKeyboard"
    @node-double-click="({ node }) => openNode(node.id)"
    @edge-click="({ edge }) => { if (!matrix && !edge.id.startsWith('proxy:')) emit('selectEdge', edge.id) }"
    @pane-click="emit('select', '')"
    @node-drag-start="dragging = true"
    @node-drag-stop="stopDrag"
    @move="({ flowTransform }) => zoomLevel = flowTransform.zoom"
    @move-end="({ flowTransform }) => saveViewport(flowTransform)">
    <template #node-matrix-axes><DecisionAxes /></template>
    <template #node-matrix-point="{ id, data }">
      <div class="tt-matrix-card" :data-tone="data.tone" :data-focus="data.focus"
        :data-task-id="data.groupIds?.length === 1 ? data.groupIds[0] : undefined"
        :title="data.title" :aria-label="data.title + (data.overdue ? '，已逾期' : '')" role="button" tabindex="0"
        @click.stop="chooseNode(id)" @keydown.enter.stop.prevent="chooseNode(id)" @keydown.space.stop.prevent="chooseNode(id)">
        <Handle type="target" :position="Position.Left" /><span class="tt-matrix-dot">{{ data.symbol }}</span><Handle type="source" :position="Position.Right" />
        <span class="tt-matrix-label"
          :class="{ 'is-quiet': zoomLevel < .54 || !data.labelVisible }"><b v-if="data.overdue" class="tt-danger">逾期 · </b>{{ data.title }}</span>
      </div>
    </template>
    <template #edge-task="edge"><TaskEdge v-bind="edge" @inspect-relation="id => emit('selectEdge', id)" /></template>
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
            <small>{{ data.label }} · {{ data.count }}</small>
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
  <div class="tt-zoom" v-if="tree.nodes.length || matrix">
    <button class="tt-btn" title="缩小" aria-label="缩小" @click="zoom('out')">−</button>
    <button class="tt-btn" title="放大" aria-label="放大" @click="zoom('in')">+</button>
    <button class="tt-btn" @click="fit()">适合画布</button>
  </div>
</template>
