import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'

const moduleBytes = await build({ entryPoints: ['src/v3-page-layout.ts'], write: false, bundle: true, platform: 'node', format: 'esm' })
const { maintainPageLayout, planPageLayout } = await import('data:text/javascript;base64,' + Buffer.from(moduleBytes.outputFiles[0].contents).toString('base64'))
let n = 0
const id = () => '20261209000000-' + String(++n).padStart(7, '0')
const ref = () => ({ avID: id(), blockID: id() })
const schema = { docID: id(), trees: ref(), tasks: ref(), calculation: ref(), edges: ref() }
const { docID } = schema
const heading = (content: string) => ({ id: id(), type: 'h', content, markdown: '## ' + content })
const textBlock = (content: string) => ({ id: id(), type: 'p', content, markdown: content })
const carrier = (ref: { blockID: string }) => ({ id: ref.blockID, type: 'av' })
type Child = { id: string; type: string; content?: string; markdown?: string }
const tree = carrier(schema.trees), master = carrier(schema.tasks), calc = carrier(schema.calculation), deps = carrier(schema.edges)
const nativeOrder = [tree.id, master.id, calc.id, deps.id]
const byID = (items: Child[]) => items.map(item => item.id)

function formatted() {
  const intro = textBlock('人工备注')
  const masterSection = [heading('任务总库'), textBlock('在这里修改人工状态和属性。原有计算列和旧看板已停止更新，请在**任务计算库**查看有效归属和看板，计算库中的编辑会被覆盖。'), master]
  const treeSection = [heading('任务树'), textBlock('可在下方新建或重命名任务树。添加或移除任务请在**TaskTree 工作台**操作。'), tree]
  const depsSection = [heading('前置依赖'), { ...textBlock('按任务树筛选，查看前置状态。 硬依赖未完成前，工作台会阻止后续任务开始或完成。'), type: 'l' }, deps, textBlock('文档层级变动后，请刷新工作台。依赖身份由任务树和两端文档 ID 确定。')]
  const tail = textBlock('留在原位的用户补充')
  return {
    masterHelp: masterSection[1],
    before: [intro, ...masterSection, ...treeSection, ...depsSection, calc, tail],
    after: [intro, ...treeSection, ...masterSection, calc, ...depsSection, tail],
    untouched: [intro, tail],
  }
}

test('legacy and new page layout moves original database blocks with their owned sections', () => {
  const f = formatted()
  const ops = planPageLayout(f.before, schema, docID)
  assert.deepEqual(ops.expected, byID(f.after))
  assert.ok(ops.operations.length > 0)
  assert.ok(ops.operations.every((op: { id: string; parentID: string; action: string }) =>
    op.parentID === docID && op.action === 'move' && !byID(f.untouched).includes(op.id)))
  assert.deepEqual(planPageLayout(f.after, schema, docID).operations, [])
})

test('plain first-install order puts calculation between task master and dependencies', () => {
  const draft = [tree, master, deps, calc]
  const result = planPageLayout(draft, schema, docID)
  assert.deepEqual(result.expected, nativeOrder)
  assert.deepEqual(result.operations, [{ action: 'move', id: calc.id, parentID: docID, previousID: master.id }])
})

test('keeps user blocks and extra native databases; refuses a customized heading paired with the wrong AV', () => {
  const knowledge = textBlock('这不是 TaskTree 写的介绍')
  const custom = { id: id(), type: 'av' }
  const draft = [master, knowledge, tree, deps, calc, custom]
  const result = planPageLayout(draft, schema, docID)
  assert.deepEqual(result.expected, [tree.id, knowledge.id, master.id, calc.id, deps.id, custom.id])
  assert.ok(result.operations.every((op: { id: string }) => ![knowledge.id, custom.id].includes(op.id)))
  assert.throws(() => planPageLayout([heading('我掌管任务的章节'), master, heading('任务树'), tree, deps, calc], schema, docID), /自定义/)
  assert.throws(() => planPageLayout([tree, { ...master, type: 'p' }, deps, calc], schema, docID), /同级/)
  assert.throws(() => planPageLayout([tree, master, deps], schema, docID), /同级/)
})

test('does not move a user paragraph into a different heading section', () => {
  const f = formatted()
  const surrounding = f.before.slice()
  surrounding.splice(surrounding.findIndex(block => block.id === master.id) + 1, 0, textBlock('用户维护的总库说明'))
  assert.throws(() => planPageLayout(surrounding, schema, docID), /用户内容所属的标题章节/)
})

test('custom headings cannot be switched from calculation to dependencies during sorting', () => {
  const title = heading('我自己的计算分析')
  const details = textBlock('为这张计算库写的说明')
  for (const before of [
    [tree, master, deps, title, calc],
    [tree, master, deps, title, details, calc],
    [tree, deps, title, master, calc],
  ]) assert.throws(() => planPageLayout(before, schema, docID), /自定义章节/)
})

test('a custom H3 must keep its H2 parent, even when the H3 has no paragraphs', () => {
  const f = formatted()
  const childTitle = { ...heading('自定义验收'), markdown: '### 自定义验收', subType: 'h3' }
  const afterMaster = f.before.findIndex(block => block.id === master.id) + 1
  for (const detail of [[], [textBlock('验收说明')]]) {
    const before = [...f.before.slice(0, afterMaster), childTitle, ...detail, ...f.before.slice(afterMaster)]
    assert.throws(() => planPageLayout(before, schema, docID), /自定义章节/)
  }
  const unknown = { id: id(), type: 'h', content: '层级不明' }
  assert.throws(() => planPageLayout([unknown, ...f.before], schema, docID), /标题层级/)
})

test('an ordinary appended legacy calculation carrier may leave the managed dependency section', () => {
  const f = formatted()
  assert.deepEqual(planPageLayout(f.before, schema, docID).expected, byID(f.after))
})

function kernel(t: any, children: Child[]) {
  const state = { children: structuredClone(children), writes: 0, wrongAV: false, skipWrite: false,
    folded: false, race: false, reads: 0 }
  const prior = globalThis.fetch
  t.after(() => { globalThis.fetch = prior })
  const refs = [schema.trees, schema.tasks, schema.calculation, schema.edges]
  globalThis.fetch = async (url, options) => {
    const args = JSON.parse(String(options?.body))
    const path = String(url).slice('/api/'.length)
    let data: any = null
    if (path === 'block/getChildBlocks') {
      if (++state.reads === 2 && state.race) state.children.unshift(textBlock('race'))
      data = state.children
    } else if (path === 'av/getAttributeView') {
      const matched = refs.find(ref => ref.blockID === args.blockID)!
      data = { av: { id: state.wrongAV ? id() : matched.avID, keyValues: [{}] } }
    } else if (path === 'attr/getBlockAttrs') {
      data = args.id === docID ? { 'custom-tasktree-databases': JSON.stringify(schema) } : state.folded ? { fold: '1' } : {}
    } else if (path === 'block/getBlockKramdown') {
      const help = state.children.find(block => block.id === args.id)!
      data = { kramdown: help.markdown + '\n{: id="' + help.id + '" updated="20261209000000"}' }
    } else if (path === 'transactions') {
      state.writes++
      if (!state.skipWrite) for (const op of args.transactions[0].doOperations) {
        const i = state.children.findIndex(block => block.id === op.id)
        if (op.action === 'move') {
          const [moved] = state.children.splice(i, 1)
          state.children.splice(state.children.findIndex(block => block.id === op.previousID) + 1, 0, moved)
        } else if (op.action === 'update') {
          const content = String(op.data).split('spellcheck="false">')[1].split('</div>')[0]
          state.children[i] = { ...state.children[i], content, markdown: content }
        } else throw new Error(op.action)
      }
    } else if (path !== 'sqlite/flushTransaction') throw new Error(path)
    return Response.json({ code: 0, data })
  }
  return state
}

test('maintenance verifies physical layout, keeps ID/copy, and does not touch a successful rerun', async t => {
  const f = formatted()
  const k = kernel(t, f.before)
  await maintainPageLayout(schema)
  assert.deepEqual(byID(k.children), byID(f.after))
  assert.match(k.children.find(block => block.id === f.masterHelp.id)?.content ?? '', /执行看板／下一步行动／任务计划/)
  assert.equal(k.writes, 1)
  await maintainPageLayout(schema)
  assert.equal(k.writes, 1)
})

test('readback detects an acknowledged no-op and permits a later retry', async t => {
  const k = kernel(t, [tree, master, deps, calc])
  k.skipWrite = true
  await assert.rejects(maintainPageLayout(schema), /回读失败/)
  assert.deepEqual(byID(k.children), [tree.id, master.id, deps.id, calc.id])
  k.skipWrite = false
  await maintainPageLayout(schema)
  assert.deepEqual(byID(k.children), nativeOrder)
})

test('misbound carriers, folding, and last-moment changes stop before writing', async t => {
  const k = kernel(t, formatted().before)
  k.wrongAV = true
  await assert.rejects(maintainPageLayout(schema), /不一致|不匹配/)
  k.wrongAV = false
  k.folded = true
  await assert.rejects(maintainPageLayout(schema), /折叠/)
  k.folded = false
  k.race = true
  k.reads = 0
  await assert.rejects(maintainPageLayout(schema), /发生变化/)
  assert.equal(k.writes, 0)
})
