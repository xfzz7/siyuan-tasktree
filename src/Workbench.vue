<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Connection } from '@vue-flow/core'
import TaskCanvas from './TaskCanvas.vue'
import DecisionCanvas from './DecisionCanvas.vue'
import { completedArchiveIds } from './archive'
import { aggregateTasks, dependenciesFor, edgeId, hasExecutionDeadlock } from './graph'
import type { DependencyKind, Point, TaskDocument, TaskStatus, TaskTree, Viewport } from './graph'
import { createDocument, listNotebooks, readDocuments, searchDocuments } from './siyuan'
import { nodeID } from './av'
import type { TaskWorkspace } from './workspace'
import { executionByTree } from './execution'

const props = defineProps<{
  model: TaskWorkspace
  selection: { treeId: string; docId: string; revision: number }
  openDocument: (id: string) => void
  mobile?: boolean
}>()
const state = props.model.state
const treeId = ref('')
const decisionView = ref(false)
const showArchived = ref(false)
const decisionGlobal = ref(false)
const decisionSession = ref(0)
function showDecision(global: boolean) { decisionGlobal.value = global; decisionView.value = true; decisionSession.value++ }
const selected = ref('')
const selectedEdge = ref('')
const treeMenu = ref<HTMLDetailsElement>()
const editingTree = ref('')
const editingName = ref('')
const deletingTree = ref<{ id: string; name: string }>()
const dependencyTarget = ref('')
const dependencyKind = ref<DependencyKind>('soft')
const notice = ref('')
const dismissedError = ref(false)
watch(() => state.error, () => { dismissedError.value = false })
const visibleError = computed(() => dismissedError.value ? '' : state.error)
const busy = ref(false)
const canvas = ref<InstanceType<typeof TaskCanvas>>()
const dialog = ref<HTMLDialogElement>()
const mode = ref<'tree' | 'rename' | 'pick' | 'add-request' | 'remove-node' | 'delete-tree' | ''>('')
const name = ref('')
const search = ref('')
const results = ref<TaskDocument[]>([])
const replacement = ref('')
const requested = ref('')
const searching = ref(false)
const dialogError = ref('')
const notebookId = ref('')
const notebooks = ref<Awaited<ReturnType<typeof listNotebooks>>>([])
const creating = ref(false)
const createdDoc = ref('')
const tree = computed(() => state.workspace.trees.find(item => item.id === treeId.value))
const member = computed(() => tree.value?.nodes.find(node => node.docId === selected.value))
const doc = computed(() => {
  const value = member.value && state.documents[member.value.docId]
  return value && !value.missing ? value : undefined
})
const edge = computed(() => tree.value?.edges.find(item => edgeId(item) === selectedEdge.value))
const pending = computed(() => tree.value && member.value
  ? dependenciesFor(tree.value, member.value.docId, state.documents)
  : { hard: [], soft: [] })
const aggregates = computed(() => aggregateTasks(state.documents))
const progress = computed(() => aggregates.value[selected.value])
const archived = computed(() => tree.value ? completedArchiveIds(tree.value, id =>
  state.documents[id]?.missing ? undefined : aggregates.value[id]?.status) : new Set<string>())
const selectedArchived = computed(() => archived.value.has(selected.value))
watch([showArchived, archived], ([visible, hidden]) => {
  if (!visible && hidden.has(selected.value)) selectNode('')
  if (!visible && edge.value && (hidden.has(edge.value.source) || hidden.has(edge.value.target))) selectEdge('')
})
const deadlocked = computed(() => !!tree.value && hasExecutionDeadlock(tree.value))
const incoming = computed(() => tree.value?.edges.filter(item => item.target === selected.value) ?? [])
const outgoing = computed(() => tree.value?.edges.filter(item => item.source === selected.value) ?? [])
const memberships = computed(() => state.workspace.trees.filter(t => t.nodes.some(n => n.docId === selected.value)))
const execution = computed(() => executionByTree(state.workspace.trees, state.documents)[selected.value])
const completed = computed(() => tree.value?.nodes.filter(node => state.documents[node.docId]?.status === 'done').length ?? 0)
const statusLabels: Record<TaskStatus, string> = { todo: '未开始', doing: '进行中', done: '已完成' }
const statuses: TaskStatus[] = ['todo', 'doing', 'done']
const kindLabel = (kind: DependencyKind) => kind === 'hard' ? '硬依赖' : '软依赖'
const titleOf = (id: string) => state.documents[id]?.title ?? tree.value?.nodes.find(node => node.docId === id)?.title ?? id
let searchTimer: ReturnType<typeof setTimeout> | undefined
let searchEpoch = 0
let lastSelection = 0

function selectTree(id: string) {
  if (treeMenu.value) treeMenu.value.open = false
  if (treeId.value === id) return
  treeId.value = id
  showArchived.value = false
  selectNode('')
  notice.value = ''
}
async function startRename(item: TaskTree) {
  editingTree.value = item.id
  editingName.value = item.name
  await nextTick()
  treeMenu.value?.querySelector<HTMLInputElement>('.tt-tree-edit input')?.focus()
  treeMenu.value?.querySelector<HTMLInputElement>('.tt-tree-edit input')?.select()
}
function finishRename() {
  const id = editingTree.value
  const title = editingName.value.trim()
  editingTree.value = ''
  if (!id || !title) return
  void run(() => props.model.editTree(id, item => { item.name = title }))
}

function selectNode(id: string) {
  selected.value = id
  selectedEdge.value = ''
}
function clearFocusOnEscape(event: KeyboardEvent) {
  if (mode.value || editingTree.value) return
  if (treeMenu.value?.open) {
    event.preventDefault()
    event.stopPropagation()
    treeMenu.value.open = false
    return
  }
  if (!selected.value && !selectedEdge.value) return
  event.preventDefault()
  event.stopPropagation()
  selectNode('')
}

function selectMembership(id: string) {
  const docId = selected.value
  selectTree(id)
  selectNode(docId)
}

function selectEdge(id: string) {
  selectedEdge.value = id
  selected.value = ''
}

watch(() => state.workspace.trees, trees => {
  if (!trees.some(t => t.id === treeId.value)) selectTree(trees[0]?.id ?? '')
  if (selected.value && !member.value) selectNode('')
  if (selectedEdge.value && !edge.value) selectEdge('')
}, { immediate: true })

watch(() => [treeId.value, tree.value?.nodes.length ?? 0] as const, async ([id, count]) => {
  if (!id || !count) return
  try {
    if (await props.model.initializeView(id)) {
      await nextTick()
      if (treeId.value === id) await canvas.value?.fit()
    }
  } catch (error) { notice.value = message(error) }
}, { flush: 'post', immediate: true })

watch(() => props.selection.revision, async revision => {
  if (revision <= lastSelection) return
  lastSelection = revision
  if (props.selection.treeId) selectTree(props.selection.treeId)
  if (props.selection.docId) {
    requested.value = props.selection.docId
    props.selection.docId = ''
    await openDialog('add-request')
  }
}, { immediate: true, flush: 'post' })

watch([search, mode, creating], ([term, active, create]) => {
  clearTimeout(searchTimer)
  const epoch = ++searchEpoch
  if (active !== 'pick' || create) return
  searching.value = true
  results.value = []
  searchTimer = setTimeout(async () => {
    try {
      const found = await searchDocuments(term)
      if (epoch === searchEpoch) results.value = found
    } catch (error) {
      if (epoch === searchEpoch) dialogError.value = message(error)
    } finally {
      if (epoch === searchEpoch) searching.value = false
    }
  }, 160)
}, { immediate: true })

function closeMenuOnOutsidePointer(event: PointerEvent) {
  if (treeMenu.value?.open && event.target instanceof Node && !treeMenu.value.contains(event.target)) {
    if (editingTree.value) finishRename()
    treeMenu.value.open = false
  }
}
onMounted(() => document.addEventListener('pointerdown', closeMenuOnOutsidePointer))
onBeforeUnmount(() => {
  props.model.clearViews()
  document.removeEventListener('pointerdown', closeMenuOnOutsidePointer)
  clearTimeout(searchTimer)
  searchEpoch++
})

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

async function run(action: () => Promise<unknown>, inDialog = false) {
  if (busy.value) return
  const feedback = inDialog ? dialogError : notice
  feedback.value = ''
  busy.value = true
  try {
    await action()
  } catch (error) {
    feedback.value = message(error)
  } finally {
    busy.value = false
  }
}

async function openDialog(kind: typeof mode.value) {
  if (treeMenu.value) treeMenu.value.open = false
  mode.value = kind
  dialogError.value = ''
  if (kind !== 'pick') replacement.value = ''
  search.value = ''
  name.value = kind === 'rename' ? tree.value?.name ?? '' : ''
  creating.value = false
  createdDoc.value = ''
  await nextTick()
  const element = dialog.value
  if (element && !element.open) element.showModal()
  element?.querySelector<HTMLElement>('[data-focus]')?.focus()
}

function closeDialog() {
  requested.value = ''
  dialog.value?.close()
  mode.value = ''
  replacement.value = ''
}

function editTree(action: (item: TaskTree) => void) {
  return props.model.editTree(treeId.value, action)
}

function saveTree() {
  void run(async () => {
    const title = name.value.trim()
    if (!title) throw new Error('请输入任务树名称。')
    if (mode.value === 'rename') {
      await editTree(item => { item.name = title })
      closeDialog()
      return
    }
    const id = nodeID()
    await props.model.edit(workspace => { workspace.trees.push({ id, name: title, nodes: [], edges: [] }) })
    selectTree(id)
    if (requested.value) await openDialog('add-request')
    else closeDialog()
  }, true)
}

async function addFromPicker(id: string, targetId = treeId.value) {
  const countBefore = state.workspace.trees.find(item => item.id === targetId)?.nodes.length ?? 0
  await props.model.addDocument(targetId, id, undefined, replacement.value || undefined)
  selectTree(targetId)
  selectNode(id)
  requested.value = ''
  closeDialog()
  if ((tree.value?.nodes.length ?? 0) > countBefore + 1) {
    await nextTick()
    void canvas.value?.fit()
  }
}
function pickDocument(id: string, targetId = treeId.value) {
  void run(() => addFromPicker(id, targetId), true)
}

function openPicker(replace = '') {
  replacement.value = replace
  void openDialog('pick')
}

function startCreate() {
  creating.value = true
  dialogError.value = ''
  void run(async () => {
    notebooks.value = await listNotebooks()
    notebookId.value = notebooks.value[0]?.id ?? ''
  }, true)
}

function createAndAdd() {
  void run(async () => {
    if (!createdDoc.value) createdDoc.value = await createDocument(notebookId.value, name.value.trim())
    for (let attempt = 0; attempt < 14; attempt++) {
      if ((await readDocuments([createdDoc.value])).length) {
        await addFromPicker(createdDoc.value)
        return
      }
      await new Promise(resolve => setTimeout(resolve, 400))
    }
    throw new Error('文档已创建，正在等待思源索引。请稍后重试添加。')
  }, true)
}

function connect({ source, target }: Connection, kind: DependencyKind = 'soft') {
  if (!source || !target) return
  void run(async () => {
    const dependency = { source, target, kind }
    await props.model.connect(treeId.value, dependency)
    selectEdge(edgeId(dependency))
  })
}

function move(id: string, point: Point, settled: () => void) {
  void props.model.moveNode(treeId.value, id, point).catch(error => { notice.value = message(error) }).finally(settled)
}
function moveMany(positions: Record<string, Point>, settled: () => void) {
  void props.model.moveNodes(treeId.value, positions).catch(error => { notice.value = message(error) }).finally(settled)
}
function collapse(id: string, collapsed: boolean) {
  void props.model.setCollapsed(treeId.value, id, collapsed).catch(error => { notice.value = message(error) })
}
function saveViewport(position: Viewport) {
  if (props.mobile || !tree.value?.nodes.length) return
  const old = tree.value.viewport
  if (old && old.x === position.x && old.y === position.y && old.zoom === position.zoom) return
  props.model.setViewport(treeId.value, position)
}
function layout() {
  const requestedTree = treeId.value
  void run(async () => {
    await props.model.arrange(requestedTree)
    await nextTick()
    if (treeId.value === requestedTree) await canvas.value?.fit(0.1)
  })
}

function openTaskList() {
  const id = props.model.dashboardID()
  if (id) props.openDocument(id)
}

function open(id: string) {
  if (state.documents[id] && !state.documents[id].missing) props.openDocument(id)
}

function dateText(timestamp: number | undefined, hasTime = false) {
  if (timestamp === undefined) return ''
  const date = new Date(timestamp)
  const pad = (n: number) => String(n).padStart(2, '0')
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  return hasTime ? `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}` : day
}

function updateStatus(status: TaskStatus) {
  void run(() => props.model.changeStatus(treeId.value, selected.value, status))
}

function toggleArchive() {
  const requestedTree = treeId.value
  const id = selected.value
  const hide = !selectedArchived.value
  void run(async () => {
    await props.model.changeArchived(requestedTree, id, hide)
    if (hide && !showArchived.value && requestedTree === treeId.value && id === selected.value) selectNode('')
    notice.value = hide ? '已在当前任务树归档。任务状态、进度与依赖不变。' : '已取消归档。'
  })
}

function setEdgeKind(kind: DependencyKind) {
  void run(() => props.model.setEdgeKind(treeId.value, selectedEdge.value, kind))
}
function deleteEdge() {
  void run(async () => {
    await props.model.deleteEdge(treeId.value, selectedEdge.value)
    selectEdge('')
  })
}

function confirmRemoval() {
  void run(async () => {
    if (mode.value === 'delete-tree') {
      const id = deletingTree.value?.id
      if (!id) throw new Error('请选择要删除的任务树。')
      await props.model.edit(workspace => { workspace.trees = workspace.trees.filter(item => item.id !== id) })
    } else {
      const id = selected.value
      await props.model.removeNode(treeId.value, id)
      selectNode('')
    }
    closeDialog()
  }, true)
}

</script>

<template>
  <section class="tt-workbench" @keydown.esc="clearFocusOnEscape">
    <main class="tt-main">
      <details ref="treeMenu" class="tt-tree-menu">
        <summary class="tt-tree-trigger" aria-label="切换和管理任务树">
          <span class="tt-trigger-mark" aria-hidden="true">◇</span>
          <span class="tt-trigger-copy"><strong>{{ tree?.name || '任务树' }}</strong>
            <small v-if="tree">{{ completed }} / {{ tree.nodes.length }} 已完成</small>
            <small v-else>选择或创建任务树</small></span>
          <span class="tt-trigger-chevron" aria-hidden="true">⌄</span>
        </summary>
        <div class="tt-menu-panel">
          <div class="tt-menu-heading"><span>任务树</span>
            <button class="tt-btn tt-icon-btn" aria-label="新建任务树" title="新建任务树" :disabled="!state.ready" @click="openDialog('tree')">+</button>
          </div>
          <div class="tt-menu-trees">
            <template v-for="item in state.workspace.trees" :key="item.id">
              <form v-if="editingTree === item.id" class="tt-tree-edit" @submit.prevent="finishRename">
                <span aria-hidden="true">◇</span>
                <input v-model="editingName" aria-label="任务树名称" maxlength="100" @blur="finishRename" @keydown.esc.stop.prevent="editingTree = ''" />
              </form>
              <div v-else class="tt-tree-row">
              <button class="tt-tree-link" :title="treeId === item.id ? '点击修改名称' : '切换任务树'"
                :aria-current="treeId === item.id ? 'true' : undefined" @click="treeId === item.id ? startRename(item) : selectTree(item.id)">
                <span aria-hidden="true">◇</span><span class="tt-tree-name">{{ item.name }}</span><small>{{ item.nodes.length }}</small>
              </button>
              <button class="tt-tree-delete" :aria-label="`删除任务树 ${item.name}`" title="删除任务树"
                @click="deletingTree = { id: item.id, name: item.name }; openDialog('delete-tree')">×</button>
              </div>
            </template>
          </div>
          <div class="tt-menu-section">
            <button class="tt-menu-action" @click="model.refresh(); treeMenu && (treeMenu.open = false)">刷新文档</button>
            <button v-if="state.ready" class="tt-menu-action" @click="openTaskList(); treeMenu && (treeMenu.open = false)">打开原生数据库 ↗</button>
          </div>
        </div>
      </details>
      <div class="tt-view-switch"><button class="tt-btn" :aria-pressed="!decisionView" @click="decisionView = false">任务树画布</button><button class="tt-btn" :aria-pressed="decisionView && !decisionGlobal" @click="showDecision(false)">四象限决策</button><button class="tt-btn" :aria-pressed="decisionView && decisionGlobal" @click="showDecision(true)">全部任务四象限</button></div>
      <div v-if="visibleError || notice || tree?.hiddenEdgeCount || deadlocked || state.workspace.readOnlyReason" class="tt-notices">
        <p v-if="visibleError || notice" role="alert" class="tt-alert">{{ notice || visibleError }}
          <button class="tt-btn tt-icon-btn" aria-label="关闭提示" @click="notice ? notice = '' : dismissedError = true">×</button>
        </p>
        <p v-if="state.workspace.readOnlyReason" class="tt-alert" role="status">{{ state.workspace.readOnlyReason }}</p>
        <p v-if="tree?.hiddenEdgeCount" class="tt-alert" role="status">
          {{ tree.hiddenEdgeCount }} 条手动依赖形成循环，暂未显示。
        </p>
        <p v-if="deadlocked" class="tt-alert" role="status">
          现有硬依赖与任务组成关系形成执行死锁。依赖数据已保留，请检查并调整依赖或文档层级。
        </p>
      </div>
      <div v-if="!tree && !decisionView" class="tt-empty">
        <span aria-hidden="true" class="tt-empty-icon">◇</span>
        <h1>{{ state.ready ? '创建第一张任务树' : '任务树' }}</h1>
        <p v-if="state.ready">选择思源文档作为节点，在画布上连接前置任务。</p>
        <p v-else-if="!state.error">正在读取任务树…</p>
        <button v-if="state.ready" class="tt-btn tt-primary" @click="openDialog('tree')">新建任务树</button>
        <button v-else-if="state.error" class="tt-btn" @click="model.refresh()">重新加载</button>
        <button v-if="state.error.includes('未找到 TaskTree 工作空间')" class="tt-btn tt-primary" @click="model.initializeNewWorkspace()">确认已完成同步，初始化新工作空间</button>
      </div>
      <template v-else>
        <DecisionCanvas v-if="decisionView" :key="decisionSession" :start-all="decisionGlobal" :trees="state.workspace.trees" :current-tree="tree" :documents="state.documents" :model="model" :open-document="open" :open-task-list="openTaskList" :read-only="!!state.workspace.readOnlyReason" />
        <div v-if="tree" v-show="!decisionView" class="tt-body">
          <div class="tt-graph">
            <div class="tt-canvas-actions">
              <button class="tt-btn" :disabled="!tree.nodes.length || busy" @click="model.setAllCollapsed(tree.id, true)">全部折叠</button>
              <button class="tt-btn" :disabled="!tree.nodes.length || busy" @click="model.setAllCollapsed(tree.id, false)">全部展开</button>
              <button class="tt-btn" :disabled="!tree.nodes.length || busy" @click="layout">重新布局</button>
              <button v-if="archived.size" class="tt-btn" :aria-pressed="showArchived" @click="showArchived = !showArchived">{{ showArchived ? '隐藏已归档' : '显示已归档' }}（{{ archived.size }}）</button>
            </div>
            <div v-if="member" class="tt-focus-chip">
              <span>焦点</span>
              <strong :title="titleOf(member.docId)" aria-live="polite">{{ titleOf(member.docId) }}</strong>
              <button class="tt-btn tt-icon-btn" aria-label="退出焦点" title="退出焦点（Esc）" @click="selectNode('')">×</button>
            </div>
            <TaskCanvas :key="tree.id" ref="canvas" :tree="tree" :documents="state.documents"
              :selected="selected" :selected-edge="selectedEdge" :mobile="mobile" :archived="archived" :show-archived="showArchived"
              @select="selectNode" @select-edge="selectEdge" @open="open" @connect="connect"
              @move="move" @move-many="moveMany" @collapse="collapse" @viewport="saveViewport" />
            <div class="tt-empty tt-graph-empty" v-if="!tree.nodes.length">
              <span aria-hidden="true" class="tt-empty-icon">◇</span>
              <h2>添加第一个任务</h2>
              <p>在思源文档树中右键文档，选择「加入任务树」。</p>
            </div>
            <div v-else-if="!showArchived && archived.size === tree.nodes.length" class="tt-empty tt-graph-empty">
              <h2>这棵树的任务已全部归档</h2>
            </div>
            <span v-else class="tt-legend">容器表示组成 · 从节点右侧连接到后续节点左侧建立依赖 · 双击打开文档</span>
          </div>
          <aside class="tt-detail" v-if="member || edge" aria-label="任务与依赖详情">
            <button class="tt-btn tt-icon-btn tt-close" aria-label="关闭详情" @click="selectNode('')">×</button>
            <template v-if="member">
              <div class="tt-caption">{{ member.automatic ? '子任务详情' : '任务详情' }}</div>
              <h2>{{ titleOf(member.docId) }}</h2>
              <p class="tt-path" v-if="doc">{{ doc.path }}</p>
              <button v-if="doc" class="tt-btn" @click="open(member.docId)">打开思源文档 ↗</button>
              <template v-if="doc">
                <p v-if="progress?.composite" class="tt-hint">聚合进度：{{ progress.done }}/{{ progress.total }} 个原子任务已完成（{{ Math.round(progress.percent) }}%）。状态由子任务计算。</p>
                <h3>任务状态</h3>
                <p v-if="progress?.composite" class="tt-hint">{{ statusLabels[progress.status] }}</p>
                <div v-else class="tt-states">
                  <button v-for="status in statuses" :key="status" class="tt-btn" :aria-pressed="doc.status === status"
                    :disabled="busy || doc.status === status || (status !== 'todo' && !!pending.hard.length)"
                    @click="updateStatus(status)">{{ statusLabels[status] }}</button>
                </div>
                <div v-if="progress?.status === 'done' || selectedArchived" class="tt-archive-actions">
                  <span v-if="selectedArchived" class="tt-hint">已在当前树归档</span>
                  <button class="tt-btn" :disabled="busy || !!state.workspace.readOnlyReason" @click="toggleArchive">{{ selectedArchived ? '取消归档' : '归档到当前树' }}</button>
                </div>
                <p class="tt-hint" v-if="pending.hard.length">存在未完成的硬依赖<span v-if="doc.status !== 'todo'">，当前执行状态与依赖约束冲突</span>。</p>
                <p class="tt-hint" v-else-if="pending.soft.length">有尚未完成的软依赖，仍可推进任务。</p>
                <h3>任务属性</h3>
                <p v-if="doc.attributes?.importance" class="tt-hint">重要性：{{ doc.attributes.importance }}</p>
                <p v-if="doc.attributes?.scheduled" class="tt-hint">计划：{{ dateText(doc.attributes.scheduled.timestamp, doc.attributes.scheduled.hasTime) }}<template v-if="doc.attributes.scheduled.end !== undefined"> 至 {{ dateText(doc.attributes.scheduled.end, doc.attributes.scheduled.hasTime) }}</template></p>
                <p v-if="doc.attributes?.due" class="tt-hint">截止：{{ dateText(doc.attributes.due.timestamp, doc.attributes.due.hasTime) }}</p>
                <p v-if="doc.attributes?.duration !== undefined" class="tt-hint">预计耗时：{{ doc.attributes.duration >= 60 && doc.attributes.duration % 60 === 0 ? `${doc.attributes.duration / 60} 小时` : `${doc.attributes.duration} 分钟` }}</p>
                <button class="tt-btn" @click="openTaskList">在任务清单中编辑 ↗</button>
                <p class="tt-hint">全局：{{ execution?.global.status === 'blocked' ? '被阻塞' : execution?.global.status === 'executable' ? '可执行' : '不适用' }}</p>
                <p v-for="blocker in execution?.global.blockers" :key="blocker.treeId + blocker.taskId" class="tt-hint">{{ blocker.treeName }}：{{ blocker.taskTitle }}</p>
              </template>
              <template v-else>
                <p class="tt-hint">文档可能已删除，或笔记本暂未打开。可刷新文档，或替换节点并保留连线。</p>
                <button class="tt-btn" @click="openPicker(member.docId)">替换文档</button>
              </template>
              <h3>前置任务</h3>
              <p v-if="!incoming.length" class="tt-hint">无</p>
              <button v-for="item in incoming" :key="edgeId(item)" class="tt-relation" @click="selectEdge(edgeId(item))">
                <span>{{ titleOf(item.source) }}</span><small>{{ kindLabel(item.kind) }}</small>
              </button>
              <template v-if="tree.nodes.length > 1">
                <h3>添加后续任务</h3>
                <label class="tt-field">后续任务
                  <select v-model="dependencyTarget">
                    <option value="">选择任务</option>
                    <option v-for="node in tree.nodes.filter(node => node.docId !== selected)" :key="node.docId" :value="node.docId">{{ titleOf(node.docId) }}</option>
                  </select>
                </label>
                <label class="tt-field">依赖类型<select v-model="dependencyKind"><option value="soft">软依赖</option><option value="hard">硬依赖</option></select></label>
                <button class="tt-btn" :disabled="!dependencyTarget || busy" @click="connect({ source: member.docId, target: dependencyTarget, sourceHandle: null, targetHandle: null }, dependencyKind); dependencyTarget = ''">添加依赖</button>
              </template>
              <h3>后续任务</h3>
              <p v-if="!outgoing.length" class="tt-hint">无</p>
              <button v-for="item in outgoing" :key="edgeId(item)" class="tt-relation" @click="selectEdge(edgeId(item))">
                <span>{{ titleOf(item.target) }}</span><small>{{ kindLabel(item.kind) }}</small>
              </button>
              <h3>所属任务树</h3>
              <button v-for="item in memberships" :key="item.id" class="tt-relation"
                @click="selectMembership(item.id)">{{ item.name }}</button>
              <button class="tt-btn tt-danger tt-remove" @click="openDialog('remove-node')">从这张树移除</button>
            </template>
            <template v-else-if="edge">
              <div class="tt-caption">{{ edge.hierarchy ? '旧版父子依赖覆盖' : '依赖详情' }}</div>
              <h2>{{ titleOf(edge.source) }} → {{ titleOf(edge.target) }}</h2>
              <h3>依赖类型</h3>
              <div class="tt-states">
                <button v-for="kind in (['soft', 'hard'] as const)" :key="kind" class="tt-btn"
                  :disabled="busy" :aria-pressed="edge.kind === kind" @click="setEdgeKind(kind)">{{ kindLabel(kind) }}</button>
              </div>
              <p v-if="edge.hierarchy" class="tt-hint">此依赖来自旧版手动设置的父子覆盖，仅在当前父子关系存在时生效。</p>
              <p class="tt-hint">{{ edge.kind === 'hard' ? '前置任务完成后才可推进后续任务。' : '未完成的前置任务只作提醒。' }}</p>
              <button class="tt-btn tt-danger tt-remove" :disabled="busy" @click="deleteEdge">移除依赖</button>
            </template>
          </aside>
        </div>
      </template>
    </main>

    <dialog ref="dialog" class="tt-dialog" aria-labelledby="tt-dialog-heading"
      @cancel.prevent="!busy && closeDialog()">
      <header>
        <h2 id="tt-dialog-heading">{{ mode === 'tree' ? '新建任务树' : mode === 'rename' ? '重命名任务树' :
          mode === 'remove-node' ? '移除任务节点' : mode === 'delete-tree' ? '删除任务树' :
          mode === 'add-request' ? '选择任务树' : replacement ? '替换文档' : '添加文档' }}</h2>
        <button class="tt-btn tt-icon-btn" aria-label="关闭" :disabled="busy" @click="closeDialog()">×</button>
      </header>
      <p v-if="dialogError" role="alert" class="tt-alert">{{ dialogError }}</p>
      <form v-if="mode === 'tree' || mode === 'rename'" @submit.prevent="saveTree">
        <label class="tt-field">任务树名称<input data-focus v-model="name" required maxlength="100" /></label>
        <button class="tt-btn tt-primary" :disabled="busy" type="submit">保存</button>
      </form>
      <template v-else-if="mode === 'add-request'">
        <p v-if="!state.workspace.trees.length" class="tt-hint">先创建一张任务树，再添加当前文档。</p>
        <button v-for="item in state.workspace.trees" :key="item.id" class="tt-relation" :disabled="busy"
          @click="pickDocument(requested, item.id)"><span>{{ item.name }}</span><small>加入</small></button>
        <button class="tt-btn tt-primary" :disabled="busy || !state.ready" @click="openDialog('tree')">新建任务树</button>
      </template>
      <template v-else-if="mode === 'pick'">
        <form v-if="creating" @submit.prevent="createAndAdd">
          <label class="tt-field">笔记本<select v-model="notebookId" required :disabled="!!createdDoc">
            <option v-for="notebook in notebooks" :key="notebook.id" :value="notebook.id">{{ notebook.name }}</option>
          </select></label>
          <label class="tt-field">文档标题<input v-model="name" maxlength="100" required :disabled="!!createdDoc" /></label>
          <p class="tt-hint" v-if="!notebooks.length && !busy">请先在思源中打开一个笔记本。</p>
          <button class="tt-btn tt-primary" type="submit" :disabled="!notebookId || busy">
            {{ createdDoc ? '重试添加' : '创建并添加' }}
          </button>
        </form>
        <template v-else>
          <label class="tt-field">搜索已有文档
            <input data-focus v-model="search" type="search" placeholder="输入文档标题或路径" maxlength="120" />
          </label>
          <div class="tt-results">
            <p v-if="searching" class="tt-hint">正在搜索…</p>
            <p v-else-if="!results.length" class="tt-hint">没有找到匹配的文档。</p>
            <button v-for="result in results" :key="result.id" class="tt-result"
              :disabled="busy || tree?.nodes.some(node => node.docId === result.id)" @click="pickDocument(result.id)">
              <span><strong>{{ result.title }}</strong><small>{{ result.path }}</small></span>
              <small>{{ tree?.nodes.some(node => node.docId === result.id) ? '已加入' : '选择' }}</small>
            </button>
          </div>
          <button v-if="!replacement" class="tt-btn" :disabled="busy" @click="startCreate">创建新文档</button>
        </template>
      </template>
      <template v-else-if="mode === 'remove-node' || mode === 'delete-tree'">
        <p>{{ mode === 'delete-tree' ? `将删除「${deletingTree?.name ?? ''}」及其连线。` :
          '从当前树移除此任务及其自动加入的子任务。单独加入这棵树的子任务会保留。' }}</p>
        <p>这不会删除思源文档。独立任务退出最后一棵树后通常会从总库移除；仍参与父任务进度的子任务会保留。</p>
        <button class="tt-btn tt-danger" :disabled="busy" @click="confirmRemoval">确认{{ mode === 'delete-tree' ? '删除' : '移除' }}</button>
      </template>
    </dialog>
  </section>
</template>
