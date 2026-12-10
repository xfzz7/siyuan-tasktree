type Entry = { name: string; isDir: boolean }

// Only bootstrap in a demonstrably empty *local* workspace. An empty SQL
// result is not enough: the notebook may not have been indexed/opened yet.
export function isEmptyLocalWorkspace(
  notebooks: readonly unknown[],
  data: readonly Entry[],
  av: readonly Entry[],
  plugin: readonly Entry[],
) {
  return notebooks.length === 0 &&
    !data.some(entry => entry.isDir && /^\d{14}-[a-z0-9]{7}$/.test(entry.name)) &&
    av.length === 0 && plugin.length === 0
}

// Official first-run starter notebooks in the supported Chinese and English UIs.
const starterTitles: ReadonlyMap<string, string> = new Map([
  ['我的笔记本', '全新的开始'],
  ['我的筆記本', '全新的開始'],
  ['My Notebook', 'A Fresh Start'],
])

export function starterTitle(notebook: string) {
  return starterTitles.get(notebook)
}

export function isUntouchedStarterDocument(document: unknown, title: string, id: string) {
  if (!document || typeof document !== 'object') return false
  const doc = document as { ID?: unknown; Type?: unknown; Properties?: Record<string, unknown>; Children?: unknown }
  if (doc.ID !== id || doc.Type !== 'NodeDocument' || doc.Properties?.title !== title ||
      Object.keys(doc.Properties).some(key => !['id', 'title', 'type', 'updated'].includes(key)) ||
      !Array.isArray(doc.Children) || doc.Children.length !== 1) return false
  const child = doc.Children[0]
  return child?.Type === 'NodeParagraph' && Object.keys(child).every(key => ['ID', 'Type', 'Properties'].includes(key)) &&
    !!child.Properties && Object.keys(child.Properties).every(key => ['id', 'updated'].includes(key))
}
