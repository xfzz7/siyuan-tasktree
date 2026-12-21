<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Connection } from '@vue-flow/core'
import TaskCanvas from './TaskCanvas.vue'
import { DECISION } from './decision'
import { decisionExplanation } from './decision-inheritance'
import { useDecisionLayout } from './decision-view'
import { archivedTaskIds } from './archive'
import { aggregateTasks, dependenciesFor, edgeId, hasExecutionDeadlock, isComplete } from './graph'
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
const layoutMenu = ref<HTMLDetailsElement>()
const toolsMenu = ref<HTMLDetailsElement>()
const expanded = ref<string[]>([])
const emptyTree: TaskTree = { id: '', name: '', nodes: [], edges: [] }
function chooseLayout(matrix: boolean) {
  if (layoutMenu.value) layoutMenu.value.open = false
  if (toolsMenu.value) toolsMenu.value.open = false
  if (decisionView.value === matrix) return
  if (selected.value && !tree.value?.nodes.some(node => node.docId === selected.value)) selectNode('')
  expanded.value = []
  selectedEdge.value = ''
  decisionView.value = matrix
}
function chooseCluster(ids: string[]) {
  selectNode('')
  expanded.value = ids
}
function canvasCommand(task: () => void) {
  if (toolsMenu.value) toolsMenu.value.open = false
  task()
}
const selected = ref('')
const focusOnly = ref(false)
const selectedEdge = ref('')
const treeMenu = ref<HTMLDetailsElement>()
const editingTree = ref('')
const editingName = ref('')
const deletingTree = ref<{ id: string; name: string }>()
const dependencyTarget = ref('')
const dependencyKind = ref<DependencyKind>('soft')
const notice = ref('')
const success = ref('')
let successTimer: ReturnType<typeof setTimeout> | undefined
function showSuccess(text: string) {
  success.value = text
  clearTimeout(successTimer)
  successTimer = setTimeout(() => { success.value = '' }, 3000)
}
const dismissedError = ref(false)
watch(() => state.error, () => { dismissedError.value = false })
const visibleError = computed(() => dismissedError.value ? '' : state.error)
const busy = ref(false)
const canvas = ref<InstanceType<typeof TaskCanvas>>()
const dialog = ref<HTMLDialogElement>()
const verifiedBackup = ref(false)
const replaceCalculation = ref(false)
const mode = ref<'tree' | 'rename' | 'pick' | 'add-request' | 'remove-node' | 'delete-tree' | 'matrix-help' | 'maintenance' | ''>('')
const name = ref('')
const search = ref('')
const results = ref<TaskDocument[]>([])
const replacement = ref('')
const requested = ref('')
let pendingRemoval: (() => Promise<void>) | undefined
const searching = ref(false)
const dialogError = ref('')
const notebookId = ref('')
const notebooks = ref<Awaited<ReturnType<typeof listNotebooks>>>([])
const creating = ref(false)
const createdDoc = ref('')
const tree = computed(() => state.workspace.trees.find(item => item.id === treeId.value))
const matrix = useDecisionLayout(() => tree.value, () => state.workspace.trees, () => state.documents, () => selected.value)
const { scope, mode: matrixMode, filter: matrixFilter, lines: matrixLines, showDone, showArchive, cardData } = matrix
const allScope = computed(() => decisionView.value && (scope.value === 'all' || !tree.value))
const hiddenBlocked = computed(() => matrixFilter.value === 'executable' &&
  matrix.projection.value.tasks.some(task => matrix.projection.value.execution[task.id]?.global.status === 'blocked'))
const matrixError = computed(() => decisionView.value ? matrix.scoring.value.error : '')
const ownScore = computed(() => decisionView.value ? matrix.own.value.get(selected.value) : undefined)
const recommendation = computed(() => decisionView.value && matrixMode.value === 'action' ? matrix.scoring.value.decisions?.get(selected.value) : undefined)
const pathsOpen = ref(false)
const sourcePaths = computed(() => {
  const { decisions, inheritance } = matrix.scoring.value
  const result = recommendation.value
  if (!decisions || !inheritance || !result) return []
  const paths = (['importance', 'deadline'] as const).flatMap(axis => {
    if (!result[axis === 'importance' ? 'importanceSource' : 'deadlineSource']) return []
    const { hard, ancestors } = decisionExplanation(decisions, inheritance, selected.value, axis)
    return [{ label: axis === 'importance' ? '重要性' : '截止', hard, ancestors }]
  })
  const [first, second] = paths
  if (first && second && JSON.stringify([first.hard, first.ancestors]) === JSON.stringify([second.hard, second.ancestors])) {
    return [{ ...first, label: '重要性与截止' }]
  }
  return paths
})
const memberTree = computed(() => {
  if (!allScope.value || tree.value?.nodes.some(node => node.docId === selected.value)) return tree.value
  return state.workspace.trees.find(item => item.nodes.some(node => node.docId === selected.value))
})
const member = computed(() => memberTree.value?.nodes.find(node => node.docId === selected.value))
watch(() => decisionView.value ? cardData.value.groups : undefined, groups => {
  if (!groups) return
  const visible = new Set(groups.flatMap(group => group.ids))
  if (expanded.value.length) expanded.value = groups.find(group => group.ids.includes(expanded.value[0]))?.ids ?? []
  // Keep a completed task's details briefly usable so it can be archived
  // even when the current filter no longer plots its card.
  if (selected.value && !visible.has(selected.value) && !isComplete(state.documents[selected.value]?.status)) selectNode('')
})
const doc = computed(() => {
  const value = member.value && state.documents[member.value.docId]
  return value && !value.missing ? value : undefined
})
const inheritedMember = computed(() => !!member.value?.automatic || memberTree.value?.nodes.some(n =>
  !n.automatic && doc.value?.ancestors?.includes(n.docId)))
const edge = computed(() => tree.value?.edges.find(item => edgeId(item) === selectedEdge.value))
const aggregates = computed(() => aggregateTasks(state.documents, state.workspace.trees))
const pending = computed(() => memberTree.value && member.value
  ? dependenciesFor(memberTree.value, member.value.docId, state.documents, aggregates.value)
  : { hard: [], soft: [] })
const progress = computed(() => aggregates.value[selected.value])
const archived = computed(() => tree.value ? archivedTaskIds(tree.value, id =>
  state.documents[id]?.missing ? undefined : state.documents[id]?.status) : new Set<string>())
const selectedArchived = computed(() => doc.value?.status === 'archived')
watch([showArchived, archived], ([visible, hidden]) => {
  if (!visible && hidden.has(selected.value)) selectNode('')
  if (!visible && edge.value && (hidden.has(edge.value.source) || hidden.has(edge.value.target))) selectEdge('')
})
const deadlocked = computed(() => !!tree.value && hasExecutionDeadlock(tree.value))
const incoming = computed(() => memberTree.value?.edges.filter(item => item.target === selected.value) ?? [])
const outgoing = computed(() => memberTree.value?.edges.filter(item => item.source === selected.value) ?? [])
const memberships = computed(() => state.workspace.trees.filter(t => t.nodes.some(n => n.docId === selected.value)))
const executionMap = computed(() => decisionView.value ? matrix.projection.value.execution
  : executionByTree(state.workspace.trees, state.documents, aggregates.value))
const execution = computed(() => executionMap.value[selected.value])
function timeLeft(id: string) {
  const deadline = matrix.values.value?.get(id)?.deadline
  if (cardData.value.archived.has(id) || aggregates.value[id]?.status === 'done') return '已完成'
  if (deadline === undefined) return '无截止'
  const diff = deadline - matrix.now.value
  const hours = Math.abs(diff) / 3600000
  const span = hours < 1 ? '不足 1 小时' : hours < 72 ? `${Math.floor(hours)} 小时` : `${Math.floor(hours / 24)} 天`
  return (diff < 0 ? '逾期 ' : '剩余 ') + span
}
const completed = computed(() => tree.value?.nodes.filter(node => isComplete(state.documents[node.docId]?.status)).length ?? 0)
const statusLabels: Record<TaskStatus, string> = { todo: '未开始', doing: '进行中', done: '已完成', archived: '已归档' }
const statuses = ['todo', 'doing', 'done'] as const
const kindLabel = (kind: DependencyKind) => kind === 'hard' ? '硬依赖' : '软依赖'
const titleOf = (id: string) => state.documents[id]?.title ?? tree.value?.nodes.find(node => node.docId === id)?.title ?? id
let searchTimer: ReturnType<typeof setTimeout> | undefined
let searchEpoch = 0
let lastSelection = 0

function selectTree(id: string) {
  if (treeMenu.value) treeMenu.value.open = false
  const wasGlobal = allScope.value
  if (decisionView.value) scope.value = 'tree'
  if (treeId.value === id) { if (wasGlobal) selectNode(''); return }
  treeId.value = id
  showArchived.value = false
  selectNode('')
  notice.value = ''
  success.value = ''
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

function selectNode(id: string, withoutDetail = false) {
  focusOnly.value = withoutDetail
  selected.value = id
  selectedEdge.value = ''
  expanded.value = []
}
function clearFocusOnEscape(event: KeyboardEvent) {
  if (mode.value === 'matrix-help') {
    event.preventDefault()
    event.stopPropagation()
    closeDialog()
    return
  }
  if (mode.value || editingTree.value) return
  if (treeMenu.value?.open) {
    event.preventDefault()
    event.stopPropagation()
    treeMenu.value.open = false
    return
  }
  for (const menu of [layoutMenu.value, toolsMenu.value]) if (menu?.open) {
    menu.open = false
    event.preventDefault()
    event.stopPropagation()
    return
  }
  if (!selected.value && !selectedEdge.value && !expanded.value.length) return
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

let initializingView: Promise<void> | undefined
watch(() => [treeId.value, tree.value?.nodes.length ?? 0] as const, async ([id, count]) => {
  if (!id || !count) return
  const run = async () => {
    if (await props.model.initializeView(id)) {
      await nextTick()
      if (treeId.value === id && !decisionView.value) await canvas.value?.fit()
    }
  }
  // Do not replace an in-flight initial layout with an already-initialized no-op.
  const pending = Promise.all([initializingView, run()]).then(() => {})
  initializingView = pending
  try { await pending } catch (error) { notice.value = message(error) }
  finally { if (initializingView === pending) initializingView = undefined }
}, { flush: 'post', immediate: true })

// A document menu can open a brand-new workbench. Wait for the dialog ref:
// an immediate watcher runs during setup, even with flush: 'post'.
watch([dialog, () => props.selection.revision], async ([element, revision]) => {
  if (!element || revision <= lastSelection) return
  lastSelection = revision
  if (props.selection.treeId) selectTree(props.selection.treeId)
  if (props.selection.docId) {
    requested.value = props.selection.docId
    props.selection.docId = ''
    try {
      await openDialog('add-request')
    } catch (error) {
      requested.value = ''
      mode.value = ''
      notice.value = `无法打开任务树选择框，请从文档菜单重试：${message(error)}`
    }
  }
}, { flush: 'post' })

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
  if (event.target instanceof Node) for (const menu of [layoutMenu.value, toolsMenu.value]) {
    if (menu?.open && !menu.contains(event.target)) menu.open = false
  }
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
  clearTimeout(successTimer)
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
  pendingRemoval = kind === 'delete-tree' ? props.model.prepareRemoval(deletingTree.value!.id)
    : kind === 'remove-node' ? props.model.prepareRemoval(treeId.value, selected.value) : undefined
  verifiedBackup.value = false
  replaceCalculation.value = false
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
  pendingRemoval = undefined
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
  const previous = new Set(state.workspace.trees.find(t => t.id === targetId)?.nodes.map(n => n.docId))
  const isNew = !replacement.value && !previous.has(id)
  await props.model.addDocument(targetId, id, undefined, replacement.value || undefined)
  selectTree(targetId)
  // Keep the new card focused, without covering it with the detail sheet.
  selectNode(id, isNew && !decisionView.value)
  requested.value = ''
  closeDialog()
  if (!isNew) return
  await nextTick()
  await initializingView
  if (treeId.value !== targetId || !tree.value) return
  const area = await canvas.value?.insertionArea?.(targetId, tree.value.viewport)
  if (!area || treeId.value !== targetId) return
  const placed = props.model.placeAddedRoot(targetId, id, previous, area, showArchived.value)
  if (placed && !decisionView.value) await canvas.value?.revealAdded(targetId, placed)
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
  const targetId = treeId.value
  void run(async () => {
    await props.model.verifyWritable()
    if (!createdDoc.value) createdDoc.value = await createDocument(notebookId.value, name.value.trim())
    for (let attempt = 0; attempt < 14; attempt++) {
      if ((await readDocuments([createdDoc.value])).length) {
        await addFromPicker(createdDoc.value, targetId)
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
function canArrange() {
  const current = tree.value
  return state.ready && !decisionView.value && !busy.value && !mode.value && !editingTree.value &&
    !props.model.isArranging(treeId.value) &&
    !state.workspace.readOnlyReason && !!current?.nodes.some(node => showArchived.value || !archived.value.has(node.docId))
}
defineExpose({ canArrange, layout })

function layout() {
  if (!canArrange()) return
  const requestedTree = treeId.value
  void run(async () => {
    await props.model.arrange(requestedTree, showArchived.value)
    await nextTick()
    if (treeId.value === requestedTree && !decisionView.value) await canvas.value?.fit(0.1)
  })
}

function createAttributeRow(id: string) {
  void run(async () => {
    await props.model.createAttributeRow(id)
    openTaskList()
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

function updateStatus(status: Exclude<TaskStatus, 'archived'>) {
  if (!memberTree.value || (decisionView.value && status !== 'todo' && execution.value?.global.status !== 'executable')) return
  void run(() => props.model.changeStatus(memberTree.value!.id, selected.value, status, decisionView.value ? 'global' : 'tree'))
}

function toggleArchive() {
  const requestedTree = treeId.value
  const id = selected.value
  const hide = !selectedArchived.value
  const compact = hide && !decisionView.value && !showArchived.value && !!tree.value?.layout
  void run(async () => {
    await props.model.changeArchived(id, hide)
    if (hide && !(decisionView.value ? showArchive.value : showArchived.value) && id === selected.value) selectNode('')
    showSuccess(hide ? '已归档' : '已取消归档')
    // If the current canvas was arranged automatically, close its gap now.
    // Leave manually positioned cards where the user put them.
    if (compact && requestedTree === treeId.value && !decisionView.value) {
      await props.model.arrange(requestedTree)
    }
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
    if (!pendingRemoval) throw new Error('请重新选择要移除的任务或任务树。')
    await pendingRemoval()
    selectNode('')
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
          <span class="tt-trigger-copy"><strong>{{ allScope ? '全部任务' : tree?.name || '任务树' }}</strong>
            <small v-if="allScope">{{ state.workspace.trees.length }} 棵任务树</small>
            <small v-else-if="tree">{{ completed }} / {{ tree.nodes.length }} 已完成</small>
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
              <button class="tt-tree-link" :title="!allScope && treeId === item.id ? '点击修改名称' : '切换任务树'"
                :aria-current="!allScope && treeId === item.id ? 'true' : undefined" @click="!allScope && treeId === item.id ? startRename(item) : selectTree(item.id)">
                <span aria-hidden="true">◇</span><span class="tt-tree-name">{{ item.name }}</span><small>{{ item.nodes.length }}</small>
              </button>
              <button class="tt-tree-delete" :aria-label="`删除任务树 ${item.name}`" title="删除任务树"
                @click="deletingTree = { id: item.id, name: item.name }; openDialog('delete-tree')">×</button>
              </div>
            </template>
          </div>
          <div class="tt-menu-section">
            <button class="tt-menu-action" @click="model.refresh(); treeMenu && (treeMenu.open = false)">刷新文档</button>
            <button class="tt-menu-action" @click="openDialog('maintenance')">初始化或维护 V3 数据库</button>
            <button v-if="state.ready" class="tt-menu-action" @click="openTaskList(); treeMenu && (treeMenu.open = false)">打开原生数据库 ↗</button>
          </div>
        </div>
      </details>
      <div class="tt-floating-tools" aria-label="画布工具">
        <details ref="layoutMenu" class="tt-tool-popover">
          <summary class="tt-tool-trigger" aria-label="切换画布布局">
            <svg viewBox="0 0 16 16" aria-hidden="true"><template v-if="decisionView"><rect x="2.5" y="2.5" width="11" height="11" rx="2"/><path d="M8 3v10M3 8h10"/></template><template v-else><path d="M8 6v2M4 10V8h8v2"/><rect x="6" y="2.5" width="4" height="3" rx="1"/><rect x="2.5" y="10" width="3" height="3" rx="1"/><rect x="10.5" y="10" width="3" height="3" rx="1"/></template></svg>
            <span>{{ decisionView ? (matrixMode === 'raw' ? '四象限 · 原始' : '四象限') : '树形' }}</span><span class="tt-tool-chevron" aria-hidden="true">⌄</span>
          </summary>
          <div class="tt-tool-panel tt-layout-panel">
            <div class="tt-tool-label">布局</div>
            <button class="tt-menu-action" :aria-pressed="!decisionView" @click="chooseLayout(false)">树形<span v-if="!decisionView">✓</span></button>
            <button class="tt-menu-action" :aria-pressed="decisionView" @click="chooseLayout(true)">四象限<span v-if="decisionView">✓</span></button>
          </div>
        </details>
        <details ref="toolsMenu" class="tt-tool-popover">
          <summary class="tt-tool-trigger tt-tool-more" aria-label="画布选项" title="画布选项">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4h3m3 0h6M2 8h7m3 0h2M2 12h2m3 0h7"/><circle cx="6.5" cy="4" r="1.4"/><circle cx="10.5" cy="8" r="1.4"/><circle cx="5.5" cy="12" r="1.4"/></svg>
          </summary>
          <div class="tt-tool-panel">
            <template v-if="decisionView">
              <div class="tt-tool-row"><span>范围</span><div class="tt-option-group" role="group" aria-label="任务范围">
                <button :disabled="!tree" :aria-pressed="!!tree && scope === 'tree'" @click="scope = 'tree'; selectNode('')">当前树</button>
                <button :aria-pressed="allScope" @click="scope = 'all'; selectNode('')">全部任务</button>
              </div></div>
              <div class="tt-tool-row"><span>坐标</span><div class="tt-option-group" role="group" aria-label="坐标依据">
                <button :aria-pressed="matrixMode === 'action'" @click="matrixMode = 'action'">建议</button>
                <button :aria-pressed="matrixMode === 'raw'" @click="matrixMode = 'raw'">原始</button>
              </div></div>
              <div class="tt-tool-row"><span>任务</span><div class="tt-option-group" role="group" aria-label="未完成任务">
                <button :aria-pressed="matrixFilter === 'executable'" @click="matrixFilter = 'executable'">可执行</button>
                <button :aria-pressed="matrixFilter === 'unfinished'" @click="matrixFilter = 'unfinished'">含阻塞</button>
              </div></div>
              <div class="tt-tool-row"><span>依赖线</span><div class="tt-option-group" role="group" aria-label="依赖线">
                <button :aria-pressed="matrixLines === 'hidden'" @click="matrixLines = 'hidden'">无</button>
                <button :aria-pressed="matrixLines === 'selected'" @click="matrixLines = 'selected'">选中</button>
                <button :aria-pressed="matrixLines === 'all'" @click="matrixLines = 'all'">全部</button>
              </div></div>
              <div class="tt-menu-section">
                <button class="tt-menu-action" :aria-pressed="showDone" @click="showDone = !showDone">显示已完成<span v-if="showDone">✓</span></button>
                <button class="tt-menu-action" :aria-pressed="showArchive" @click="showArchive = !showArchive">显示已归档<span v-if="showArchive">✓</span></button>
              </div>
              <button class="tt-menu-action" :disabled="busy" @click="canvasCommand(() => openDialog('matrix-help'))">如何读图<span aria-hidden="true">?</span></button>
            </template>
            <template v-else>
              <div class="tt-tool-label">整理画布</div>
              <button class="tt-menu-action" :disabled="!canArrange()" @click="canvasCommand(layout)">自动排列</button>
              <button class="tt-menu-action" :disabled="!tree?.nodes.length || busy" @click="canvasCommand(() => model.setAllCollapsed(treeId, false))">全部展开</button>
              <button class="tt-menu-action" :disabled="!tree?.nodes.length || busy" @click="canvasCommand(() => model.setAllCollapsed(treeId, true))">全部折叠</button>
              <div v-if="archived.size" class="tt-menu-section"><button class="tt-menu-action" :aria-pressed="showArchived" @click="canvasCommand(() => { showArchived = !showArchived })">显示已归档（{{ archived.size }}）<span v-if="showArchived">✓</span></button></div>
            </template>
          </div>
        </details>
      </div>
      <div v-if="visibleError || notice || success || (!decisionView && (tree?.hiddenEdgeCount || tree?.missingDocuments?.length || deadlocked)) || state.workspace.readOnlyReason || matrixError" class="tt-notices">
        <p v-if="visibleError || notice" role="alert" class="tt-alert">{{ notice || visibleError }}
          <button v-if="state.error.includes('V3')" class="tt-btn" @click="openDialog('maintenance')">维护数据库</button>
          <button class="tt-btn tt-icon-btn" aria-label="关闭提示" @click="notice ? notice = '' : dismissedError = true">×</button>
        </p>
        <p v-if="success" class="tt-confirmation" role="status"><span aria-hidden="true">✓</span>{{ success }}</p>
        <p v-if="state.workspace.readOnlyReason" class="tt-alert" role="status">{{ state.workspace.readOnlyReason }}</p>
        <div v-if="!decisionView && tree?.missingDocuments?.length" class="tt-alert" role="status">
          以下文档尚未被索引确认。记录和原 ID 已保留；请先同步并刷新。若确实要改用另一篇笔记：
          <div v-for="d in tree.missingDocuments" :key="d.id">
            {{ d.title }} <code v-if="d.title !== d.id">{{ d.id }}</code>
            <button v-if="d.canReplace" class="tt-btn" :disabled="busy" @click="openPicker(d.id)">替换此树中的文档</button>
            <span v-else>请核对文档层级或原生依赖。</span>
          </div>
        </div>
        <p v-if="!decisionView && tree?.hiddenEdgeCount" class="tt-alert" role="status">
          {{ tree.hiddenEdgeCount }} 条手动依赖因循环隐藏，硬约束仍生效。
        </p>
        <p v-if="!decisionView && deadlocked" class="tt-alert" role="status">
          硬依赖存在执行死锁，请检查连线和父子关系。
        </p>
        <div v-if="matrixError" class="tt-alert" role="alert">
          <span>{{ matrixError }}</span><button v-if="matrixMode === 'action'" class="tt-btn" @click="matrixMode = 'raw'">看原始坐标</button>
        </div>
      </div>
      <div v-if="!tree && !decisionView" class="tt-empty">
        <span aria-hidden="true" class="tt-empty-icon">◇</span>
        <h1>{{ state.ready ? '创建第一张任务树' : '任务树' }}</h1>
        <p v-if="state.ready">选择思源文档作为节点，在画布上连接前置任务。</p>
        <p v-else-if="!state.error">正在读取任务树…</p>
        <button v-if="state.ready" class="tt-btn tt-primary" @click="openDialog('tree')">新建任务树</button>
        <button v-else-if="state.error" class="tt-btn" @click="model.refresh()">重新加载</button>
        <button v-if="state.error.includes('未找到 TaskTree 工作空间')" class="tt-btn tt-primary" @click="openDialog('maintenance')">初始化新工作空间</button>
      </div>
      <template v-else>
        <div class="tt-body" :data-layout="decisionView ? 'matrix' : 'tree'">
          <div class="tt-graph">
            <TaskCanvas ref="canvas" :tree="tree ?? emptyTree" :documents="state.documents" :aggregates="aggregates"
              :matrix="decisionView ? cardData : undefined" :matrix-key="allScope ? 'all' : treeId"
              :selected="selected" :selected-edge="selectedEdge" :mobile="mobile" :archived="archived" :show-archived="showArchived"
              @select="selectNode" @cluster="chooseCluster" @select-edge="selectEdge" @open="open" @connect="connect"
              @move="move" @move-many="moveMany" @collapse="collapse" @viewport="saveViewport" />
            <div class="tt-empty tt-graph-empty" v-if="!decisionView && tree && !tree.nodes.length">
              <span aria-hidden="true" class="tt-empty-icon">◇</span>
              <h2>添加第一个任务</h2>
              <p>在思源文档树中右键文档，选择「加入任务树」。</p>
            </div>
            <div v-else-if="!decisionView && tree && !showArchived && archived.size === tree.nodes.length" class="tt-empty tt-graph-empty">
              <h2>这棵树的任务已全部归档</h2>
              <button class="tt-btn" @click="showArchived = true">显示已归档</button>
            </div>
            <div v-else-if="decisionView && !cardData.groups.length && (!matrixError || matrixMode === 'raw')" class="tt-matrix-empty">
              {{ state.workspace.trees.length ? '没有符合条件的任务' : '还没有任务' }}
              <button v-if="hiddenBlocked" class="tt-btn" @click="matrixFilter = 'unfinished'">查看阻塞任务</button>
              <button v-else-if="!showDone && matrix.projection.value.tasks.some(t => t.finished && !cardData.archived.has(t.id))" class="tt-btn" @click="showDone = true">显示已完成</button>
              <button v-else-if="!showArchive && cardData.archived.size" class="tt-btn" @click="showArchive = true">显示已归档</button>
            </div>
          </div>
          <aside class="tt-detail" v-if="(member && !focusOnly) || edge || expanded.length" aria-label="任务与依赖详情">
            <button class="tt-btn tt-icon-btn tt-close" aria-label="关闭详情" @click="selectNode('')">×</button>
            <template v-if="expanded.length">
              <h2>{{ expanded.length }} 个相邻任务</h2>
              <button v-for="id in expanded" :key="id" class="tt-relation" @click="selectNode(id)">
                <span>{{ titleOf(id) }}<br><small>{{ timeLeft(id) }} · 重要性 {{ matrix.values.value?.get(id)?.importance?.toFixed(1) ?? '未知' }}</small></span>
                <small>{{ executionMap[id]?.global.status === 'blocked' ? '被阻塞' : statusLabels[cardData.archived.has(id) ? 'archived' : aggregates[id]?.status ?? 'todo'] }}</small>
              </button>
            </template>
            <template v-else-if="member">
              <h2>{{ titleOf(member.docId) }}</h2>
              <p class="tt-path" v-if="doc">{{ doc.path }}</p>
              <button v-if="doc" class="tt-link" @click="open(member.docId)">打开文档 ↗</button>
              <template v-if="doc">
                <p v-if="progress?.composite" class="tt-hint">聚合进度：{{ progress.done }}/{{ progress.total }} 项完成 · {{ Math.round(progress.percent) }}%</p>
                <section v-if="decisionView && ownScore" class="tt-score">
                  <div><small>重要性</small><strong>{{ (matrixMode === 'raw' ? ownScore.base : recommendation?.importance)?.toFixed(2) ?? '—' }}</strong></div>
                  <div><small :class="{ 'tt-danger': cardData.overdue.has(selected) }">{{ recommendation?.deadlineVia ? '硬后续截止' : recommendation?.deadlineSource ? '上级截止' : '自身截止' }} · {{ timeLeft(selected) }}</small><strong>{{ dateText(matrixMode === 'raw' ? ownScore.ownDeadline : recommendation?.deadline, true) || '未设置' }}</strong></div>
                  <details v-if="recommendation">
                    <summary>为什么在这里</summary>
                    <p>自身评级 {{ doc.attributes?.importance ?? '未设置' }}<template v-if="ownScore.base">（{{ ownScore.base }} 分）</template> · 自身截止 {{ dateText(ownScore.ownDeadline, true) || '未设置' }}</p>
                    <p v-if="recommendation.weight">最高档 {{ recommendation.highest }} + 影响加分 {{ recommendation.reachBonus.toFixed(2) }}。已评级的硬后续共 {{ recommendation.downstreamCount }} 项，去重权重 {{ recommendation.weight }}。</p>
                    <p v-else-if="recommendation.importanceSource">沿用来源评级，没有档内加分。</p>
                    <p v-if="recommendation.weight">按原始高 / 中 / 低分别计 {{ DECISION.weights.高 }} / {{ DECISION.weights.中 }} / {{ DECISION.weights.低 }}，权重达到 {{ DECISION.K }} 时获得一半档内加分。</p>
                    <p v-if="!recommendation.weight && !recommendation.importanceSource && !recommendation.deadlineSource">没有影响坐标的上级或硬后续，沿用自身属性。</p>
                    <p v-if="recommendation.deadlineSource">取最早的有效截止，未扣除执行耗时。</p>
                    <button v-if="recommendation.importanceSource" class="tt-link" @click="open(recommendation.importanceSource)">重要性来源：{{ titleOf(recommendation.importanceSource) }} ↗</button>
                    <button v-if="recommendation.deadlineSource" class="tt-link" @click="open(recommendation.deadlineSource)">截止来源：{{ titleOf(recommendation.deadlineSource) }} ↗</button>
                    <details v-if="recommendation.importanceSource || recommendation.deadlineSource" class="tt-source-paths"
                      @toggle="pathsOpen = ($event.target as HTMLDetailsElement).open">
                      <summary>查看传播路径</summary>
                      <template v-if="pathsOpen">
                        <div v-for="path in sourcePaths" :key="path.label">
                          <p><b>{{ path.label }}</b><template v-if="path.hard.length"> · 硬后续：{{ path.hard.map(titleOf).join(' → ') }}</template></p>
                          <p v-if="path.ancestors.length">沿组成查找上级：{{ path.ancestors.map(titleOf).join(' → ') }}</p>
                        </div>
                      </template>
                    </details>
                  </details>
                </section>
                <h3>状态</h3>
                <p v-if="selectedArchived || progress?.composite" class="tt-hint">{{ statusLabels[selectedArchived ? 'archived' : progress!.status] }}</p>
                <div v-else class="tt-states">
                  <button v-for="status in statuses" :key="status" class="tt-btn" :aria-pressed="doc.status === status"
                    :disabled="busy || !!state.workspace.readOnlyReason || doc.status === status || (status !== 'todo' && (decisionView ? execution?.global.status !== 'executable' : !!pending.hard.length))"
                    @click="updateStatus(status)">{{ statusLabels[status] }}</button>
                </div>
                <div v-if="progress?.status === 'done' || selectedArchived" class="tt-archive-actions">
                  <span v-if="selectedArchived" class="tt-hint">在所有任务树中隐藏</span>
                  <button class="tt-btn" :disabled="busy || !!state.workspace.readOnlyReason" @click="toggleArchive">{{ selectedArchived ? '取消归档' : '归档' }}</button>
                </div>
                <p class="tt-hint" v-if="!decisionView && pending.hard.length">存在未完成的硬依赖<span v-if="doc.status !== 'todo'">，当前执行状态与依赖约束冲突</span>。</p>
                <p class="tt-hint" v-else-if="!decisionView && pending.soft.length">有尚未完成的软依赖，仍可推进任务。</p>
                <h3 v-if="!decisionView">属性</h3>
                <p v-if="!decisionView && doc.attributes?.importance" class="tt-hint">重要性：{{ doc.attributes.importance }}</p>
                <p v-if="doc.attributes?.scheduled" class="tt-hint">计划：{{ dateText(doc.attributes.scheduled.timestamp, doc.attributes.scheduled.hasTime) }}<template v-if="doc.attributes.scheduled.end !== undefined"> 至 {{ dateText(doc.attributes.scheduled.end, doc.attributes.scheduled.hasTime) }}</template></p>
                <p v-if="!decisionView && doc.attributes?.due" class="tt-hint">截止：{{ dateText(doc.attributes.due.timestamp, doc.attributes.due.hasTime) }}</p>
                <p v-if="doc.attributes?.duration !== undefined" class="tt-hint">预计耗时：{{ doc.attributes.duration >= 60 && doc.attributes.duration % 60 === 0 ? `${doc.attributes.duration / 60} 小时` : `${doc.attributes.duration} 分钟` }}</p>
                <button v-if="doc.attributes" class="tt-link tt-native-link" @click="openTaskList">打开任务总库编辑属性 ↗</button>
                <button v-else class="tt-link tt-native-link" :disabled="busy || !!state.workspace.readOnlyReason"
                  @click="createAttributeRow(doc.id)">在任务总库创建属性行并打开 ↗</button>
                <p v-if="execution?.global.status === 'blocked'" class="tt-hint">被阻塞</p>
                <p v-for="blocker in execution?.global.blockers" :key="blocker.treeId + blocker.taskId" class="tt-hint">{{ blocker.treeName }}：{{ blocker.taskTitle }}</p>
              </template>
              <template v-else>
                <p class="tt-hint">文档可能已删除，或笔记本暂未打开。可刷新文档，或替换节点并保留连线。</p>
                <button v-if="tree?.missingDocuments?.some(d => d.id === member!.docId && d.canReplace)" class="tt-btn" @click="openPicker(member.docId)">替换文档</button>
              </template>
              <h3 v-if="incoming.length">前置</h3>
              <button v-for="item in incoming" :key="edgeId(item)" class="tt-relation" @click="decisionView ? open(item.source === selected ? item.target : item.source) : selectEdge(edgeId(item))">
                <span>{{ titleOf(item.source) }}</span><small>{{ kindLabel(item.kind) }}</small>
              </button>
              <details class="tt-inline-editor" v-if="!decisionView && tree && tree.nodes.length > 1">
                <summary>添加后续依赖</summary>
                <label class="tt-field">后续任务
                  <select v-model="dependencyTarget">
                    <option value="">选择任务</option>
                    <option v-for="node in tree.nodes.filter(node => node.docId !== selected)" :key="node.docId" :value="node.docId">{{ titleOf(node.docId) }}</option>
                  </select>
                </label>
                <label class="tt-field">依赖类型<select v-model="dependencyKind"><option value="soft">软依赖</option><option value="hard">硬依赖</option></select></label>
                <button class="tt-btn" :disabled="!dependencyTarget || busy" @click="connect({ source: member.docId, target: dependencyTarget, sourceHandle: null, targetHandle: null }, dependencyKind); dependencyTarget = ''">添加依赖</button>
              </details>
              <h3 v-if="outgoing.length">后续</h3>
              <button v-for="item in outgoing" :key="edgeId(item)" class="tt-relation" @click="decisionView ? open(item.source === selected ? item.target : item.source) : selectEdge(edgeId(item))">
                <span>{{ titleOf(item.target) }}</span><small>{{ kindLabel(item.kind) }}</small>
              </button>
              <h3 v-if="memberships.length > 1 || allScope">所属任务树</h3>
              <button v-for="item in (memberships.length > 1 || allScope ? memberships : [])" :key="item.id" class="tt-relation"
                @click="selectMembership(item.id)">{{ item.name }}</button>
              <template v-if="!decisionView">
                <button class="tt-btn tt-danger tt-remove" :disabled="inheritedMember || !doc" @click="openDialog('remove-node')">从这张树移除</button>
                <p v-if="inheritedMember" class="tt-hint">此节点由上级自动纳入，暂不支持单独移出；任务属性和依赖均保留。</p>
              </template>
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
        <h2 id="tt-dialog-heading">{{ mode === 'maintenance' ? '初始化或维护 V3 数据库' : mode === 'matrix-help' ? '如何读图' : mode === 'tree' ? '新建任务树' : mode === 'rename' ? '重命名任务树' :
          mode === 'remove-node' ? '移除任务节点' : mode === 'delete-tree' ? '删除任务树' :
          mode === 'add-request' ? '选择任务树' : replacement ? '替换文档' : '添加文档' }}</h2>
        <button class="tt-btn tt-icon-btn" aria-label="关闭" :disabled="busy" @click="closeDialog()">×</button>
      </header>
      <p v-if="mode === 'pick' && replacement" class="tt-hint">索引未确认不代表原笔记已删除。选择后将替换当前树中的手动依赖，并把新文档显式加入本树。旧任务行及其自定义属性保留，不复制状态，也不会删除旧笔记。原文档 ID：{{ replacement }}</p>
      <p v-if="dialogError" role="alert" class="tt-alert">{{ dialogError }}</p>
      <section v-if="mode === 'maintenance'" class="tt-matrix-help">
        <p>先在所有设备停用旧插件，完成同步、核对数据并暂停同步。旧客户端仍可能覆盖任务。请仅在一台设备执行，验证后再逐台同步并升级。</p>
        <p>此操作会创建或升级数据库，处理已迁移的旧文件。计算库缺失时将创建默认视图，原定制视图需从备份恢复。此入口也可为已升级的 V3 整理数据库：依次显示任务树、任务总库、任务计算库、依赖库。旧总库的计算列和历史视图不再更新；请在计算库查看最新结果。旧版状态原样保留，请核对组合任务。</p>
        <p>请在工作台或任务总库编辑任务。计算库仅供查看，其中的修改会被刷新覆盖。</p>
        <label v-if="state.ready && state.error.includes('任务计算库未更新')"><input type="checkbox" v-model="replaceCalculation" />
          计算库已损坏且无法修复，另建计算库并保留旧库。新库使用默认视图。</label>
        <label><input type="checkbox" v-model="verifiedBackup" /> 我已停用旧版、核对同步并验证完整工作空间备份可恢复，或这是全新空白工作空间。</label>
        <button class="tt-btn tt-primary" :disabled="busy || !verifiedBackup"
          @click="run(async () => { await model.initializeNewWorkspace(replaceCalculation); closeDialog() }, true)">确认并执行</button>
      </section>
      <section v-else-if="mode === 'matrix-help'" class="tt-matrix-help">
        <p><b>↑ 越高越重要</b> · {{ DECISION.importanceBoundary }} 分及以上在上半区，未评级单列在下方。</p>
        <p><b>→ 越右越紧迫</b> · 距截止不超过 {{ DECISION.urgencyBoundaryHours }} 小时（含逾期）在右半区，无截止单列在左侧。</p>
        <p>「原始」看自己填的值。「建议」先继承有效上级的人工评级、截止，再沿硬依赖择优。软依赖只提醒；建议不写入原生清单，也不改变阻塞状态。</p>
        <a class="tt-link" href="https://github.com/xfzz7/siyuan-tasktree/blob/f5e412dc463335b47bf530a7be58bbcb773c71f3/docs/v1.2-decision-matrix.md" target="_blank" rel="noopener noreferrer">详细规则与示例 ↗</a>
      </section>
      <form v-else-if="mode === 'tree' || mode === 'rename'" @submit.prevent="saveTree">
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
        <p>退出最后一棵树会删除总库中的任务记录（含状态等字段），不会删除思源文档。自动子任务重新纳入时会使用默认状态。</p>
        <button class="tt-btn tt-danger" :disabled="busy" @click="confirmRemoval">确认{{ mode === 'delete-tree' ? '删除' : '移除' }}</button>
      </template>
    </dialog>
  </section>
</template>
