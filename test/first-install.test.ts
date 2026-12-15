import { strictEqual } from 'node:assert'
import { test } from 'node:test'
import { isEmptyLocalWorkspace, isUntouchedStarterDocument, starterTitle } from '../src/first-install.ts'

const dir = (name: string) => ({ name, isDir: true })
const file = (name: string) => ({ name, isDir: false })

test('a fresh local workspace can initialize without opening the canvas', () => {
  strictEqual(isEmptyLocalWorkspace([], [dir('assets'), dir('storage'), dir('plugins')], [], []), true)
})

test('notebook API or disk evidence prevents automatic creation', () => {
  strictEqual(isEmptyLocalWorkspace([{}], [], [], []), false)
  strictEqual(isEmptyLocalWorkspace([], [dir('20261210100000-abcdefg')], [], []), false)
})

test('orphaned native data or any plugin files prevent automatic creation', () => {
  strictEqual(isEmptyLocalWorkspace([], [], [file('20261210100000-abcdefg.json')], []), false)
  strictEqual(isEmptyLocalWorkspace([], [], [], [file('trees.json')]), false)
  strictEqual(isEmptyLocalWorkspace([], [], [], [file('unknown.json')]), false)
})

test('a single official blank starter page does not block fresh initialization', () => {
  const id = '20261210100000-abcdefg'
  const title = starterTitle('我的笔记本')!
  const doc = { ID: id, Type: 'NodeDocument', Properties: { title }, Children: [
    { Type: 'NodeParagraph', Properties: { id: '20261210100000-abcdefh' } },
  ] }
  strictEqual(isUntouchedStarterDocument(doc, title, id), true)
  strictEqual(isUntouchedStarterDocument({ ...doc, Properties: { title, 'custom-tasktree-databases': '{}' } }, title, id), false)
  strictEqual(isUntouchedStarterDocument({ ...doc, Children: [{ ...doc.Children[0], Children: [{ Data: 'added text' }] }] }, title, id), false)
  strictEqual(starterTitle('私人笔记'), undefined)
})
