import type { Box, projectCanvas } from './canvas-projection'
import type { Point } from './graph'

type Segment = [Point, Point]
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

export function compoundRoutes(view: ReturnType<typeof projectCanvas>) {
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
    const obstacles = view.visible.filter(({docId}) => !allowed.has(docId) &&
      (!view.parent.has(docId) || allowed.has(view.parent.get(docId)!))).map(({docId}) => {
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
