export interface LogicalPoint { id: string; x: number; y: number; region: string }
export interface PointGroup { id: string; ids: string[]; x: number; y: number; region: string; labelVisible: boolean }
/** Deterministic proximity aggregation. Regions prevent clustering across a boundary. */
export function groupDecisionPoints(points: LogicalPoint[], distance = 32): PointGroup[] {
  const cells = new Map<string, PointGroup[]>()
  const groups: PointGroup[] = []
  const cellKey = (region: string, x: number, y: number) => `${region}:${x}:${y}`
  for (const p of [...points].sort((a, b) => a.id.localeCompare(b.id))) {
    const cx = Math.floor(p.x / distance), cy = Math.floor(p.y / distance)
    let found: PointGroup | undefined
    for (let dx = -1; dx <= 1 && !found; dx++) for (let dy = -1; dy <= 1 && !found; dy++) {
      found = cells.get(cellKey(p.region, cx + dx, cy + dy))?.find(g => Math.max(Math.abs(g.x - p.x), Math.abs(g.y - p.y)) <= distance)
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
  // Occupy every grid cell touched by the label, including adjacent cells.
  // Reserve markers first so a label cannot cover another clickable point.
  const occupied = new Set<string>()
  function cellsFor(x: number, y: number, halfWidth: number, halfHeight = 15) {
    const keys: string[] = []
    for (let i = Math.floor((x - halfWidth) / 16); i <= Math.floor((x + halfWidth) / 16); i++)
      for (let j = Math.floor((y - halfHeight) / 4); j <= Math.floor((y + halfHeight) / 4); j++) keys.push(`${i}:${j}`)
    return keys
  }
  for (const g of groups) for (const key of cellsFor(g.x, g.y, 15)) occupied.add(key)
  for (const g of groups) {
    const keys = cellsFor(g.x, g.y + 32, 86, 13)
    g.labelVisible = !keys.some(key => occupied.has(key))
    if (g.labelVisible) for (const key of keys) occupied.add(key)
  }
  return groups
}
