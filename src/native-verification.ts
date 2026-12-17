import type { Cell, Operation, Row } from './av'

function equivalent(expected: Cell, actual?: Cell) {
  if (expected.type === 'relation') {
    const ids = new Set(actual?.relation?.blockIDs ?? [])
    const wanted = expected.relation!.blockIDs
    return ids.size === wanted.length && wanted.every(id => ids.has(id))
  }
  if (expected.type === 'text') return (actual?.text?.content ?? '') === expected.text?.content
  if (expected.type === 'checkbox') return !!actual?.checkbox?.checked === expected.checkbox?.checked
  if (expected.type === 'select') return actual?.mSelect?.[0]?.content === expected.mSelect?.[0]?.content
  if (expected.type === 'block') return actual?.block?.content === expected.block?.content
  return false
}

/** Validate the write set, not unrelated view metadata or generated cell IDs. */
export function verifyOperations(operations: Operation[], tables: Map<string, Map<string, Row>>) {
  for (const op of operations) {
    const table = tables.get(String(op.avID))
    if (!table) throw new Error('无法确认写入目标数据库。')
    let ok = false
    if (op.action === 'insertAttrViewBlock') {
      ok = (op.srcs as { itemID: string }[]).every(item => table.has(item.itemID))
    } else if (op.action === 'removeAttrViewBlock') {
      ok = (op.srcIDs as string[]).every(id => !table.has(id))
    } else if (op.action === 'updateAttrViewCell') {
      const row = table.get(String(op.rowID))
      ok = !!row && equivalent(op.data as Cell, row.cells.get(String(op.keyID)))
    }
    if (!ok) throw new Error('原生数据库未完整应用修改或发生并发编辑。请刷新核对后重试。')
  }
}
