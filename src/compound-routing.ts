import type { Box, projectCanvas } from './canvas-projection'
import type { Point } from './graph'

type Segment = [Point, Point]
type ProjectedCanvas = ReturnType<typeof projectCanvas>
type Routes = Record<string, Point[]>
type Visit = { x: number; y: number; vertical: boolean; cost: number; score: number; previous?: Visit }
const clearance = 10
const stub = 16
const length = (a: Point, b: Point) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y)
const overlap = (a: number, b: number, c: number, d: number) =>
  Math.max(0, Math.min(Math.max(a,b),Math.max(c,d)) - Math.max(Math.min(a,b),Math.min(c,d)))

function crosses(a: Point, b: Point, r: Box) {
  return a.x === b.x ? a.x > r.x && a.x < r.x + r.width && overlap(a.y,b.y,r.y,r.y+r.height) > 0
    : a.y > r.y && a.y < r.y + r.height && overlap(a.x,b.x,r.x,r.x+r.width) > 0
}

// A* over adjacent obstacle-side lanes (not pixels). Generate intersections on
// demand. Bend and shared-track penalties favor readable direct dependencies.
function connect(start: Point, end: Point, obstacles: Box[], used: Segment[]): Point[] | undefined {
  const s = { x: start.x + stub, y: start.y }, t = { x: end.x - stub, y: end.y }
  const lanes = (values: number[]) => [...new Set(values)].sort((a,b) => a-b)
  const xs = lanes([s.x,t.x,...obstacles.flatMap(r => [r.x,r.x+r.width])])
  const ys = lanes([s.y,t.y,...obstacles.flatMap(r => [r.y,r.y+r.height])])
  const blocked = (a: Point, b: Point) => obstacles.some(r => crosses(a,b,r))
  if (s.y === t.y && s.x <= t.x && !blocked(s,t)) return [start,end]
  const queue: Visit[] = []
  const key = (x: number,y: number,v: boolean) => 2*(y*xs.length+x)+Number(v)
  const best = new Map<number, number>()
  function push(n: Visit) {
    best.set(key(n.x,n.y,n.vertical), n.cost)
    let i = queue.length
    queue.push(n)
    while (i) {
      const p = (i-1) >> 1
      if (queue[p].score <= n.score) break
      queue[i] = queue[p]; i = p
    }
    queue[i] = n
  }
  function pop() {
    const first = queue[0], last = queue.pop()!
    if (!queue.length) return first
    let i = 0
    while (2*i+1 < queue.length) {
      let c = 2*i+1
      if (c+1 < queue.length && queue[c+1].score < queue[c].score) c++
      if (last.score <= queue[c].score) break
      queue[i] = queue[c]; i = c
    }
    queue[i] = last
    return first
  }
  const origin = { x: xs.indexOf(s.x), y: ys.indexOf(s.y) }
  push({ ...origin, vertical: false, cost: 0, score: length(s,t) })
  while (queue.length) {
    const n = pop(), a = { x: xs[n.x], y: ys[n.y] }
    if (n.cost !== best.get(key(n.x,n.y,n.vertical))) continue
    if (a.x === t.x && a.y === t.y) {
      const path: Point[] = [end]
      for (let p: Visit | undefined = n; p; p = p.previous) path.push({ x:xs[p.x], y:ys[p.y] })
      path.push(start); path.reverse()
      // Vue Flow supplies the measured handle coordinates; keep both stubs so
      // small subpixel differences at either end never move a whole lane.
      return path.filter((p,i) => i < 2 || i >= path.length-2 ||
        !(path[i-1].x === p.x && p.x === path[i+1].x || path[i-1].y === p.y && p.y === path[i+1].y))
    }
    for (const [x,y] of [[n.x+1,n.y],[n.x,n.y+1],[n.x,n.y-1],[n.x-1,n.y]]) {
      if (x<0 || y<0 || x>=xs.length || y>=ys.length) continue
      const b = { x: xs[x], y: ys[y] }, vertical = a.x === b.x
      if (blocked(a,b)) continue
      let cost = n.cost + length(a,b) + (vertical !== n.vertical ? 18 : 0)
      for (const [u,v] of used) {
        if (vertical && u.x === v.x && a.x === u.x) cost += 2 * overlap(a.y,b.y,u.y,v.y)
        if (!vertical && u.y === v.y && a.y === u.y) cost += 2 * overlap(a.x,b.x,u.x,v.x)
      }
      if (cost >= (best.get(key(x,y,vertical)) ?? Infinity)) continue
      push({x,y,vertical,cost,score:cost+length(b,t),previous:n})
    }
  }
  // Manually overlapped cards can physically seal a port; never reuse stale bends.
}

export function compoundRoutes(view: ProjectedCanvas) {
  const routes: Record<string,Point[]> = {}
  const used: Segment[] = []
  const box = (id: string) => view.boxes.get(id)!
  const span = (e: {source:string;target:string}) => Math.abs(box(e.target).x - box(e.source).x)
  // Give long shortcuts a track before local branches reserve one.
  for (const {source,target} of [...view.edgeGroups].sort((a,b) => span(b)-span(a))) {
    const allowed = new Set<string>()
    for (const id of [source,target]) {
      let p = view.parent.get(id)
      while (p && !allowed.has(p)) { allowed.add(p); p = view.parent.get(p) }
    }
    const from = box(source), to = box(target)
    const start = {x:from.x+from.width,y:from.y+from.height/2}, end = {x:to.x,y:to.y+to.height/2}
    // A container enclosing a real endpoint may be crossed. Other containers
    // are solid: their children are already protected by their outer border.
    const obstacleIds = view.visible.filter(({docId}) => !allowed.has(docId) &&
      (!view.parent.has(docId) || allowed.has(view.parent.get(docId)!)))
    const exit = {x:start.x+stub, y:start.y}, entry = {x:end.x-stub, y:end.y}
    if (obstacleIds.some(({docId}) => docId !== source && docId !== target &&
        (crosses(start,exit,box(docId)) || crosses(entry,end,box(docId))))) continue
    const obstacles = obstacleIds.map(({docId}) => {
      const r = box(docId)
      return {x:r.x-clearance,y:r.y-clearance,width:r.width+2*clearance,height:r.height+2*clearance}
    })
    const path = connect(start,end,obstacles,used)
    if (!path) continue
    routes[source+':'+target] = path.slice(1,-1)
    for (let i=1; i<path.length; i++) used.push([path[i-1],path[i]])
  }
  return routes
}

// Score the same orthogonal segments the canvas will use. Endpoint junctions
// are not crossings, and a short shared port lead is normal in a fan-out/in.
function routeMetrics(view: ProjectedCanvas, routes: Routes) {
  const drawn: {source: string; target: string; segments: Segment[]}[] = []
  let missing = 0, bends = 0, crossings = 0, shared = 0
  const between = (n: number, a: number, b: number) => n > Math.min(a,b) && n < Math.max(a,b)
  for (const {source,target} of view.edgeGroups) {
    const route = routes[source+':'+target]
    if (!route) { missing++; continue }
    const from = view.boxes.get(source)!, to = view.boxes.get(target)!
    const path = [{x:from.x+from.width,y:from.y+from.height/2}, ...route, {x:to.x,y:to.y+to.height/2}]
    const segments: Segment[] = []
    for (let i=1; i<path.length; i++) {
      const a=path[i-1], b=path[i]
      if (!length(a,b)) continue
      const last = segments.at(-1)
      if (last && (last[0].x === a.x && a.x === b.x || last[0].y === a.y && a.y === b.y)) last[1] = b
      else segments.push([a,b])
    }
    bends += Math.max(0,segments.length-1)
    for (const previous of drawn) {
      for (const [a,b] of segments) for (const [u,v] of previous.segments) {
        if (a.x===b.x && u.x===v.x && a.x===u.x) shared += overlap(a.y,b.y,u.y,v.y)
        else if (a.y===b.y && u.y===v.y && a.y===u.y) {
          const span = overlap(a.x,b.x,u.x,v.x)
          shared += previous.source===source && a.x===path[0].x && u.x===path[0].x ||
            previous.target===target && b.x===path.at(-1)!.x && v.x===path.at(-1)!.x
            ? Math.max(0,span-stub) : span
        } else if (a.x===b.x && u.y===v.y && between(a.x,u.x,v.x) && between(u.y,a.y,b.y) ||
          a.y===b.y && u.x===v.x && between(u.x,a.x,b.x) && between(a.y,u.y,v.y)) crossings++
      }
    }
    drawn.push({source,target,segments})
  }
  return {missing,bends,crossings,shared}
}

/**
 * Try opening a backbone only when a direct top-level task edge bypasses a
 * visible intermediate task (A→D and A→C→D). Reuse a corridor already in
 * ELK's layout rather than spreading all layers or pulling nested boxes apart.
 */
export function straightenShortcuts(view: ProjectedCanvas, base: Routes,
  trial: (moves: Map<string, Point>) => { view: ProjectedCanvas; routes: Routes }) {
  // Bound the optional refinement on large trees. Collision-aware routing
  // remains available; this extra pass is deliberately not used during drag.
  if (view.visible.length > 160 || view.edgeGroups.length > 220) return
  const roots = view.visible.filter(({docId}) => !view.parent.has(docId)).map(({docId}) => docId)
  const leaves = new Set(roots.filter(id => !view.children.has(id)))
  const box = (id: string) => view.boxes.get(id)!
  const forward = new Map<string,Set<string>>()
  for (const {source,target} of view.edgeGroups) {
    const next = forward.get(source) ?? new Set<string>()
    next.add(target); forward.set(source,next)
  }
  const options = view.edgeGroups.filter(({source,target}) => leaves.has(source) && leaves.has(target) &&
    base[source+':'+target]?.length && [...(forward.get(source) ?? [])].some(mid => {
      const x = box(mid).x
      return x > box(source).x+box(source).width && x+box(mid).width < box(target).x && forward.get(mid)?.has(target)
    })).sort((a,b) => box(b.target).x-box(b.source).x - (box(a.target).x-box(a.source).x))
  let baseline: ReturnType<typeof routeMetrics> | undefined
  for (const {source,target} of options.slice(0,2)) {
    const a = box(source), b = box(target), left = a.x+a.width, right = b.x
    const others = roots.filter(id => id!==source && id!==target).map(box)
    const intervals = others.filter(r => r.x<right && r.x+r.width>left)
      .map(r => [r.y-clearance,r.y+r.height+clearance]).sort((p,q) => p[0]-q[0])
    // Interior gaps only: no new perimeter, no movement of other cards.
    const gaps: number[] = []
    let occupiedUntil = intervals[0]?.[1] ?? 0
    for (const [top,bottom] of intervals.slice(1)) {
      if (top-occupiedUntil >= 8) gaps.push((top+occupiedUntil)/2)
      occupiedUntil = Math.max(occupiedUntil,bottom)
    }
    const ay = a.y+a.height/2, by = b.y+b.height/2
    const inBetween = gaps.filter(y => y>=Math.min(ay,by) && y<=Math.max(ay,by))
    inBetween.sort((p,q) => Math.abs(p-(ay+by)/2)-Math.abs(q-(ay+by)/2))
    const sameColumn = (own: Box, other: Box) => own.x<other.x+other.width && own.x+own.width>other.x
    const valid = (own: Box,y: number) => others.every(other => !sameColumn(own,other) ||
      (own.y<other.y ? y+own.height+clearance<=other.y : y>=other.y+other.height+clearance))
    const y = inBetween.find(lane => valid(a,lane-a.height/2) && valid(b,lane-b.height/2))
    if (y===undefined) continue
    const moves = new Map([[source,{x:a.x,y:y-a.height/2}], [target,{x:b.x,y:y-b.height/2}]])
    const candidate = trial(moves)
    if (candidate.routes[source+':'+target]?.length!==0) continue
    baseline ??= routeMetrics(view,base)
    const next = routeMetrics(candidate.view,candidate.routes)
    if (next.missing<=baseline.missing && next.crossings<=baseline.crossings &&
        next.shared<=baseline.shared+1 && next.bends<baseline.bends) return {moves,routes:candidate.routes}
  }
}
