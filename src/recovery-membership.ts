// A per-tree exclusion hides a descendant but does not remove it from the
// shared composition of an explicitly enrolled ancestor.
export function rememberedUnderRoot(ancestors: string[] | undefined, rootIds: Iterable<string>): boolean {
  const path = new Set(ancestors ?? [])
  for (const root of rootIds) if (path.has(root)) return true
  return false
}
