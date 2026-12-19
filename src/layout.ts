import ELK from 'elkjs/lib/elk.bundled.js'
import type { ElkNode } from 'elkjs/lib/elk-api.js'
import { projectCanvas } from './canvas-projection.ts'
import { cooperativeRoutes, dependencyPorts, detailedRouting, routeMetrics } from './compound-routing.ts'
import type { TaskTree } from './graph'
import { readingLanes } from './reading-lanes.ts'

export const taskNodeSize = { width: 192, height: 62 }
type Point = { x: number; y: number }
type LayoutInput = {
  nodes: { docId: string; x?: number; y?: number; title?: string }[]
  edges: { source: string; target: string }[]
  composition?: { source: string; target: string }[]
  collapsed?: string[]
  childPositions?: Record<string, Point>
}

export const compositionEdgeId = (edge: { source: string; target: string }) =>
  `composition:${edge.source}:${edge.target}`

const verticalGap = 34
const horizontalGap = 76
let engine: InstanceType<typeof ELK> | undefined

// Lay out visible sibling groups bottom-up. Cross-container edges are projected
// onto siblings at their lowest common parent; these are layout-only edges.
async function layoutComposition(tree: LayoutInput) {
  const input = { ...tree, id: '', name: '', nodes: tree.nodes.map(n => ({ ...n, title: n.title ?? n.docId, x: n.x ?? 0, y: n.y ?? 0 })), edges: tree.edges.map(e => ({ ...e, kind: 'soft' as const })) } as TaskTree
  const projection = projectCanvas(input)
  const visible = new Set(projection.visible.map(node => node.docId))
  const parent = projection.parent
  const visibleChildren = (id: string) => (projection.children.get(id) ?? []).filter(child => visible.has(child))
  const roots = projection.visible.filter(node => !parent.has(node.docId)).map(node => node.docId)
  const sizes = new Map<string, { width: number; height: number }>()
  const local = new Map<string, Point>()
  engine ??= new ELK({ algorithms: ['layered'] })
  const edges = projection.edgeGroups

  async function group(ids: string[]) {
    if (!ids.length) return { width: 0, height: 0 }
    const members = new Set(ids)
    function owner(id: string) {
      const seen = new Set<string>()
      while (!members.has(id) && parent.has(id) && !seen.has(id)) { seen.add(id); id = parent.get(id)! }
      return members.has(id) ? id : undefined
    }
    const links = new Map<string, { source: string; target: string }>()
    for (const edge of edges) {
      const source = owner(edge.source), target = owner(edge.target)
      if (source && target && source !== target) links.set(`${source}:${target}`, { source, target })
    }
    // Isolated siblings are packed into rows instead of a single long strip.
    const connected = new Set([...links.values()].flatMap(edge => [edge.source, edge.target]))
    let width = 0, height = 0
    if (connected.size) {
      const graph: ElkNode = { id: 'group', layoutOptions: {
        'elk.algorithm': 'layered', 'elk.direction': 'RIGHT', 'elk.edgeRouting': 'ORTHOGONAL',
        'elk.padding': '[top=0,left=0,bottom=0,right=0]', 'elk.spacing.nodeNode': '34',
        'elk.layered.spacing.nodeNodeBetweenLayers': '76', 'elk.randomSeed': '1',
      }, children: ids.filter(id => connected.has(id)).map(id => ({ id, ...sizes.get(id)! })),
      edges: [...links].map(([id, edge]) => ({ id, sources: [edge.source], targets: [edge.target] })) }
      const result = await engine!.layout(graph)
      for (const node of result.children ?? []) {
        if (node.x === undefined || node.y === undefined) throw new Error('自动布局未返回完整的节点坐标。')
        local.set(node.id, { x: node.x, y: node.y })
        const size = sizes.get(node.id)!
        width = Math.max(width, node.x + size.width); height = Math.max(height, node.y + size.height)
      }
    }
    const isolated = ids.filter(id => !connected.has(id))
    if (isolated.length) {
      const columns = Math.max(1, Math.ceil(Math.sqrt(isolated.length)))
      const startY = height ? height + 34 : 0
      let rowY = startY, rowHeight = 0, x = 0
      isolated.forEach((id, i) => {
        if (i && i % columns === 0) { rowY += rowHeight + 34; rowHeight = 0; x = 0 }
        const size = sizes.get(id)!
        local.set(id, { x, y: rowY }); x += size.width + 34
        width = Math.max(width, x - 34); rowHeight = Math.max(rowHeight, size.height)
        height = Math.max(height, rowY + rowHeight)
      })
    }
    return { width, height }
  }
  async function measure(id: string): Promise<void> {
    const children = visibleChildren(id)
    for (const child of children) await measure(child)
    if (!children.length) { sizes.set(id, { ...taskNodeSize }); return }
    const bounds = await group(children)
    sizes.set(id, { width: Math.max(taskNodeSize.width, bounds.width + 48), height: Math.max(taskNodeSize.height, bounds.height + 96) })
  }
  for (const id of roots) await measure(id)
  await group(roots)
  const positions = new Map<string, Point>()
  function place(id: string, offset: Point) {
    const point = local.get(id)!
    const absolute = { x: point.x + offset.x, y: point.y + offset.y }
    positions.set(id, absolute)
    for (const child of visibleChildren(id)) place(child, { x: absolute.x + 24, y: absolute.y + 72 })
    // Move hidden descendants with their collapsed ancestor, retaining their
    // previous internal positions for a subsequent expand.
    if (tree.collapsed?.includes(id)) {
      const old = projection.boxes.get(id)!
      const dx = absolute.x - old.x, dy = absolute.y - old.y
      function moveHidden(parentId: string) {
        for (const child of projection.children.get(parentId) ?? []) {
          const previous = projection.positions.get(child)!
          positions.set(child, { x: previous.x + dx, y: previous.y + dy })
          moveHidden(child)
        }
      }
      moveHidden(id)
    }
  }
  for (const id of roots) place(id, { x: 0, y: 0 })
  function canvas(at: Map<string, Point>) {
    return projectCanvas({ ...input, nodes: input.nodes.map(node => ({ ...node, ...at.get(node.docId) })),
      childPositions: Object.fromEntries(at) })
  }
  let view = canvas(positions)
  const plan = async (canvas: typeof view) => await cooperativeRoutes(canvas,dependencyPorts(canvas)) ?? {}
  let routes=await plan(view)
  if (!detailedRouting(view)) return {positions,routes}
  // Bounded post-layout refinement. ELK still owns layer/column ordering,
  // composition packing and the unconstrained fallback for general graphs.
  const rootsNow = view.visible.filter(node=>!view.parent.has(node.docId)).map(node=>node.docId)
  const height = (state: typeof view) => Math.max(...rootsNow.map(id=>{
    const b = state.boxes.get(id)!
    return b.y+b.height
  }))
  const score = (metrics: ReturnType<typeof routeMetrics>) =>
    metrics.falseJunctions*60+metrics.crossings*26+metrics.shared+metrics.near+metrics.shortApproach*2+metrics.bends
  let baseline = routeMetrics(view,routes)
  for (const lane of readingLanes(view).slice(0,4)) {
    const trial = new Map(positions)
    for (const [id,offset] of lane.shifts) {
      const subtree=[id]
      for (let i=0;i<subtree.length;i++) {
        const child=subtree[i], point=positions.get(child)!
        trial.set(child,{x:point.x,y:point.y+offset.y})
        subtree.push(...(view.children.get(child) ?? []))
      }
    }
    const next = canvas(trial)
    if (height(next)>height(view)+120) continue
    const overlap = rootsNow.some((id,index)=>rootsNow.slice(index+1).some(other=>{
      const a=next.boxes.get(id)!, b=next.boxes.get(other)!
      return a.x<b.x+b.width && b.x<a.x+a.width && a.y<b.y+b.height+10 && b.y<a.y+a.height+10
    }))
    if (overlap) continue
    const nextRoutes=await plan(next), quality=routeMetrics(next,nextRoutes)
    if (quality.missing>baseline.missing || quality.falseJunctions>baseline.falseJunctions ||
        score(quality)>score(baseline)+lane.chain.length*18) continue
    for (const [id,point] of trial) positions.set(id,point)
    view=next; routes=nextRoutes; baseline=quality
  }
  return {positions,routes}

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
