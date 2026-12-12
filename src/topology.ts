/** Kahn traversal for complete adjacency maps. Include isolated vertices in ids. */
export function topologicalOrder(ids: Iterable<string>, next: ReadonlyMap<string, Iterable<string>>) {
  const degree = new Map<string, number>()
  for (const id of ids) degree.set(id, 0)
  for (const targets of next.values()) for (const id of targets) degree.set(id, (degree.get(id) ?? 0) + 1)
  const queue: string[] = []
  for (const [id, count] of degree) if (!count) queue.push(id)
  for (let i = 0; i < queue.length; i++) {
    for (const child of next.get(queue[i]) ?? []) {
      const count = degree.get(child)! - 1
      degree.set(child, count)
      if (!count) queue.push(child)
    }
  }
  return queue.length === degree.size ? queue : undefined
}
