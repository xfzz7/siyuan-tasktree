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

export async function layoutGraph(tree: LayoutInput) {
  const links = [
    ...tree.edges.map(edge => ({ ...edge, id: `${edge.source}:${edge.target}` })),
    ...(tree.composition ?? []).map(edge => ({ ...edge, id: compositionEdgeId(edge) })),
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
