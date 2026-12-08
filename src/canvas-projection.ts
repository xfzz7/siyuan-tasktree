import type { Point, TaskTree } from './graph'
const taskNodeSize = { width: 192, height: 62 }

// Stored positions remain absolute canvas coordinates. Vue Flow children use
// positions relative to their containing node; only the projection changes.
export const containerPadding = 24
export const containerHeader = 72
export type Box = Point & { width: number; height: number }

export function projectCanvas(tree: TaskTree) {
  const members = new Map(tree.nodes.map(node => [node.docId, node]))
  const parent = new Map<string, string>()
  const children = new Map<string, string[]>()
  for (const { source, target } of tree.composition ?? []) {
    if (!members.has(source) || !members.has(target) || source === target) continue
    parent.set(source, target)
    children.set(target, [...(children.get(target) ?? []), source])
  }
  // Automatic descendants with no saved position are newly discovered. Give
  // their subtrees a non-overlapping initial projection without changing any
  // saved coordinates. Once dragged, moveMany persists these projected points.
  const positions = new Map(tree.nodes.map(node => [node.docId, { x: node.x, y: node.y }]))
  const isNew = (id: string) => !!members.get(id)?.automatic && !tree.childPositions?.[id]
  function allNew(id: string): boolean {
    return isNew(id) && (children.get(id) ?? []).every(allNew)
  }
  function rawBounds(id: string): Box {
    const point = positions.get(id)!
    const nested = (children.get(id) ?? []).map(rawBounds)
    if (!nested.length) return { ...point, ...taskNodeSize }
    const x = Math.min(point.x, ...nested.map(box => box.x - containerPadding))
    const y = Math.min(point.y, ...nested.map(box => box.y - containerHeader))
    const right = Math.max(x + taskNodeSize.width, ...nested.map(box => box.x + box.width + containerPadding))
    const bottom = Math.max(y + taskNodeSize.height, ...nested.map(box => box.y + box.height + containerPadding))
    return { x, y, width: right - x, height: bottom - y }
  }
  function translate(id: string, dx: number, dy: number) {
    const point = positions.get(id)!
    positions.set(id, { x: point.x + dx, y: point.y + dy })
    for (const child of children.get(id) ?? []) translate(child, dx, dy)
  }
  function placeNew(id: string) {
    const descendants = children.get(id) ?? []
    for (const child of descendants) placeNew(child)
    const point = positions.get(id)!
    // Keep already-saved siblings fixed and append new subtrees to their right.
    const fixed = descendants.filter(child => !allNew(child)).map(rawBounds)
    let x = Math.max(point.x + containerPadding, ...fixed.map(box => box.x + box.width + 34))
    for (const child of descendants.filter(allNew)) {
      const box = rawBounds(child)
      translate(child, x - box.x, point.y + containerHeader - box.y)
      x += box.width + 34
    }
  }
  for (const node of tree.nodes) if (!parent.has(node.docId)) placeNew(node.docId)
  const collapsed = new Set(tree.collapsed ?? [])
  const expandedBoxes = new Map<string, Box>()
  const boxes = new Map<string, Box>()
  function measure(id: string, stack = new Set<string>()): Box {
    const cached = boxes.get(id)
    if (cached) return cached
    const node = positions.get(id)!
    if (stack.has(id)) return { x: node.x, y: node.y, ...taskNodeSize }
    const descendants = children.get(id) ?? []
    const next = new Set(stack).add(id)
    const childBoxes = descendants.map(child => measure(child, next))
    let box: Box = { x: node.x, y: node.y, ...taskNodeSize }
    if (childBoxes.length) {
      const x = Math.min(node.x, ...childBoxes.map(child => child.x - containerPadding))
      const y = Math.min(node.y, ...childBoxes.map(child => child.y - containerHeader))
      const right = Math.max(x + taskNodeSize.width, ...childBoxes.map(child => child.x + child.width + containerPadding))
      const bottom = Math.max(y + taskNodeSize.height, ...childBoxes.map(child => child.y + child.height + containerPadding))
      box = { x, y, width: right - x, height: bottom - y }
      expandedBoxes.set(id, box)
      if (collapsed.has(id)) box = { x, y, ...taskNodeSize }
    }
    boxes.set(id, box)
    return box
  }
  for (const node of tree.nodes) measure(node.docId)
  function visibleAncestor(id: string) {
    let visible = id
    const seen = new Set<string>()
    while (parent.has(id) && !seen.has(id)) {
      seen.add(id)
      id = parent.get(id)!
      if (collapsed.has(id)) visible = id
    }
    return visible
  }
  const visible = tree.nodes.filter(node => visibleAncestor(node.docId) === node.docId)
  // Vue Flow requires parents before their children.
  function depth(id: string) {
    let count = 0
    const seen = new Set<string>()
    while (parent.has(id) && !seen.has(id)) { seen.add(id); id = parent.get(id)!; count++ }
    return count
  }
  visible.sort((a, b) => depth(a.docId) - depth(b.docId))
  const groups = new Map<string, { source: string; target: string; ids: string[] }>()
  for (const edge of tree.edges) {
    const source = visibleAncestor(edge.source), target = visibleAncestor(edge.target)
    if (source === target) continue
    const key = `${source}:${target}`
    const group = groups.get(key) ?? { source, target, ids: [] }
    group.ids.push(`${edge.source}:${edge.target}`)
    groups.set(key, group)
  }
  return { parent, children, boxes, expandedBoxes, positions, visible, visibleAncestor, edgeGroups: [...groups.values()] }
}
