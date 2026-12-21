import { checkboxCell, insertRows, nodeID, primary, removeRows, rows, selectCell, textCell, updateCell } from './av'
import type { Cell, Database, DatabaseRef, Operation, Row } from './av'
import { statusOptions, taskFieldSpecs } from './av-schema'
import { attributeCell } from './task-attributes'
import { boardStatus, urgency } from './execution'
import { projectDecisionInputs } from './decision-projection'
import { inheritDecisionAttributes } from './decision-inheritance'
import { calculateDecisions } from './decision'
import type { aggregateTasks, TaskDocument, TaskTree } from './graph'

const { board, ...taskFields } = taskFieldSpecs
export const calcSpecs = {
  board,
  link: { name: '打开原笔记', type: 'url' },
  status: { name: '最终状态', type: 'select', options: Object.values(statusOptions) },
  effective: { name: '所属任务树', type: 'mSelect' },
  ...taskFields,
  priority: { name: '决策重要性', type: 'number' },
  urgent: { name: '紧急或逾期', type: 'checkbox' },
  manual: { name: '源状态', type: 'select', options: Object.values(statusOptions) },
  explicit: { name: '显式归属', type: 'text' },
  document: { name: '原笔记 ID', type: 'text' },
} as const
export type CalcFields = Record<keyof typeof calcSpecs, string>

export function assertIsolated(db: Database) {
  const { automations } = db as Database & { automations?: { rules?: unknown[] } }
  // Removal checks block values across all columns, including malformed cells.
  const bound = db.keyValues.some(({ key, values }) => values?.some(cell => key.type === 'block'
    ? !cell.blockID || cell.isDetached !== true || !cell.block || cell.block.id
    : cell.block || cell.relation))
  if (bound || (automations?.rules != null && (!Array.isArray(automations.rules) || automations.rules.length)) ||
    db.keyValues.some(({ key }) => key.relation || key.type === 'relation' || key.type === 'rollup') ||
    db.keyValues.filter(({ key }) => key.type === 'block').length !== 1) {
    throw new Error('任务计算库存在绑定、关联或自动化风险，已停止更新。请检查原生数据库。')
  }
}

// Compare business values only. SiYuan fills cell IDs, timestamps, formatting
// and option colors; a missing cell represents the field's empty value.
function equal(wanted: Cell, actual?: Cell) {
  switch (wanted.type) {
    case 'text': return wanted.text!.content === (actual?.text?.content ?? '')
    case 'url': return wanted.url!.content === actual?.url?.content
    case 'checkbox': return wanted.checkbox!.checked === !!actual?.checkbox?.checked
    case 'number': return wanted.number!.isNotEmpty === !!actual?.number?.isNotEmpty &&
      (!wanted.number!.isNotEmpty || wanted.number!.content === actual?.number?.content)
    case 'date': {
      const date = wanted.date!, value = actual?.date
      if (!date.isNotEmpty) return !value?.isNotEmpty
      return value?.isNotEmpty && date.content === value.content && date.isNotTime === !!value.isNotTime &&
        date.hasEndDate === !!value.hasEndDate && (!date.hasEndDate || (value.isNotEmpty2 && value.content2 === date.content2))
    }
    case 'select':
    case 'mSelect': {
      const values = new Set(actual?.mSelect?.map(item => item.content))
      return wanted.mSelect!.length === values.size && wanted.mSelect!.every(item => values.has(item.content))
    }
    default: throw new Error('未识别的计算字段类型。')
  }
}

const executionNames = { executable: '可执行', blocked: '被阻塞', 'not-applicable': '不适用' }
const urgencyNames = { overdue: '逾期', urgent: '紧急', approaching: '临近', later: '暂不紧急' }
function option(field: 'board' | 'execution' | 'urgency', name?: string): Cell {
  const choice = calcSpecs[field].options.find(item => item.name === name)
  return choice ? selectCell(choice) : { type: 'select', mSelect: [] }
}

/** The caller provides a complete, expanded graph and manual document states.
 * No member, dependency, document or view operation belongs in this plan. */
export function planCalculation({ avID, blockID, fields }: DatabaseRef & { fields: CalcFields }, db: Database,
  trees: TaskTree[], docs: Record<string, TaskDocument>, aggregates: ReturnType<typeof aggregateTasks>, now = Date.now(), incompleteIndex = false) {
  assertIsolated(db)
  const ref = { avID, blockID }
  const primaryID = primary(db).key.id
  for (const [field, spec] of Object.entries(calcSpecs)) {
    if (!db.keyValues.some(({ key }) => key.id === fields[field as keyof CalcFields] && key.type === spec.type)) {
      throw new Error('计算库字段缺失或类型已更改，请检查后重建。')
    }
  }
  const membership = new Map<string, { explicit: string[]; effective: string[] }>()
  const names = new Set<string>(), duplicates = new Set<string>()
  for (const tree of trees) {
    if (names.has(tree.name)) duplicates.add(tree.name)
    names.add(tree.name)
  }
  for (const tree of trees) {
    const label = duplicates.has(tree.name) ? tree.name + ' · ' + tree.id : tree.name
    for (const { docId, automatic } of tree.nodes) {
      if (incompleteIndex && docs[docId]?.missing) continue
      if (!docs[docId] || docs[docId].missing || !aggregates[docId]) throw new Error('任务文档不完整，已暂停更新计算库。')
      const member = membership.get(docId) ?? { explicit: [], effective: [] }
      member.effective.push(label)
      if (!automatic) member.explicit.push(label)
      membership.set(docId, member)
    }
  }
  const byDoc = new Map<string, Row>()
  const obsolete: string[] = []
  const managed = new Set([primaryID, ...Object.keys(calcSpecs).map(name => fields[name as keyof CalcFields])])
  for (const row of rows(db).values()) {
    const id = row.cells.get(fields.document)?.text?.content
    if (!id || !membership.has(id) || byDoc.has(id)) {
      if (incompleteIndex) continue // unseen descendants are not evidence of departure
      // Removing a native row deletes every cell, including fields we cannot
      // regenerate. Treat even an opaque custom cell as user-owned; an extra
      // column or custom view by itself does not prevent cleanup.
      if ([...row.cells.keys()].some(key => !managed.has(key))) {
        throw new Error('计算库待移除行含有自定义单元格，已保留原行。请先检查和转移自定义数据。')
      }
      obsolete.push(row.id)
    } else byDoc.set(id, row)
  }

  const { tasks, execution, composition, effective } = projectDecisionInputs(trees, trees, docs)
  let scores: ReturnType<typeof calculateDecisions> | undefined
  try {
    scores = calculateDecisions(tasks, effective, inheritDecisionAttributes(tasks, composition))
  } catch (error) {
    // A cross-tree cycle invalidates decision scores, while blockers and
    // execution status are still meaningful.
    if (!(error instanceof Error && error.message.includes('循环'))) throw error
  }
  const operations: Operation[] = []
  for (const [id, member] of membership) {
    const doc = docs[id]
    const attr = doc.attributes
    const aggregate = aggregates[id]
    const status = doc.status === 'archived' && aggregate.status === 'done' ? 'archived' : aggregate.status
    const result = execution[id].global
    const due = attr?.due
    const level = urgency(due && { timestamp: due.end ?? due.timestamp, hasTime: due.hasTime }, now)
    const score = scores?.get(id)?.importance
    const values: Record<keyof CalcFields, Cell> = {
      document: textCell(id),
      link: { type: 'url', url: { content: 'siyuan://blocks/' + id } },
      manual: selectCell(statusOptions[doc.status]),
      status: selectCell(statusOptions[status]),
      explicit: textCell(member.explicit.sort().join('；')),
      effective: { type: 'mSelect', mSelect: member.effective.sort().map(content => ({ content, color: '3' })) },
      importance: attributeCell('importance', attr?.importance),
      scheduled: attributeCell('scheduled', attr?.scheduled),
      due: attributeCell('due', due),
      duration: attributeCell('duration', attr?.duration),
      priority: { type: 'number', number: { isNotEmpty: score !== undefined, content: score ?? 0 } },
      execution: option('execution', executionNames[result.status]),
      board: option('board', boardStatus(status, result.status)),
      blockers: textCell(result.blockers.map(item => item.treeName + '：' + item.taskTitle).sort().join('；')),
      urgency: option('urgency', level === 'unset' ? undefined : urgencyNames[level]),
      urgent: checkboxCell(level === 'overdue' || level === 'urgent'),
      composite: checkboxCell(aggregate.composite),
    }
    let row = byDoc.get(id)
    if (!row) {
      const itemID = nodeID()
      row = { id: itemID, cells: new Map() }
      operations.push(insertRows(ref, [{ itemID, id: itemID, content: doc.title, isDetached: true }]))
    } else if (row.cells.get(primaryID)?.block?.content !== doc.title) {
      operations.push(updateCell(ref, row, primaryID, { type: 'block', isDetached: true, block: { content: doc.title } }))
    }
    for (const [key, value] of Object.entries(values)) {
      const field = fields[key as keyof CalcFields]
      if (!equal(value, row.cells.get(field))) operations.push(updateCell(ref, row, field, value))
    }
  }
  if (obsolete.length) operations.push(removeRows(ref, obsolete))
  return operations
}
