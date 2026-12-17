import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { compileScript, parse } from 'vue/compiler-sfc'

// Compile the real setup and template. A custom Vue host needs only dialog
// behavior and event handlers, not a browser, a canvas or a SiYuan instance.
const filename = 'src/Workbench.vue'
const { descriptor } = parse(await readFile(filename, 'utf8'), { filename })
const component = compileScript(descriptor, { id: 'workbench', inlineTemplate: true })
const dir = await mkdtemp(resolve(tmpdir(), 'tasktree-picker-'))
after(() => rm(dir, { recursive: true, force: true }))
const outfile = resolve(dir, 'workbench.mjs')
await build({
  stdin: {
    contents: component.content + "\nexport { createRenderer, nextTick, reactive } from 'vue'",
    loader: 'ts', resolveDir: resolve('src'),
  },
  outfile, bundle: true, format: 'esm', define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [{ name: 'stub-canvas', setup(builder) {
    builder.onLoad({ filter: /TaskCanvas\.vue$/ }, () => ({ contents: 'export default () => null' }))
  } }],
})
const { default: Workbench, createRenderer, nextTick, reactive } =
  await import(pathToFileURL(outfile).href)

class HostNode {
  parent?: HostNode
  children: HostNode[] = []
  props: Record<string, unknown> = {}
  find(key: string, value: string): HostNode[] {
    return this.props[key] === value ? [this] : this.children.flatMap(child => child.find(key, value))
  }
  click() {
    const handler = this.props.onClick
    assert(typeof handler === 'function')
    handler()
  }
}

test('document menu on first mount, cancel, then choose a tree for a different document', async t => {
  Object.assign(globalThis, { document: new EventTarget(), window: new EventTarget() })
  const root = new HostNode()
  const dialog = Object.assign(new HostNode(), {
    open: false, showModal() { this.open = true }, close() { this.open = false }, querySelector() {},
  })
  function insert(node: HostNode, parent: HostNode, before?: HostNode) {
    node.parent = parent
    const siblings = parent.children
    siblings.splice(before ? siblings.indexOf(before) : siblings.length, 0, node)
  }
  const host = createRenderer({
    createElement: (tag: string) => tag === 'dialog' ? dialog : new HostNode(),
    createComment: () => new HostNode(), createText: () => new HostNode(),
    insertStaticContent(_: string, parent: HostNode, before?: HostNode) {
      const node = new HostNode()
      insert(node, parent, before)
      return [node, node]
    },
    insert, setText() {}, setElementText() {},
    patchProp(node: HostNode, key: string, _old: unknown, value: unknown) { node.props[key] = value },
    parentNode: (node: HostNode) => node.parent,
    remove(node: HostNode) {
      const siblings = node.parent!.children
      siblings.splice(siblings.indexOf(node), 1)
    },
    nextSibling(node: HostNode) {
      const siblings = node.parent!.children
      return siblings[siblings.indexOf(node) + 1] ?? null
    },
  })
  const trees = ['a', 'b'].map(id => ({ id, name: id, nodes: [], edges: [] }))
  const writes: string[][] = [], errors: unknown[] = []
  const model = {
    state: { ready: true, error: '', documents: {}, workspace: { trees } },
    async addDocument(tree: string, doc: string) { writes.push([tree, doc]) },
    isArranging: () => false, clearViews() {},
  }
  const selection = reactive({ treeId: '', docId: 'one', revision: 1 })
  const app = host.createApp(Workbench, { model, selection, mobile: true, openDocument() {} })
  app.config.errorHandler = (error: unknown) => errors.push(String(error))
  app.mount(root)
  t.after(() => {
    app.unmount()
    Reflect.deleteProperty(globalThis, 'document')
    Reflect.deleteProperty(globalThis, 'window')
  })

  await nextTick()
  await nextTick()
  assert.deepEqual(errors, [])
  assert.equal(dialog.open, true)
  assert.equal(selection.docId, '')
  dialog.find('aria-label', '关闭')[0].click()
  await nextTick()
  assert.equal(dialog.open, false)
  assert.deepEqual(writes, [])

  Object.assign(selection, { docId: 'two', revision: 2 })
  await nextTick()
  await nextTick()
  assert.equal(dialog.open, true)
  const buttons = dialog.find('class', 'tt-relation')
  assert.equal(buttons.length, 2)
  buttons[1].click()
  await nextTick()
  assert.deepEqual(writes, [['b', 'two']])
  assert.equal(dialog.open, false)
  assert.deepEqual(errors, [])
})
