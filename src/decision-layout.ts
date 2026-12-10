export interface LogicalPoint { id: string; x: number; y: number; region: string }
export interface PointGroup { id: string; ids: string[]; x: number; y: number; region: string; labelVisible: boolean }
/** Deterministic proximity aggregation. Regions prevent clustering across a boundary. */
export function groupDecisionPoints(points: LogicalPoint[], distance = 18): PointGroup[] {
  const cells = new Map<string, PointGroup[]>()
  const groups: PointGroup[] = []
  const cellKey = (region: string, x: number, y: number) => `${region}:${x}:${y}`
  for (const p of [...points].sort((a, b) => a.id.localeCompare(b.id))) {
    const cx = Math.floor(p.x / distance), cy = Math.floor(p.y / distance)
    let found: PointGroup | undefined
    for (let dx = -1; dx <= 1 && !found; dx++) for (let dy = -1; dy <= 1 && !found; dy++) {
      found = cells.get(cellKey(p.region, cx + dx, cy + dy))?.find(g => Math.hypot(g.x - p.x, g.y - p.y) <= distance)
    }
    if (found) found.ids.push(p.id)
    else {
      const group = { id: `group:${p.id}`, ids: [p.id], x: p.x, y: p.y, region: p.region, labelVisible: true }
      groups.push(group)
      const key = cellKey(p.region, cx, cy)
      if (!cells.has(key)) cells.set(key, [])
      cells.get(key)!.push(group)
    }
  }
  // Labels use a bounded spatial index. Their anchors do not move.
  const occupied = new Set<string>()
  for (const group of groups) {
    const x = Math.floor(group.x / 160), y = Math.floor(group.y / 38)
    const key = `${x}:${y}`
    group.labelVisible = !occupied.has(key)
    occupied.add(key)
  }
  return groups
}
