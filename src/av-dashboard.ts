import { nodeID, primary, readDatabase, transaction } from './av'
import type { DatabaseRef, Operation } from './av'
import type { Schema } from './av-schema'
import { request } from './siyuan'

export const dashboardTitle = 'TaskTree 数据库'
export const membershipLabel = '所属任务树'
const oldStarterText = [
  '任务状态和显式归属在任务总库编辑。依赖库保存手动依赖和父子覆盖。有效归属、有效边由 TaskTree 刷新。',
  '可以按任务树和状态筛选任务，并在依赖库查看硬依赖和前置状态。',
]
const originalText = [
  '在任务总库更新状态，在 TaskTree 工作台添加或移除任务。',
  oldStarterText[1],
]
export const originalDashboard = originalText.join('\n\n')

interface ChildBlock {
  id: string
  type: string
  markdown?: string
}

type CopyPart = string | { strong: string }
const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const strong = (value: string) => ({ strong: value })
const taskHelp = ['修改', strong('状态'), '，或按', strong(membershipLabel), '筛选任务。']
const treeHelp = ['可在下方新建或重命名任务树。添加或移除任务请在', strong('TaskTree 工作台'), '操作。']
const dependencyHelp = [
  ['按', strong('任务树'), '筛选，查看', strong('前置状态'), '。'],
  [strong('硬依赖'), '未完成前，工作台会阻止后续任务开始或完成。'],
  [strong('软依赖'), '未完成时，工作台会提示，后续任务仍可推进。'],
]
const dashboardFooter = '文档层级变动后，刷新 TaskTree 工作台即可更新所属任务树和自动父子依赖。'
const blockAttrs = '<div class="protyle-attr" contenteditable="false"></div>'

function blockDOM(id: string, parts: CopyPart[], heading = false) {
  const text = parts.map(part => typeof part === 'string' ? escape(part) :
    `<span data-type="strong">${escape(part.strong)}</span>`).join('')
  const attrs = heading ? 'class="h2" data-type="NodeHeading" data-subtype="h2"' : 'class="p" data-type="NodeParagraph"'
  return `<div ${attrs} data-node-id="${id}"><div contenteditable="true" spellcheck="false">${text}</div>${blockAttrs}</div>`
}

function dashboardTip(id: string) {
  const paragraph = blockDOM(nodeID(), ['同一篇任务文档可以加入多棵树。在任意一棵树里更新状态，其他树也会显示同一状态。'])
  return `<div class="callout" data-type="NodeCallout" data-subtype="TIP" data-node-id="${id}">
    <div class="callout-info" contenteditable="false"><span class="callout-icon">💡</span><span class="callout-title" contenteditable="true" spellcheck="false">任务状态跨树共享</span></div>
    <div class="callout-content">${paragraph}</div>${blockAttrs}</div>`
}

function dependencyList(id: string) {
  const items = dependencyHelp.map(parts =>
    `<div class="li" data-type="NodeListItem" data-subtype="u" data-marker="-" data-node-id="${nodeID()}"><div class="protyle-action" draggable="true"><svg><use xlink:href="#iconDot"></use></svg></div>${blockDOM(nodeID(), parts)}${blockAttrs}</div>`,
  ).join('')
  return `<div class="list" data-type="NodeList" data-subtype="u" data-node-id="${id}">${items}${blockAttrs}</div>`
}

async function hasDefaultAttrs(block: ChildBlock) {
  const { kramdown } = await request<{ kramdown: string }>('block/getBlockKramdown', { id: block.id })
  return /\n\{: id="[0-9a-z-]+" updated="[0-9]+"\}$/.test(kramdown)
}

async function upgradeDashboardCopy(children: ChildBlock[], schema: Schema) {
  const { tasks, trees, edges } = schema
  const byDatabase = (id: string, offset: number) => {
    const index = children.findIndex(block => block.id === id)
    return index < 0 ? undefined : children[index + offset]
  }
  const candidates = [
    { block: children[0], shipped: ['在思源里更新任务进度，按任务树查看归属和前置关系。'], render: dashboardTip },
    {
      block: byDatabase(tasks.blockID, -1),
      shipped: [
        '在这里更新**状态**，按**所属任务树**筛选任务。要添加或移除任务，请打开 TaskTree 工作台。',
        '在这里改**状态**或**显式归属**。按**有效归属**和**状态**筛选任务。',
      ],
      render: (id: string) => blockDOM(id, taskHelp),
    },
    {
      block: byDatabase(trees.blockID, -1),
      shipped: ['在这里新建或重命名任务树。一篇任务文档可以加入多棵树。'],
      render: (id: string) => blockDOM(id, treeHelp),
    },
    {
      block: byDatabase(edges.blockID, -1),
      shipped: ['按**任务树**筛选，查看**前置状态**。硬依赖完成后再推进后续任务，软依赖仅作提醒。'],
      render: dependencyList,
    },
    {
      block: byDatabase(edges.blockID, 1),
      shipped: [
        '任务状态和前置依赖可在思源里编辑。所属任务树和有效边由 TaskTree 更新。',
        '停用插件后仍可编辑这三张表。有效归属和有效边会在 TaskTree 下次刷新时更新。',
      ],
      render: (id: string) => blockDOM(id, [dashboardFooter]),
    },
  ]
  const operations: Operation[] = []
  for (const { block, shipped, render } of candidates) {
    if (block?.type === 'p' && shipped.includes(block.markdown ?? '') && await hasDefaultAttrs(block)) {
      operations.push({ action: 'update', id: block.id, data: render(block.id) })
    }
  }
  await transaction(operations)
}

async function formatView(ref: DatabaseRef, name: string, primaryLabel: string, primaryWidth: number, widths: Record<string, number>, hidden?: string) {
  const database = await readDatabase(ref)
  const [view] = database.views
  if (database.views.length !== 1 || !view?.table || !['表格', 'Table'].includes(view.name) ||
    view.table.columns.length !== database.keyValues.length ||
    view.table.columns.some((col, index) => col.id !== database.keyValues[index]?.key.id ||
      col.width || col.hidden || col.pin || col.wrap || col.align) ||
    view.pageSize !== 50 || view.hideAttrViewName || view.sorts?.length || view.group ||
    view.filters?.some(filter => filter.column || filter.filters?.length) ||
    view.conditionalColors?.length) return []

  const main = primary(database).key
  const scoped = { ...ref, viewID: view.id }
  const operations: Operation[] = [
    { action: 'setAttrViewViewName', ...ref, id: view.id, data: name },
    { action: 'hideAttrViewName', ...scoped, data: true },
    { action: 'setAttrViewPageSize', ...scoped, data: 10 },
    { action: 'setAttrViewColsWidth', ...scoped, data: Object.fromEntries(
      Object.entries({ [main.id]: primaryWidth, ...widths }).map(([id, width]) => [id, width + 'px']),
    ) },
  ]
  if (['主键', 'Primary Key'].includes(main.name)) {
    operations.push({ action: 'updateAttrViewCol', ...ref, id: main.id, name: primaryLabel, type: 'block' })
  }
  if (hidden) operations.push({ action: 'setAttrViewColHidden', ...scoped, id: hidden, data: true })
  return operations
}

export async function simplifyTaskMembershipView(tasks: Schema['tasks']) {
  const database = await readDatabase(tasks)
  const source = database.keyValues.find(field => field.key.id === tasks.explicit)?.key
  const membership = database.keyValues.find(field => field.key.id === tasks.effective)?.key
  if (!source || !membership) return
  const operations: Operation[] = []
  if (membership.name !== membershipLabel) {
    operations.push({ action: 'updateAttrViewCol', ...tasks, id: membership.id, name: membershipLabel, type: 'relation' })
  }
  if (source.attributePanelVisibility !== 'hide') {
    operations.push({ action: 'setAttrViewColAttributePanelVisibility', ...tasks, id: source.id, data: 'hide' })
  }
  const viewIDs = database.views.filter(view => view.table
    ? view.table.columns.some(column => column.id === source.id && !column.hidden)
    : source.attributePanelVisibility !== 'hide').map(view => view.id)
  if (viewIDs.length) operations.push({ action: 'setAttrViewColHidden', ...tasks, viewIDs, id: source.id, data: true })
  await transaction(operations)
}

async function setDashboardIcon(docID: string, plugin: string) {
  const filename = `${plugin}.png`
  const existing = await fetch(`/emojis/${filename}`, { method: 'HEAD', signal: AbortSignal.timeout(15000) })
  if (!existing.ok) {
    const image = await fetch(`/plugins/${plugin}/icon.png`, { signal: AbortSignal.timeout(15000) })
    if (!image.ok) throw new Error(`TaskTree 图标读取失败（HTTP ${image.status}）。`)
    const body = new FormData()
    body.set('path', `/data/emojis/${filename}`)
    body.set('isDir', 'false')
    body.set('file', await image.blob(), filename)
    await request('file/putFile', body)
  }
  await request('attr/setBlockAttrs', { id: docID, attrs: { icon: filename } })
}

export async function formatDashboard(schema: Schema, plugin: string) {
  const { docID, tasks, trees, edges } = schema
  const [attrs, children] = await Promise.all([
    request<Record<string, string>>('attr/getBlockAttrs', { id: docID }),
    request<ChildBlock[]>('block/getChildBlocks', { id: docID }),
  ])
  if (attrs.title !== dashboardTitle) return
  if (!attrs.icon) {
    await setDashboardIcon(docID, plugin).catch(error => {
      console.warn('TaskTree 无法设置数据库文档图标。', error)
    })
  }
  const [intro, help, treeBlock, taskBlock, edgeBlock, ...tail] = children ?? []
  if (intro?.type !== 'p' || ![originalText[0], oldStarterText[0]].some(text => intro.markdown === text) ||
    help?.type !== 'p' || help.markdown !== originalText[1] ||
    treeBlock?.id !== trees.blockID || taskBlock?.id !== tasks.blockID || edgeBlock?.id !== edges.blockID ||
    tail.some(block => block.type !== 'p' || block.markdown)) {
    await upgradeDashboardCopy(children ?? [], schema)
    return
  }

  // Avoid replacing or moving authored blocks. Only the shipped starter text qualifies.
  if (!await hasDefaultAttrs(intro) || !await hasDefaultAttrs(help)) return

  const operations: Operation[] = []
  function addAfter(previousID: string, render: (id: string) => string) {
    const id = nodeID()
    operations.push({ action: 'insert', id, parentID: docID, previousID, data: render(id) })
    return id
  }

  operations.push({ action: 'update', id: intro.id, data: dashboardTip(intro.id) })
  addAfter(intro.id, id => blockDOM(id, ['任务总库'], true))
  operations.push({
    action: 'update', id: help.id,
    data: blockDOM(help.id, taskHelp),
  })
  operations.push({ action: 'move', id: tasks.blockID, parentID: docID, previousID: help.id })

  const treeHeading = addAfter(tasks.blockID, id => blockDOM(id, ['任务树'], true))
  addAfter(treeHeading, id => blockDOM(id, treeHelp))

  const edgeHeading = addAfter(trees.blockID, id => blockDOM(id, ['前置依赖'], true))
  addAfter(edgeHeading, dependencyList)
  addAfter(edges.blockID, id => blockDOM(id, [dashboardFooter]))

  const presentations = await Promise.all([
    formatView(tasks, '任务清单', '任务', 252, { [tasks.status]: 116, [tasks.effective]: 226 }, tasks.document),
    formatView(trees, '树清单', '任务树', 320, {}, trees.legacyID),
    formatView(edges, '依赖清单', '依赖', 112, {
      [edges.tree]: 190, [edges.source]: 170, [edges.target]: 170, [edges.kind]: 104,
      [edges.origin]: 106, [edges.effective]: 126, [edges.status]: 115,
    }),
  ])
  await transaction([...operations, ...presentations.flat()])
}
