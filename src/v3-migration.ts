import { appendDatabaseBlock, nodeID, primary, readDatabase, rows, setupDatabase, textCell, transaction, updateCell } from './av'
import type { Database } from './av'
import { checkpoint, parseSchema, verifySchema } from './av-schema'
import type { Schema } from './av-schema'
import { assertIsolated, calcSpecs } from './calculation'
import type { CalcFields } from './calculation'
import { initializeDefaultViews } from './native-views'
import { readDirectory, request } from './siyuan'

type Calculation = NonNullable<Schema['calculation']>
const treeLabel = '任务树 ID（TaskTree）'
const columns = (calc: Calculation) => Object.entries(calcSpecs).map(([key, spec]) =>
  ({ ...spec, id: calc.fields[key as keyof CalcFields] }))

async function sources(schema: Schema) {
  const [trees, tasks, edges] = await Promise.all([schema.trees, schema.tasks, schema.edges].map(readDatabase))
  for (const db of [trees, tasks, edges]) {
    if (db.keyValues.some(field => field.key.relation?.avID === schema.calculation!.avID)) {
      throw new Error('权威库存在指向计算库的关联，已停止迁移。')
    }
  }
  return { trees, tasks, edges }
}

// Compare every pre-existing column, row and user view. SiYuan updates the
// primary cell timestamp on a row edit. Ignore only its incidental metadata
// and the new column, whose contents are checked separately.
function fingerprint({ trees, tasks, edges }: Awaited<ReturnType<typeof sources>>, treeKey?: string) {
  if (!treeKey) return JSON.stringify([trees, tasks, edges])
  const keyValues = edges.keyValues.filter(field => field.key.id !== treeKey).map(field => {
    if (field.key.type !== 'block') return field
    // 3.8.12 stamps both the edge cell and its nested block on backfill.
    return { ...field, values: field.values?.map(cell => ({
      ...cell, updatedAt: undefined, block: cell.block && { ...cell.block, updated: undefined },
    })) }
  })
  // Adding the ID column also inserts its presentation in every native view.
  // Compare the remaining view configuration, including custom widths.
  const views = JSON.parse(JSON.stringify(edges.views, (key, value) =>
    (key === 'columns' || key === 'fields') && Array.isArray(value)
      ? value.filter(item => item.id !== treeKey) : value))
  return JSON.stringify([trees, tasks, { ...edges, keyValues, views }])
}

function treeIDs(schema: Schema, data: Awaited<ReturnType<typeof sources>>) {
  const ids = new Map<string, string>()
  for (const row of rows(data.trees).values()) ids.set(row.id, row.cells.get(schema.trees.legacyID)?.text?.content || row.id)
  if (new Set(ids.values()).size !== ids.size) throw new Error('检测到重复的任务树 ID，已停止迁移。')
  const expected = new Map<string, string>()
  let unresolved = 0
  for (const row of rows(data.edges).values()) {
    const existing = row.cells.get(schema.edgeTreeID!)?.text?.content
    const linked = row.cells.get(schema.edges.tree)?.relation?.blockIDs ?? []
    const tree = existing || (linked.length === 1 ? ids.get(linked[0]) : undefined)
    if (tree) expected.set(row.id, tree)
    else unresolved++
  }
  return { expected, unresolved }
}

async function migrateTreeIDs(schema: Schema, data: Awaited<ReturnType<typeof sources>>, expected: Map<string, string>, baseline: string) {
  const keyID = schema.edgeTreeID!
  const column = data.edges.keyValues.find(field => field.key.id === keyID)
  if (!column) {
    if (data.edges.keyValues.some(field => field.key.name === treeLabel)) throw new Error('依赖库已有同名任务树 ID 字段，请检查。')
    await request('av/addAttributeViewKey', { ...schema.edges, keyID, keyName: treeLabel, keyType: 'text', keyIcon: '',
      previousKeyID: data.edges.keyValues.at(-1)?.key.id })
  } else if (column.key.type !== 'text') throw new Error('任务树 ID 字段类型错误。')
  // Column creation and cell writes are separate kernel operations. Never
  // overwrite a new ID or infer one from a stale relationship on retry.
  await verifySchema(schema)
  const fresh = await sources(schema)
  if (fingerprint(fresh, keyID) !== baseline || !fresh.edges.keyValues.some(field => field.key.id === keyID && field.key.type === 'text')) {
    throw new Error('迁移期间依赖或任务发生变化，请检查后重试。')
  }
  const operations = []
  for (const row of rows(fresh.edges).values()) {
    const id = expected.get(row.id)
    const stored = row.cells.get(keyID)?.text?.content
    if (stored && stored !== id) throw new Error('迁移期间依赖身份发生变化，请检查后重试。')
    if (id && !stored) operations.push(updateCell(schema.edges, row, keyID, textCell(id)))
  }
  await transaction(operations)
}

async function inspectCalculation({ avID, blockID }: Calculation) {
  const attached = await request<Record<string, boolean>>('block/checkBlocksExist', { ids: [blockID] })
  if (typeof attached?.[blockID] !== 'boolean') throw new Error('计算库块状态不明确。')
  // An explicit missing carrier makes SiYuan reject even a valid AV. Inspect
  // the surviving file by AV ID before reattaching it in maintenance mode.
  const { av } = await request<{ av: Database & { id?: string } }>('av/getAttributeView', {
    id: avID, ...(attached[blockID] ? { blockID } : {}),
  })
  if (!av?.keyValues?.length) throw new Error('无法读取任务计算库。')
  if (av.id !== undefined && av.id !== avID) throw new Error('任务计算库地址不匹配。')
  assertIsolated(av)
  return attached[blockID]
}

async function ensureCalculation(schema: Schema, exists: boolean, attached: boolean) {
  const calc = schema.calculation!
  const { avID, blockID } = calc
  const ref = { avID, blockID }
  const specs = columns(calc)
  if (!exists) {
    await setupDatabase(ref, schema.docID, 'TaskTree 任务计算库（只读展示，编辑会被覆盖）', specs, true)
  } else {
    // Never re-run setupDatabase on an existing AV. In particular it removes
    // the empty default select, which could have been added by the user.
    if (!attached) await appendDatabaseBlock(ref, schema.docID)
    const db = await readDatabase(ref)
    assertIsolated(db)
    let previousKeyID = primary(db).key.id
    const operations = []
    for (const spec of specs) {
      const found = db.keyValues.find(field => field.key.id === spec.id)
      if (!found) {
        if (db.keyValues.some(field => field.key.name === spec.name)) throw new Error('计算库已有同名字段：' + spec.name)
        await request('av/addAttributeViewKey', { ...ref, keyID: spec.id, keyName: spec.name, keyType: spec.type, keyIcon: '', previousKeyID })
      }
      if ('options' in spec && !found?.key.options?.length) operations.push({ action: 'updateAttrViewColOptions', ...ref, id: spec.id, data: spec.options })
      previousKeyID = spec.id
    }
    await transaction(operations)
  }
  const checked = await readDatabase(ref)
  assertIsolated(checked)
  if (specs.some(spec => !checked.keyValues.some(field => field.key.id === spec.id && field.key.type === spec.type))) {
    throw new Error('计算库字段回读失败。')
  }
}

// Explicit maintenance only, after the user has stopped other clients and
// verified a workspace backup. V1.2.1 rejects nativeStorage=3 even mid-upgrade.
export async function migrateV3(initial: Schema, replaceCalculation = false): Promise<Schema> {
  parseSchema(initial.docID, JSON.stringify(initial))
  if (!initial.ready || !initial.edgeDocuments || !initial.taskFields || ![2, 3].includes(initial.nativeStorage ?? 0)) {
    throw new Error('请先完成旧版原生库迁移。')
  }
  if (replaceCalculation && (initial.nativeStorage !== 3 || initial.v3Pending)) {
    throw new Error('仅已完成升级的 V3 数据库可另建任务计算库。')
  }
  // Explicit replacement must work even when the previous file cannot be
  // parsed. Leave that file and its carrier untouched for manual recovery.
  const calculation = (!replaceCalculation && initial.calculation) || {
    avID: nodeID(), blockID: nodeID(),
    fields: Object.fromEntries(Object.keys(calcSpecs).map(key => [key, nodeID()])) as CalcFields,
  }
  const treeKey = initial.edgeTreeID ?? nodeID()
  const files = await readDirectory('/data/storage/av')
  const exists = files.some(file => !file.isDir && file.name === calculation.avID + '.json')
  if ((replaceCalculation || !initial.calculation) && exists) throw new Error('计算库 ID 已存在，请重试。')
  // A missing file loses its view definitions too. Reset only the calculation
  // view markers, never the old source views or the existing AV's configuration.
  const upgrading = initial.nativeStorage !== 3 || initial.v3Pending === true
  const planned: Schema = { ...initial, nativeStorage: 3, edgeTreeID: treeKey,
    calculation: exists ? calculation : { avID: calculation.avID, blockID: calculation.blockID, fields: calculation.fields }, v3Pending: upgrading ? true : 'rebuild' }
  parseSchema(initial.docID, JSON.stringify(planned))
  const data = await sources(planned)
  const attached = exists && await inspectCalculation(calculation)
  // A replaced or reattached carrier lands at the bottom. Invalidate the
  // old layout revision before mutation so an interrupted rebuild can resume.
  if (initial.presentationRevision && (!exists || !attached)) delete planned.presentationRevision
  const addedKey = upgrading ? treeKey : undefined
  const baseline = fingerprint(data, addedKey)
  const { expected, unresolved } = treeIDs(planned, data)
  // Repeating maintenance on an intact V3 installation must be a no-op.
  let schema = upgrading || !exists || (!attached && initial.presentationRevision) ? await checkpoint(initial, planned) : await verifySchema(initial)
  if (upgrading) await migrateTreeIDs(schema, data, expected, baseline)
  await ensureCalculation(schema, exists, attached)
  schema = await initializeDefaultViews(schema)
  const after = await sources(schema)
  const checked = rows(after.edges)
  if (fingerprint(after, addedKey) !== baseline ||
    !after.edges.keyValues.some(field => field.key.id === treeKey && field.key.type === 'text') ||
    (upgrading && [...expected].some(([row, id]) => checked.get(row)?.cells.get(treeKey)?.text?.content !== id))) {
    throw new Error('TaskTree 迁移前后数据校验失败，请检查原生库和备份。')
  }
  if (!schema.v3Pending) return verifySchema(schema)
  const { v3Pending: _, ...done } = schema
  const result = await checkpoint(schema, done)
  if (upgrading) {
    const msg = 'V3 已保留原状态（旧版聚合与人工状态无法可靠区分），请核对组合任务。' +
      (unresolved ? '另有 ' + unresolved + ' 条依赖无法确认任务树，已原样保留。' : '')
    await request('notification/pushMsg', { msg, timeout: 15000 }).catch(() => undefined)
  }
  return result
}
