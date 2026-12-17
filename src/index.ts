import { Plugin, Dialog, openTab, openMobileFileById, getFrontend, showMessage } from 'siyuan'
import type { IEventBusMap } from 'siyuan'
import { createApp, reactive } from 'vue'
import type { App as VueApp } from 'vue'
import '@vue-flow/core/dist/style.css'
import './style.css'
import Workbench from './Workbench.vue'
import TreeDock from './TreeDock.vue'
import { avWorkspace } from './av-workspace'
import { createWorkspace } from './workspace'

const tabType = 'workbench'
const icon = 'iconTaskTreeBranch'
const editable = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]'
const overlay = 'dialog[open], .b3-dialog--open, [role="dialog"][aria-modal="true"]'
type ArrangeView = { canArrange: () => boolean; layout: () => void }

export default class TaskTreePlugin extends Plugin {
  private model?: ReturnType<typeof createWorkspace>
  private readonly mounts = new Map<Element, VueApp>()
  private readonly selection = reactive({ treeId: '', docId: '', revision: 0 })
  private timer?: number
  private lastBackgroundRefresh = 0
  private mobileDialog?: Dialog
  private readonly mobile = ['mobile', 'browser-mobile'].includes(getFrontend())
  private readonly arrangeViews = new Map<Element, ArrangeView>()
  private shortcutEvent?: KeyboardEvent
  private shortcutEventTimer?: number
  private workbenchTab?: Awaited<ReturnType<typeof openTab>>

  onload() {
    if (!['desktop', 'browser-desktop', 'mobile', 'browser-mobile'].includes(getFrontend())) return
    const model = this.model = createWorkspace(avWorkspace(this.name))
    const plugin = this
    this.addIcons(`<symbol id="${icon}" viewBox="0 0 24 24">
      <path d="M7 7.5h.8c2.7 0 2.8 4.5 5.6 4.5H15M7 16.5h.8c2.7 0 2.8-4.5 5.6-4.5"
        fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
      <rect x="2" y="4.75" width="5.5" height="5.5" rx="1.3" fill="currentColor"/>
      <rect x="2" y="13.75" width="5.5" height="5.5" rx="1.3" fill="currentColor"/>
      <path d="M16 8h4a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-4a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2Z
        m-.4 3.9 1.2-1.2 1.2 1.2 1.8-2 1.2 1.1-3 3.3Z" fill="currentColor" fill-rule="evenodd"/>
    </symbol>`)
    this.addTab({
      type: tabType,
      init() {
        plugin.workbenchTab = this.tab
        const view = plugin.mount(this.element, createApp(Workbench, {
          model, selection: plugin.selection, openDocument: plugin.openDocument,
        }))
        plugin.arrangeViews.set(this.element, view as unknown as ArrangeView)
        void model.refresh()
      },
      destroy() {
        plugin.arrangeViews.delete(this.element)
        if (plugin.workbenchTab === this.tab) plugin.workbenchTab = undefined
        plugin.unmount(this.element)
      },
    })
    if (!this.mobile) {
      const english = 'Auto arrange'
      const title = window.siyuan.config?.lang?.startsWith('zh') ? '自动排列' : english
      this.addCommand({
        langKey: 'autoArrangeCanvas', langText: title, hotkey: '',
        when: ({ source }) => source === 'shortcut' && !!this.activeArrangeView(),
        // Keep the legacy callback for supported hosts that don't implement when.
        callback: () => this.activeArrangeView()?.layout(),
      })
      window.addEventListener('keydown', this.captureShortcutEvent, true)
    }
    if (!this.mobile) this.addDock({
      type: 'trees',
      data: {},
      config: { position: 'LeftBottom', size: { width: 224, height: 0 }, icon, title: 'TaskTree 任务树' },
      init() {
        plugin.mount(this.element, createApp(TreeDock, { model, openTree: plugin.openTree }))
      },
      destroy() { plugin.unmount(this.element) },
    })
    this.addTopBar({ id: 'tasktree', icon, title: 'TaskTree 任务树', position: 'right', callback: () => this.openTree() })
    this.eventBus.on('open-menu-doctree', this.onDocTree)
    this.eventBus.on('click-editortitleicon', this.onEditorTitle)
    this.eventBus.on('ws-main', this.onKernelEvent)
    this.startRefresh()
    // Enabling a plugin after the layout is already ready must also initialize
    // its database; onLayoutReady is not guaranteed to run in that case.
    void model.refresh()
  }

  onLayoutReady() {
    if (!this.model) return
    void this.model.refresh()
    this.startRefresh()
  }

  private startRefresh() {
    if (this.timer !== undefined) return
    window.addEventListener('focus', this.refresh)
    this.timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return
      if (this.workbenchTab || this.mobileDialog || Date.now() - this.lastBackgroundRefresh >= 60000) {
        this.lastBackgroundRefresh = Date.now()
        this.refresh()
      }
    }, 8000)
  }

  onDataChanged() {
    this.refresh()
  }

  onunload() {
    this.model?.dispose()
    this.model = undefined
    this.mobileDialog?.destroy()
    window.removeEventListener('keydown', this.captureShortcutEvent, true)
    window.clearTimeout(this.shortcutEventTimer)
    this.shortcutEvent = undefined
    this.arrangeViews.clear()
    window.removeEventListener('focus', this.refresh)
    window.clearInterval(this.timer)
    this.timer = undefined
    this.eventBus.off('open-menu-doctree', this.onDocTree)
    this.eventBus.off('click-editortitleicon', this.onEditorTitle)
    this.eventBus.off('ws-main', this.onKernelEvent)
    for (const element of this.mounts.keys()) this.unmount(element)
  }

  // SiYuan resolves and invokes commands within the keydown dispatch, but its
  // command context omits KeyboardEvent (including repeat and IME state).
  // Observe only: no shortcut matching or cancellation outside SiYuan.
  private captureShortcutEvent = (event: KeyboardEvent) => {
    this.shortcutEvent = event
    // Trusted key events can flush microtasks between capture and bubbling.
    window.clearTimeout(this.shortcutEventTimer)
    this.shortcutEventTimer = window.setTimeout(() => { this.shortcutEvent = undefined }, 0)
  }

  private activeArrangeView() {
    const event = this.shortcutEvent
    if (!event || event.repeat || event.isComposing || event.keyCode === 229 ||
      !document.hasFocus() || window.siyuan.config?.readonly) return
    if (event.target instanceof Element && event.target.closest(editable + ', ' + overlay)) return
    const focus = document.activeElement
    if (focus?.closest(editable + ', ' + overlay)) return
    if ([...document.querySelectorAll<HTMLElement>(overlay)].some(dialog => dialog.getClientRects().length)) return
    for (const [element, view] of this.arrangeViews) {
      if (!element.isConnected || !element.getClientRects().length || !element.closest('.layout__wnd--active')) continue
      if (focus && focus !== document.body && !element.contains(focus)) continue
      if (view.canArrange()) return view
    }
  }

  private refresh = () => { void this.model?.refresh() }

  // removeDoc is a hint, not evidence: refresh checks all tracked documents
  // because the event does not promise a complete descendant ID list.
  private onKernelEvent = ({ detail }: CustomEvent<IEventBusMap['ws-main']>) => {
    if (detail.cmd === 'removeDoc' && detail.code === 0) this.refresh()
  }

  private openTree = (treeId = '', docId = '') => {
    if (treeId || docId) Object.assign(this.selection, { treeId, docId, revision: this.selection.revision + 1 })
    if (this.mobile) {
      if (this.mobileDialog) return
      const dialog = new Dialog({
        title: 'TaskTree', content: '<div class="tt-mobile-mount"></div>', width: '100vw', height: '100dvh',
        destroyCallback: () => {
          this.unmount(dialog.element.querySelector('.tt-mobile-mount')!)
          if (this.mobileDialog === dialog) this.mobileDialog = undefined
        },
      })
      dialog.element.classList.add('tt-mobile-dialog')
      this.mobileDialog = dialog
      this.mount(dialog.element.querySelector('.tt-mobile-mount')!, createApp(Workbench, {
        model: this.model!, selection: this.selection, openDocument: this.openDocument, mobile: true,
      }))
      void this.model?.refresh()
      return
    }
    if (this.workbenchTab?.headElement?.isConnected) {
      this.workbenchTab.parent.switchTab(this.workbenchTab.headElement)
      return
    }
    void openTab({ app: this.app, custom: { id: this.name + tabType, icon, title: 'TaskTree' } })
      .catch(() => showMessage('无法打开任务树工作台。', 4000, 'error'))
  }

  private openDocument = (id: string) => {
    if (this.mobile) {
      // Opening a document closes the view, not the plugin's shared workspace.
      this.mobileDialog?.destroy()
      openMobileFileById(this.app, id)
      return
    }
    void openTab({ app: this.app, doc: { id } })
      .catch(() => showMessage('无法打开思源文档。', 4000, 'error'))
  }

  private onDocTree = ({ detail }: CustomEvent<IEventBusMap['open-menu-doctree']>) => {
    if (detail.type !== 'doc') return
    const id = detail.items?.[0]?.id ?? detail.elements[0]?.dataset.nodeId
    if (id) detail.menu.addItem({ icon, label: '加入任务树', click: () => this.openTree('', id) })
  }

  private onEditorTitle = ({ detail }: CustomEvent<IEventBusMap['click-editortitleicon']>) => {
    const id = detail.data.rootID || detail.data.id
    if (id) detail.menu.addItem({ icon, label: '加入任务树', click: () => this.openTree('', id) })
  }

  private mount(element: Element, app: VueApp) {
    this.unmount(element)
    const instance = app.mount(element)
    this.mounts.set(element, app)
    return instance
  }

  private unmount(element: Element) {
    this.mounts.get(element)?.unmount()
    this.mounts.delete(element)
  }
}
