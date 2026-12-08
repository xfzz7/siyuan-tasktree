import ELK from 'elkjs/lib/elk.bundled.js'
import type { ElkNode } from 'elkjs/lib/elk-api.js'

export const taskNodeSize = { width: 192, height: 62 }
type Point = { x: number; y: number }
type LayoutInput = {
  nodes: { docId: string }[]
  edges: { source: string; target: string }[]
  composition?: { source: string; target: string }[]
}

export const compositionEdgeId = (edge: { source: string; target: string }) =>
  `composition:${edge.source}:${edge.target}`

const verticalGap = 34
const horizontalGap = 76
let engine: InstanceType<typeof ELK> | undefined

// Pack each composition subtree as a rectangle. All returned positions are
// absolute, matching stored coordinates; Vue Flow converts them on projection.
function layoutComposition(tree: LayoutInput) {
  const ids = new Set(tree.nodes.map(node => node.docId))
  const children = new Map<string, string[]>()
  const parent = new Set<string>()
  const parents = new Map<string, string>()
  for (const { source, target } of tree.composition ?? []) {
    if (!ids.has(source) || !ids.has(target) || source === target) continue
    parent.add(source)
    parents.set(source, target)
    children.set(target, [...(children.get(target) ?? []), source])
  }
  // Order sibling subtrees by their dependencies where possible. An edge
  // between nested nodes orders the immediate subtrees containing them.
  function orderSiblings(siblings: string[]) {
    const set = new Set(siblings)
    function owner(id: string) {
      const visited = new Set<string>()
      while (!set.has(id) && parents.has(id) && !visited.has(id)) {
        visited.add(id); id = parents.get(id)!
      }
      return set.has(id) ? id : undefined
    }
    const successors = new Map(siblings.map(id => [id, new Set<string>()]))
    const degree = new Map(siblings.map(id => [id, 0]))
    for (const edge of tree.edges) {
      const from = owner(edge.source), to = owner(edge.target)
      if (!from || !to || from === to || successors.get(from)!.has(to)) continue
      successors.get(from)!.add(to); degree.set(to, degree.get(to)! + 1)
    }
    const ready = siblings.filter(id => degree.get(id) === 0)
    const result: string[] = []
    while (ready.length) {
      const id = ready.shift()!; result.push(id)
      for (const next of successors.get(id)!) {
        degree.set(next, degree.get(next)! - 1)
        if (!degree.get(next)) ready.push(next)
      }
    }
    return result.length === siblings.length ? result : siblings
  }
  type Item = { id: string; width: number; height: number; children: Item[] }
  function build(id: string, path = new Set<string>()): Item {
    if (path.has(id)) return { id, ...taskNodeSize, children: [] }
    const nested = orderSiblings(children.get(id) ?? []).map(child => build(child, new Set(path).add(id)))
    if (!nested.length) return { id, ...taskNodeSize, children: [] }
    return { id, width: Math.max(taskNodeSize.width, 48 + nested.reduce((sum, item) => sum + item.width, 0) + 34 * (nested.length - 1)),
      height: 96 + Math.max(...nested.map(item => item.height)), children: nested }
  }
  const roots = orderSiblings(tree.nodes.filter(node => !parent.has(node.docId)).map(node => node.docId)).map(id => build(id))
  const positions = new Map<string, Point>()
  function place(item: Item, x: number, y: number) {
    positions.set(item.id, { x, y })
    let offset = x + 24
    for (const child of item.children) { place(child, offset, y + 72); offset += child.width + 34 }
  }
  let x = 0
  for (const root of roots) { place(root, x, 0); x += root.width + 76 }
  // Do not use routes from a flat graph for nested endpoints.
  return { positions, routes: {} as Record<string, Point[]> }
}

export async function layoutGraph(tree: LayoutInput) {
  if (tree.composition?.length) return layoutComposition(tree)
  const links = [
    ...tree.edges.map(edge => ({ ...edge, id: `${edge.source}:${edge.target}` })),

  ]
  const connected = new Set(links.flatMap(edge => [edge.source, edge.target]))
  const positions = new Map<string, Point>()
  const routes: Record<string, Point[]> = {}
  let width = 0
  let bottom = 0

  if (connected.size) {
    engine ??= new ELK({ algorithms: ['layered'] })
    const graph: ElkNode = {
      id: 'tasktree-layout',
      layoutOptions: {
        'elk.algorithm': 'layered',
        'elk.direction': 'RIGHT',
        'elk.edgeRouting': 'ORTHOGONAL',
        'elk.padding': '[top=0,left=0,bottom=0,right=0]',
        'elk.spacing.nodeNode': String(verticalGap),
        'elk.spacing.edgeNode': '14',
        'elk.spacing.componentComponent': '68',
        'elk.layered.spacing.nodeNodeBetweenLayers': String(horizontalGap),
        'elk.layered.spacing.edgeEdgeBetweenLayers': '11',
        'elk.layered.spacing.edgeNodeBetweenLayers': '14',
        'elk.layered.layering.strategy': 'NETWORK_SIMPLEX',
        'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
        'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
        'elk.layered.nodePlacement.bk.fixedAlignment': 'BALANCED',
        'elk.layered.unnecessaryBendpoints': 'false',
        'elk.randomSeed': '1',
      },
      children: tree.nodes.filter(node => connected.has(node.docId)).map(node => ({
        id: node.docId, ...taskNodeSize,
        layoutOptions: { 'elk.portConstraints': 'FIXED_POS' },
        ports: [
          { id: node.docId + '/in', x: 0, y: taskNodeSize.height / 2, width: 0, height: 0,
            layoutOptions: { 'elk.port.side': 'WEST' } },
          { id: node.docId + '/out', x: taskNodeSize.width, y: taskNodeSize.height / 2, width: 0, height: 0,
            layoutOptions: { 'elk.port.side': 'EAST' } },
        ],
      })),
      edges: links.map(edge => ({
        id: edge.id,
        sources: [edge.source + '/out'],
        targets: [edge.target + '/in'],
      })),
    }

    const arranged = await engine.layout(graph)
    for (const node of arranged.children ?? []) {
      if (node.x === undefined || node.y === undefined) throw new Error('自动布局未返回完整的节点坐标。')
      positions.set(node.id, { x: node.x, y: node.y })
      width = Math.max(width, node.x + taskNodeSize.width)
      bottom = Math.max(bottom, node.y + taskNodeSize.height)
    }
    for (const edge of arranged.edges ?? []) {
      const section = edge.sections?.[0]
      if (section && edge.sections?.length === 1) routes[edge.id] = section.bendPoints ?? []
    }
  }

  const isolated = tree.nodes.filter(node => !connected.has(node.docId))
  const stride = taskNodeSize.width + horizontalGap
  const naturalColumns = Math.min(4, Math.ceil(Math.sqrt(isolated.length)))
  const columns = width ? Math.max(1, Math.min(naturalColumns, Math.floor((width + horizontalGap) / stride))) : naturalColumns
  const top = bottom ? bottom + 68 : 0
  isolated.forEach((node, index) => {
    positions.set(node.docId, {
      x: (index % columns) * stride,
      y: top + Math.floor(index / columns) * (taskNodeSize.height + verticalGap),
    })
  })

  return { positions, routes }
}
