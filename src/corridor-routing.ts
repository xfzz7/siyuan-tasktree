import type { Box } from './canvas-projection'
import type { Point } from './graph'

// A diagram-wide bounding volume hierarchy avoids expanding every obstacle's
// X/Y coordinates into a Cartesian grid. Oversized containers occupy one leaf.
type Item = { id: string; box: Box }
type Bounds = { x: number; y: number; right: number; bottom: number }
type Tree = Bounds & ({ items: Item[] } | { a: Tree; b: Tree })
type Query = (a: Point, b: Point, skip: Set<string>, margin: number) => Box | undefined

export function obstacleIndex(items: Item[]): Query {
  function build(slice: Item[]): Tree {
    let x=Infinity, y=Infinity, right=-Infinity, bottom=-Infinity
    for (const {box:r} of slice) {
      x=Math.min(x,r.x); y=Math.min(y,r.y); right=Math.max(right,r.x+r.width); bottom=Math.max(bottom,r.y+r.height)
    }
    const bounds={x,y,right,bottom}
    if (slice.length<=8) return {...bounds,items:slice.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0)}
    const axis=right-x>=bottom-y?'x':'y'
    slice.sort((a,b)=>a.box[axis]-b.box[axis] || (a.id<b.id?-1:a.id>b.id?1:0))
    const mid=slice.length>>>1
    return {...bounds,a:build(slice.slice(0,mid)),b:build(slice.slice(mid))}
  }
  const root=build(items.slice())
  return (a,b,skip,m) => {
    if (a.x===b.x && a.y===b.y) return
    const x=Math.min(a.x,b.x), right=Math.max(a.x,b.x), y=Math.min(a.y,b.y), bottom=Math.max(a.y,b.y)
    function hit(node: Tree): Box | undefined {
      if (right<=node.x-m || x>=node.right+m || bottom<=node.y-m || y>=node.bottom+m) return
      if (!('items' in node)) return hit(node.a) ?? hit(node.b)
      for (const {id,box:r} of node.items) {
        if (!skip.has(id) && right>r.x-m && x<r.x+r.width+m && bottom>r.y-m && y<r.y+r.height+m) return r
      }
    }
    return hit(root)
  }
}

// Try a fixed number of orthogonal corridors, never an unbounded point grid.
// Checked branches retain port leads; impossible/overlapped geometry falls back
// to the live handle-to-handle renderer, never a path from a previous position.
export function corridorBends(s: Point,t: Point,skip: Set<string>,hit: Query,margin: number) {
  const blockers=new Set<Box>()
  const viaX=(x:number)=>[s,{x,y:s.y},{x,y:t.y},t]
  const viaY=(y:number)=>[s,{x:s.x,y},{x:t.x,y},t]
  function free(points:Point[]) {
    for (let i=1;i<points.length;i++) {
      const blocker=hit(points[i-1],points[i],skip,margin)
      if (blocker) {blockers.add(blocker); return false}
    }
    return true
  }
  if (s.y===t.y && s.x<=t.x && free([s,t])) return [s,t]
  for (const points of [viaX((s.x+t.x)/2),viaY((s.y+t.y)/2),viaX(s.x),viaX(t.x),
    viaY(s.y+(t.y-s.y)/4),viaY(t.y-(t.y-s.y)/4)]) {
    if (free(points)) return points
  }
  const xs=new Set<number>(), ys=new Set<number>()
  for (const r of blockers) {
    xs.add(r.x-margin); xs.add(r.x+r.width+margin)
    ys.add(r.y-margin); ys.add(r.y+r.height+margin)
  }
  // Prefer the shortest available detour, including backward edges.
  const distance=(a:number,b:number,lane:number)=>Math.abs(a-lane)+Math.abs(b-lane)
  const detours=[...ys].map(y=>({len:distance(s.y,t.y,y)+Math.abs(s.x-t.x),points:viaY(y)}))
    .concat([...xs].map(x=>({len:distance(s.x,t.x,x)+Math.abs(s.y-t.y),points:viaX(x)})))
  for (const {points} of detours.sort((a,b)=>a.len-b.len)) if (free(points)) return points
  // A wraparound dependency (last card of one row to the first of another)
  // may need to leave *both* crowded columns before crossing a free row.
  const exitX=s.x+32, entryX=t.x-32
  for (const y of ys) {
    const points=[s,{x:exitX,y:s.y},{x:exitX,y},{x:entryX,y},{x:entryX,y:t.y},t]
    if (free(points)) return points
  }
}
