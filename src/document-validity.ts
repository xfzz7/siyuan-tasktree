/** A negative result is actionable only when the caller verified the complete index. */
export type DocumentValidity = 'exists' | 'deleted' | 'unknown'

export interface DocumentValiditySource {
  prepare(): Promise<boolean>
  query(ids: string[]): Promise<string[]>
}

export async function classifyDocuments(ids: string[], source: DocumentValiditySource) {
  const unique = [...new Set(ids)]
  const result = new Map<string, DocumentValidity>(unique.map(id => [id, 'unknown']))
  if (!unique.length) return result
  let complete = false
  try { complete = await source.prepare() } catch { return result }
  for (let offset = 0; offset < unique.length; offset += 250) {
    const batch = unique.slice(offset, offset + 250)
    try {
      const found = await source.query(batch)
      const allowed = new Set(batch)
      if (new Set(found).size !== found.length || found.some(id => !allowed.has(id))) continue
      const present = new Set(found)
      for (const id of batch) result.set(id, present.has(id) ? 'exists' : complete ? 'deleted' : 'unknown')
    } catch { /* Keep this whole batch unknown; retry on the next refresh. */ }
  }
  return result
}
