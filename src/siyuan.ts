import { classifyDocuments } from './document-validity'
import type { TaskDocument } from './graph'

const statusKey = 'custom-tasktree-status'
export const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'"

export async function request<T>(path: string, data: object): Promise<T> {
  const multipart = data instanceof FormData
  const response = await fetch('/api/' + path, {
    method: 'POST',
    headers: multipart ? undefined : { 'Content-Type': 'application/json' },
    body: multipart ? data : JSON.stringify(data),
    signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) throw new Error(`思源接口请求失败（HTTP ${response.status}）。`)
  const result = await response.json() as { code: number; msg: string; data: T }
  if (result.code !== 0) throw new Error(`思源接口 ${path}：${result.msg || '请求失败。'}`)
  return result.data
}

export async function readDirectory(path: string) {
  try {
    const entries = await request<{ name: string; isDir: boolean }[] | null>('file/readDir', { path })
    if (!Array.isArray(entries)) throw new Error('思源文件目录结果不完整。')
    return entries
  } catch (error) {
    if (error instanceof Error && error.message === '思源接口 file/readDir：path does not exist') return []
    throw error
  }
}

interface DocumentRow {
  id: string
  content: string
  hpath: string
  box: string
  path: string
  task_status: string | null
}

interface IndexedDocument extends TaskDocument {
  box: string
  physicalPath: string
}

async function queryDocuments(query: string, legacy = false): Promise<IndexedDocument[]> {
  const status = legacy ? `(SELECT a.value FROM attributes a WHERE a.block_id = b.id AND a.name = '${statusKey}' LIMIT 1)` : 'NULL'
  const stmt = `SELECT b.id, b.content, b.hpath, b.box, b.path, ${status} AS task_status FROM blocks b WHERE b.type = 'd' AND ${query}`
  const rows = await request<DocumentRow[] | null>('query/sql', { stmt })
  if (!Array.isArray(rows)) throw new Error('思源文档查询结果不完整。')
  return rows.map(row => ({
    id: row.id,
    title: row.content || '无标题文档',
    path: row.hpath,
    box: row.box,
    physicalPath: row.path,
    ancestors: row.id === row.box ? [] : [row.box, ...row.path.split('/').slice(1, -1)],
    status: row.task_status === 'doing' || row.task_status === 'done' ? row.task_status : 'todo',
  }))
}

export function searchDocuments(term: string) {
  const value = quote(term.trim().slice(0, 120))
  return queryDocuments(`(instr(lower(b.content), lower(${value})) > 0 OR
    instr(lower(b.hpath), lower(${value})) > 0 OR b.id = ${value})
    ORDER BY CASE WHEN b.id = ${value} OR lower(b.content) = lower(${value}) THEN 0 ELSE 1 END,
    b.updated DESC LIMIT 35`)
}

export async function readDocuments(ids: string[], legacy = false) {
  const unique = [...new Set(ids)]
  // Some kernels cap SQL result rows below LIMIT. Retry only outstanding
  // identities. A repeated or unrelated row is not evidence of progress.
  async function readBatch(batch: string[]) {
    const pending = new Set(batch)
    const documents: IndexedDocument[] = []
    while (pending.size) {
      const page = await queryDocuments(`b.id IN (${[...pending].map(quote).join(',')}) LIMIT 250`, legacy)
      if (!page.length) break
      for (const doc of page) {
        if (!pending.delete(doc.id)) throw new Error('思源文档查询返回了重复或意外的文档。')
        documents.push(doc)
      }
    }
    return documents
  }
  const pages: Promise<IndexedDocument[]>[] = []
  for (let start = 0; start < unique.length; start += 250) {
    pages.push(readBatch(unique.slice(start, start + 250)))
  }
  return (await Promise.all(pages)).flat()
}

// Flush pending index operations before inspecting an ID batch. The aggregate
// returns exactly one row, independent of SiYuan's configurable search limit.
export async function documentValidity(ids: string[], strict = false) {
  return classifyDocuments(ids, {
    async prepare() {
      await request('sqlite/flushTransaction', {})
      const result = await request<{ notebooks: { closed: boolean; encrypted: boolean }[] }>('notebook/lsNotebooks', {})
      if (!Array.isArray(result?.notebooks) || result.notebooks.some(book => typeof book.closed !== 'boolean' || typeof book.encrypted !== 'boolean')) {
        throw new Error('笔记本列表不完整。')
      }
      // A flushed SQL queue and open notebooks do not prove that indexing or
      // synchronization is complete. Presence is evidence; absence alone is
      // not proof of deletion. Preserve uncertain records until a stronger
      // native deletion signal is available.
      return false
    },
    async query(batch) {
      const stmt = `SELECT COUNT(*) AS count, group_concat(id) AS ids FROM blocks WHERE type = 'd' AND id IN (${batch.map(quote).join(',')}) LIMIT 1`
      const result = await request<{ count: number; ids: string | null }[]>('query/sql', { stmt, mode: 'readonly' })
      if (!Array.isArray(result) || result.length !== 1 || !Number.isInteger(result[0]?.count) ||
          (result[0].ids !== null && typeof result[0].ids !== 'string')) throw new Error('思源文档校验结果不完整。')
      const found = result[0].ids ? result[0].ids.split(',') : []
      if (found.length !== result[0].count) throw new Error('思源文档校验结果不完整。')
      return found
    },
  }, strict)
}

export async function readTreeDocuments(rootIds: string[], legacy = false) {
  const roots = await readDocuments(rootIds, legacy)
  const rootSet = new Set(roots.map(root => root.id))
  const topLevel = roots.filter(root => !root.ancestors?.some(id => rootSet.has(id)))
  const documents = new Map<string, TaskDocument>(roots.map(root => [root.id, root]))

  // Use ID-based notebook paths so renames and duplicate titles do not alter membership.
  for (let offset = 0; offset < topLevel.length; offset += 16) {
    const region = topLevel.slice(offset, offset + 16).map(root => {
      const box = `b.box = ${quote(root.box)}`
      return root.id === root.box ? `(${box})` :
        `(${box} AND b.path GLOB ${quote(root.physicalPath.slice(0, -3) + '/*')})`
    }).join(' OR ')
    let cursor = ''
    while (true) {
      const page = await queryDocuments(`(${region}) AND b.id > ${quote(cursor)} ORDER BY b.id LIMIT 250`, legacy)
      if (!page.length) break
      for (const document of page) {
        if (!document.id || document.id <= cursor) throw new Error('思源子文档分页顺序异常，已暂停同步。')
        documents.set(document.id, document)
        cursor = document.id
      }
    }
  }
  return documents
}

export function jsonFile(path: string) {
  return {
    async load(): Promise<unknown> {
      const response = await fetch('/api/file/getFile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
        signal: AbortSignal.timeout(15000),
      })
      if (response.status === 202) {
        const result = await response.json()
        if (result.code === 404) return null
        throw new Error(result.msg || '任务树读取失败。')
      }
      if (!response.ok) throw new Error(`任务树读取失败（HTTP ${response.status}）。`)
      const content = await response.json()
      if (content == null) throw new Error('任务树文件为空。')
      return content
    },
  }
}

export function pluginStorage(pluginName: string, filename: string) {
  return jsonFile(`/data/storage/petal/${pluginName}/${filename}`)
}

export async function listNotebooks() {
  const { notebooks } = await request<{ notebooks: { id: string; name: string; closed: boolean }[] }>(
    'notebook/lsNotebooks', {},
  )
  return notebooks.filter(notebook => !notebook.closed)
}

export async function createDocument(notebook: string, title: string) {
  if (!title || /[/\\]/.test(title)) throw new Error('请输入标题，标题中不能包含斜杠。')
  const path = '/' + title
  const existing = await request<string[]>('filetree/getIDsByHPath', { notebook, path })
  if (existing?.length) throw new Error('这个笔记本中已有同名文档，请在搜索中添加。')
  return request<string>('filetree/createDocWithMd', { notebook, path, markdown: '' })
}
