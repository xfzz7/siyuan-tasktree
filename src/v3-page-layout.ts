import { readDatabase, transaction } from './av'
import type { DatabaseRef, Operation } from './av'
import { verifySchema } from './av-schema'
import type { Schema } from './av-schema'
import { request } from './siyuan'

type Block = { id: string; type: string; content?: string; markdown?: string; subType?: string }
type Role = 'trees' | 'tasks' | 'calculation' | 'edges'
const roles: Role[] = ['trees', 'tasks', 'calculation', 'edges']
const titles: Record<Role, string[]> = {
  trees: ['任务树', '任务树库'],
  tasks: ['任务总库'],
  calculation: ['任务计算库'],
  edges: ['前置依赖', '依赖库'],
}
const idPattern = /^\d{14}-[a-z0-9]{7}$/
const isHeading = (block?: Block) => block?.type === 'h' || block?.type === 'NodeHeading'
const isAV = (block?: Block) => block?.type === 'av' || block?.type === 'NodeAttributeView'
const plain = (block?: Block) => (block?.content || block?.markdown || '').replace(/^#{1,6}\s+/, '').replaceAll('**', '').trim()
const same = <T>(left: T[], right: T[]) => left.length === right.length && left.every((value, index) => value === right[index])

const masterHelp = '在这里修改人工状态和属性。原有计算列和旧看板已停止更新，请在任务计算库查看有效归属和看板，计算库中的编辑会被覆盖。'
const masterHelpLegacy = '在这里修改人工状态和属性。旧计算列和旧「执行看板／下一步行动／任务计划」视图如仍保留，只供历史参考，不再更新。请在任务计算库查看最新计算结果。'
const masterHelpClean = '在这里修改人工状态和属性。实际归属、执行判断和看板请查看下方任务计算库；计算结果会自动更新。'
const oldMasterHelp = [
  masterHelp.replace('任务计算库', '**任务计算库**'),
  '修改**状态**，或按**所属任务树**筛选任务。',
  '在这里更新**状态**，按**所属任务树**筛选任务。要添加或移除任务，请打开 TaskTree 工作台。',
  '在这里改**状态**或**显式归属**。按**有效归属**和**状态**筛选任务。',
]
const edgeFooters = [
  '文档层级变动后，请刷新工作台。依赖身份由任务树和两端文档 ID 确定。',
  '文档层级变动后，刷新 TaskTree 工作台即可更新所属任务树和父子组成关系。',
]
const companion = (block: Block | undefined, role: Role) => {
  if (!block) return false
  if (role === 'edges') return block.type === 'p'
    ? plain(block) === '按任务树筛选，查看前置状态。硬依赖完成后再推进后续任务，软依赖仅作提醒。'
    : ['l', 'NodeList'].includes(block.type) &&
      [plain(block), plain({ ...block, content: '' }).replace(/^[-*]\s+/, '')].some(value => value.startsWith('按任务树筛选，查看前置状态。'))
  if (block.type !== 'p') return false
  if (role === 'trees') return [
    '可在下方新建或重命名任务树。添加或移除任务请在TaskTree 工作台操作。',
    '在这里新建或重命名任务树。一篇任务文档可以加入多棵树。',
  ].includes(plain(block).replace(/\s+(?=TaskTree 工作台)/, '').replace(/(?<=工作台)\s+/, ''))
  if (role === 'tasks') return [masterHelpLegacy, masterHelpClean, ...oldMasterHelp.map(copy => copy.replaceAll('**', ''))].includes(plain(block))
  return false
}

export function planPageLayout(children: Block[], refs: Record<Role, DatabaseRef>, docID: string) {
  const ids = children.map(block => block.id)
  const carriers = roles.map(role => refs[role].blockID)
  if (new Set(ids).size !== ids.length || new Set(carriers).size !== roles.length ||
    carriers.some(id => !isAV(children.find(block => block.id === id)))) {
    throw new Error('无法确认四张 TaskTree 数据库均为数据库页面的同级原生块；原样保留，请检查页面和同步状态。')
  }
  if (same(ids.filter(id => carriers.includes(id)), carriers)) return { operations: [], expected: ids, headingChecks: [] }

  const groups = roles.map(role => {
    const position = ids.indexOf(refs[role].blockID)
    const previous = children[position - 1]
    let start = position
    if (companion(previous, role) && isHeading(children[position - 2]) &&
      titles[role].includes(plain(children[position - 2]))) start -= 2
    else if (isHeading(previous) && titles[role].includes(plain(previous))) start--
    const footer = role === 'edges' && children[position + 1]?.type === 'p' && edgeFooters.includes(plain(children[position + 1]))
    return children.slice(start, position + (footer ? 2 : 1))
  })
  const members = new Set(groups.flat().map(block => block.id))
  if (members.size !== groups.flat().length) throw new Error('数据库页面章节重叠，已停止自动调整。')
  const starts = new Set(groups.map(group => group[0].id))
  let cursor = 0
  const ordered = children.flatMap(block => starts.has(block.id) ? groups[cursor++] : members.has(block.id) ? [] : [block])
  // Keep semantic heading scopes, not just direct siblings. Managed AVs
  // may move under another managed heading (e.g. the legacy appended calc
  // carrier), but must never silently enter or leave a user-owned section.
  const headingOwners = (blocks: Block[]) => {
    const outline: { id: string; level: number }[] = []
    const owners = new Map<string, string[]>()
    for (const block of blocks) {
      const heading = isHeading(block)
      const level = heading ? Number(block.subType?.match(/^h([1-6])$/)?.[1] ||
        block.markdown?.match(/^#{1,6}(?=\s)/)?.[0].length) : 7
      if (!level) throw new Error('无法确认数据库页面的标题层级；已原样保留，请手动调整排列。')
      while (outline.length && outline[outline.length - 1].level >= level) outline.pop()
      const parentHeadings = members.has(block.id) ? outline.filter(parent => !members.has(parent.id)) : outline
      owners.set(block.id, parentHeadings.map(parent => parent.id))
      if (heading) outline.push({ id: block.id, level })
    }
    return owners
  }
  const oldOwners = headingOwners(children)
  if ([...headingOwners(ordered)].some(([id, owner]) => !same(oldOwners.get(id)!, owner))) {
    throw new Error('数据库页面含自定义章节；移动数据库会改变用户内容所属的标题章节，已原样保留，请手动调整排列。')
  }
  const expected = ordered.map(block => block.id)
  // Move only participating blocks. Unrecognized content is kept in place
  // relative to other user blocks and never appears as a source operation.
  const current = ids.slice()
  const operations: Operation[] = []
  const headingChecks = new Set<string>()
  for (let index = 0; index < ordered.length; index++) {
    const block = ordered[index]
    if (!members.has(block.id)) continue
    const previousID = ordered[index - 1]?.id
    const from = current.indexOf(block.id)
    if (current[from - 1] === previousID) continue
    // In SiYuan a folded heading moves its descendants or redirects an anchor
    // to its last descendant. Check both cases before sending any transaction.
    if (isHeading(block)) headingChecks.add(block.id)
    if (isHeading(ordered[index - 1])) headingChecks.add(previousID!)
    current.splice(from, 1)
    current.splice(previousID ? current.indexOf(previousID) + 1 : 0, 0, block.id)
    operations.push({ action: 'move', id: block.id, parentID: docID, ...(previousID ? { previousID } : {}) })
  }
  if (!same(current, expected)) throw new Error('无法安全调整数据库页面块顺序。')
  return { operations, expected, headingChecks: [...headingChecks] }
}

async function readChildren(docID: string) {
  const result = await request<Block[]>('block/getChildBlocks', { id: docID })
  if (!Array.isArray(result) || result.some(block => !block || !idPattern.test(block.id) || typeof block.type !== 'string')) {
    throw new Error('无法确认数据库页面当前的块顺序，已停止调整。')
  }
  return result
}

export async function maintainPageLayout(schema: Schema): Promise<void> {
  const { docID, trees, tasks, calculation, edges } = schema
  if (!calculation) throw new Error('任务计算库尚未就绪。')
  const refs = { trees, tasks, calculation, edges }
  const children = await readChildren(docID)
  const { operations, expected, headingChecks } = planPageLayout(children, refs, docID)
  const verifyCarriers = async () => {
    for (const role of roles) {
      const database = await readDatabase(refs[role])
      if (database.id !== refs[role].avID) throw new Error('数据库载体与原生数据库 ID 不匹配，已停止调整。')
    }
  }
  await verifyCarriers()
  for (const id of headingChecks) {
    const attrs = await request<Record<string, string>>('attr/getBlockAttrs', { id })
    if (!attrs || attrs.fold === '1' || attrs.fold === 'true') throw new Error('数据库页面含折叠标题，未自动移动。请展开标题后重试。')
  }
  const masterIndex = children.findIndex(block => block.id === tasks.blockID)
  const help = children[masterIndex - 1]
  const helpHeading = children[masterIndex - 2]
  const nextHelp = schema.sourceProfile === 'clean' ? masterHelpClean : masterHelpLegacy
  if (isHeading(helpHeading) && titles.tasks.includes(plain(helpHeading)) && help?.type === 'p' &&
    (help.markdown === masterHelp || oldMasterHelp.includes(help.markdown ?? ''))) {
    const { kramdown } = await request<{ kramdown: string }>('block/getBlockKramdown', { id: help.id })
    if (/\n\{: id="[0-9a-z-]+" updated="[0-9]+"\}$/.test(kramdown)) {
      operations.push({ action: 'update', id: help.id,
        data: `<div class="p" data-type="NodeParagraph" data-node-id="${help.id}"><div contenteditable="true" spellcheck="false">${nextHelp}</div><div class="protyle-attr" contenteditable="false"></div></div>` })
    }
  }
  if (!operations.length) return
  await verifySchema(schema)
  if (JSON.stringify(await readChildren(docID)) !== JSON.stringify(children)) throw new Error('数据库页面在调整前发生变化，已保留当前内容，请检查后重试。')
  await transaction(operations)
  const after = await readChildren(docID)
  if (!same(after.map(block => block.id), expected) ||
    (operations.some(op => op.action === 'update') && plain(after.find(block => block.id === help.id)) !== nextHelp)) {
    throw new Error('数据库页面调整回读失败，请检查当前页面后重试；不会重建数据库。')
  }
  await verifyCarriers()
}
