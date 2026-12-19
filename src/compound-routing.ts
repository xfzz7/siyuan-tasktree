import { corridorBends, obstacleIndex } from './corridor-routing.ts'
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

const edgeKey = (edge: {source: string; target: string}) => edge.source + ':' + edge.target
const compareKeys = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const middle = (box: Box) => box.y + box.height / 2

export type SharedPort = { inner: Point; outer: Point; edgeKeys: string[] }
type DependencyPort = {
  source: Point; target: Point; sourceOffset: number; targetOffset: number
  sharedSource?: SharedPort; bundledTarget?: SharedPort; approach: number
}

export function dependencyPorts(view: ProjectedCanvas) {
  const ports = new Map<string, DependencyPort>()
  for (const edge of view.edgeGroups) {
    const from = view.boxes.get(edge.source)!, to = view.boxes.get(edge.target)!
    ports.set(edgeKey(edge), { source: { x: from.x + from.width, y: middle(from) },
      target: { x: to.x, y: middle(to) }, sourceOffset: 0, targetOffset: 0, approach: stub })
  }
  for (const side of ['source', 'target'] as const) {
    const peer = side === 'source' ? 'target' : 'source'
    const buckets = new Map<string, typeof view.edgeGroups>()
    for (const edge of view.edgeGroups) {
      const bucket = buckets.get(edge[side])
      if (bucket) bucket.push(edge)
      else buckets.set(edge[side], [edge])
    }
    for (const [id, edges] of buckets) {
      if (edges.length < 2) continue
      const box = view.boxes.get(id)!
      const radius = box.height / 2 - 12
      const shared = side === 'source' || (edges.length - 1) * 12 > radius * 2
      if (shared) {
        const inner = { x: side === 'source' ? box.x+box.width : box.x, y: middle(box) }
        const outer = { x: inner.x+(side === 'source' ? 24 : -24), y: inner.y }
        const edgeKeys = edges.map(edgeKey).sort(compareKeys)
        const corridor = { inner, outer, edgeKeys }
        for (const key of edgeKeys) {
          const port = ports.get(key)!
          if (side === 'source') port.sharedSource = corridor
          else port.bundledTarget = corridor
        }
        continue
      }
      const dy = (edge: typeof edges[number]) => middle(view.boxes.get(edge[peer])!) - middle(box)
      const distance = (edge: typeof edges[number]) => Math.abs(box.x-view.boxes.get(edge[peer])!.x)
      // For equal-height predecessors, leave the center to the nearby chain.
      // The long bypass uses the upper slot rather than sharing its approach.
      edges.sort((a,b) => dy(a) - dy(b) || distance(b)-distance(a) || compareKeys(edgeKey(a),edgeKey(b)))
      const primary = edges.reduce((best, edge, i) => Math.abs(dy(edge)) < Math.abs(dy(edges[best])) ||
        Math.abs(dy(edge))===Math.abs(dy(edges[best])) && distance(edge)<distance(edges[best]) ? i : best, 0)
      // Keep the straightest connection centered when the card has room. For
      // other small groups use the full available side.
      const step = 12
      const origin = step * Math.max(primary, edges.length - primary - 1) <= radius
        ? primary : (edges.length - 1) / 2
      const spacing = Math.min(step, radius / Math.max(origin, edges.length - origin - 1))
      edges.forEach((edge,i) => {
        const port = ports.get(edgeKey(edge))!
        const offset = (i-origin)*spacing
        port[side].y += offset
        port.targetOffset = offset
        port.approach = edges.length===2 ? 28 : i===0 ? 50 : 40
      })
    }
  }
  return ports
}

function congestion(a: Point, b: Point, used: Segment[]) {
  let cost = 0
  const vertical = a.x === b.x
  for (const [u,v] of used) {
    const otherVertical = u.x === v.x
    if (vertical === otherVertical) {
      const distance = Math.abs(vertical ? a.x-u.x : a.y-u.y)
      if (distance < 10) {
        const span = vertical ? overlap(a.y,b.y,u.y,v.y) : overlap(a.x,b.x,u.x,v.x)
        cost += span * (10-distance)/4
      }
    } else {
      const [p,q,r,s] = vertical ? [a,b,u,v] : [u,v,a,b]
      // Include bends touching another track, not just strict intersections.
      if (p.x >= Math.min(r.x,s.x) && p.x <= Math.max(r.x,s.x) &&
          r.y >= Math.min(p.y,q.y) && r.y <= Math.max(p.y,q.y)) cost += 45
    }
  }
  return cost
}

// A* over adjacent obstacle-side lanes (not pixels). Generate intersections on
// demand. Bend and shared-track penalties favor readable direct dependencies.
function connect(start: Point, end: Point, s: Point, t: Point, obstacles: Box[], used: Segment[]): Point[] | undefined {
  const lanes = (values: number[]) => [...new Set(values)].sort((a,b) => a-b)
  // Add candidate tracks near both ports and in the central corridor. Only
  // obstacle sides plus a fixed number of lanes are needed per edge.
  const xs = lanes([s.x,t.x,s.x+12,t.x-12,(s.x+t.x)/2, ...(t.x-s.x > 96 ? [s.x+(t.x-s.x)/4,t.x-(t.x-s.x)/4] : []),...obstacles.flatMap(r => [r.x,r.x+r.width])])
  const ys = lanes([s.y,t.y,s.y-12,s.y+12,t.y-12,t.y+12,...obstacles.flatMap(r => [r.y,r.y+r.height])])
  const blocked = (a: Point, b: Point) => obstacles.some(r => crosses(a,b,r))
  if (s.y === t.y && s.x <= t.x && !blocked(s,t) && !congestion(s,t,used)) return [start,end]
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
  // Even a small, manually overlapped diagram must not monopolize an input turn.
  let visitsLeft=1800
  while (queue.length && visitsLeft-- > 0) {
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
      const cost = n.cost + length(a,b) + (vertical !== n.vertical ? 18 : 0) + congestion(a,b,used)
      if (cost >= (best.get(key(x,y,vertical)) ?? Infinity)) continue
      push({x,y,vertical,cost,score:cost+length(b,t),previous:n})
    }
  }
  // Manually overlapped cards can physically seal a port; never reuse stale bends.
}

// Keep exhaustive congestion scoring for inspectable, small diagrams only.
// Above either bound both initial rendering and automatic layout use the same
// fixed-candidate router; the expensive Cartesian-grid search is never entered.
export const detailedRouting = (view: ProjectedCanvas) => view.visible.length <= 18 &&
  view.edgeGroups.length <= 24 && view.visible.length * view.edgeGroups.length <= 288
// Tiny examples can be drawn precisely on the first paint without a preview.
export const immediateRouting = (view: ProjectedCanvas) => view.visible.length <= 9 && view.edgeGroups.length <= 10

function* corridorSteps(view: ProjectedCanvas, ports: ReturnType<typeof dependencyPorts>) {
  const hit=obstacleIndex(view.visible.map(n=>({id:n.docId,box:view.boxes.get(n.docId)!})))
  const routes: Routes={}
  for (const {source,target} of view.edgeGroups) {
    const ancestors=new Set<string>()
    for (const id of [source,target]) {
      let p=view.parent.get(id)
      while (p && !ancestors.has(p)) {ancestors.add(p); p=view.parent.get(p)}
    }
    const key=edgeKey({source,target})
    const {source:start,target:end,sharedSource,bundledTarget,approach}=ports.get(key)!
    const exit=sharedSource?.outer ?? {x:start.x+stub,y:start.y}
    const d=Math.max(stub,Math.min(approach,end.x-exit.x-10))
    const skipLeads=new Set([...ancestors,source,target])
    const entry=bundledTarget?.outer ?? [d,stub].map(n=>({x:end.x-n,y:end.y})).find(p=>!hit(p,end,skipLeads,0))
    if (entry && !hit(start,exit,skipLeads,0) && !hit(entry,end,skipLeads,0)) {
      const bends=corridorBends(exit,entry,ancestors,hit,clearance)
      if (bends) routes[key]=bends
    }
    yield
  }
  return routes
}

// A frame can always use live endpoints. Complete only the current view;
// yield to input/paint between batches instead of running on open/drag-stop.
export async function cooperativeRoutes(view: ProjectedCanvas, ports: ReturnType<typeof dependencyPorts>,
    current = () => true, yieldTurn = () => new Promise<void>(r=>setTimeout(r,0))) {
  await yieldTurn()
  const steps=routeSteps(view,ports)
  while (current()) {
    const until=performance.now()+6
    let batch=64
    do {
      const step=steps.next()
      if (step.done) return step.value
    } while (--batch && performance.now()<until)
    await yieldTurn()
  }
}

function* routeSteps(view: ProjectedCanvas, ports: ReturnType<typeof dependencyPorts>) {
  if (!detailedRouting(view)) return yield* corridorSteps(view,ports)
  const routes: Record<string,Point[]> = {}
  const used: Segment[] = []
  const box = (id: string) => view.boxes.get(id)!
  const span = (e: {source:string;target:string}) => Math.abs(box(e.target).x - box(e.source).x)
  const axial = (e: {source:string;target:string}) => {
    const {source,target} = ports.get(edgeKey(e))!
    return Math.abs(source.y-target.y)<0.05 && source.x<target.x
  }
  // Give adjacent, naturally aligned tasks the unobstructed axis first.
  // Long detours must route around that axis instead of turning it into a bypass.
  for (const {source,target} of [...view.edgeGroups].sort((a,b) =>
    Number(axial(b))-Number(axial(a)) || (axial(a) ? span(a)-span(b) : span(b)-span(a)) || compareKeys(edgeKey(a),edgeKey(b)))) {
    yield
    const allowed = new Set<string>()
    for (const id of [source,target]) {
      let p = view.parent.get(id)
      while (p && !allowed.has(p)) { allowed.add(p); p = view.parent.get(p) }
    }
    const { source: start, target: end, sharedSource, bundledTarget, approach } = ports.get(edgeKey({source,target}))!
    // A container enclosing a real endpoint may be crossed. Other containers
    // are solid: their children are already protected by their outer border.
    const obstacleIds = view.visible.filter(({docId}) => !allowed.has(docId) &&
      (!view.parent.has(docId) || allowed.has(view.parent.get(docId)!)))
    const exit = sharedSource?.outer ?? {x:start.x+stub, y:start.y}
    const clearLead = (a: Point,b: Point) => !obstacleIds.some(({docId}) => docId !== source && docId !== target &&
        crosses(a,b,box(docId)))
    const gap = end.x-start.x
    // Prefer a readable straight run into distinct arrows, but don't demand
    // space a manually compressed/backward layout doesn't actually have.
    const distance = Math.max(stub, Math.min(approach, gap-(exit.x-start.x)-10))
    const entry = bundledTarget?.outer ?? [distance,stub].map(x=>({x:end.x-x,y:end.y})).find(p=>clearLead(p,end))
    if (!entry || !clearLead(start,exit) || !clearLead(entry,end)) continue
    const obstacles = obstacleIds.map(({docId}) => {
      const r = box(docId)
      return {x:r.x-clearance,y:r.y-clearance,width:r.width+2*clearance,height:r.height+2*clearance}
    })
    const path = connect(start,end,exit,entry,obstacles,used)
    if (!path) continue
    routes[source+':'+target] = path.slice(1,-1)
    for (let i=1; i<path.length; i++) used.push([path[i-1],path[i]])
  }
  return routes
}

export function compoundRoutes(view: ProjectedCanvas, ports=dependencyPorts(view)) {
  const steps=routeSteps(view,ports)
  for (;;) { const step=steps.next(); if (step.done) return step.value }
}

// A crossing can be unavoidable when task order is reversed on the two
// sides of an obstacle. Leave a gap in the vertical track rather than
// suggesting a dependency junction. Gaps only apply to the drawn centreline.
export type RouteGaps = Record<number, number[]>
export function dependencyCrossingGaps(ports: ReturnType<typeof dependencyPorts>, routes: Routes) {
  const gaps = new Map<string, RouteGaps>()
  const vertical: { key: string; index: number; top: number; bottom: number; x: number }[] = []
  const horizontal: { key: string; y: number; left: number; right: number }[] = []
  for (const [key, port] of ports) {
    const bends = routes[key]
    if (!bends) continue
    const path = [port.source, ...bends, port.target]
    for (let i=1; i<path.length; i++) {
      const a = path[i-1], b = path[i]
      if (a.x===b.x && a.y!==b.y) vertical.push({key, index:i, x:a.x, top:Math.min(a.y,b.y), bottom:Math.max(a.y,b.y)})
      if (a.y===b.y && a.x!==b.x) horizontal.push({key, y:a.y, left:Math.min(a.x,b.x), right:Math.max(a.x,b.x)})
    }
  }
  horizontal.sort((a,b) => a.y-b.y)
  // Gaps are decoration, not dependencies. Dense all-to-all crossings can
  // otherwise make this sweep quadratic even after efficient path planning.
  let candidatesLeft=32_000
  for (const v of vertical) {
    let first = 0, last = horizontal.length
    while (first < last) {
      const mid = (first+last) >>> 1
      if (horizontal[mid].y <= v.top+6) first = mid+1
      else last = mid
    }
    for (let i=first; i<horizontal.length && horizontal[i].y < v.bottom-6; i++) {
      if (--candidatesLeft<0) return gaps
      const h = horizontal[i]
      if (h.key===v.key || h.left >= v.x || h.right <= v.x) continue
      let edge = gaps.get(v.key)
      if (!edge) { edge = {}; gaps.set(v.key,edge) }
      ;(edge[v.index] ??= []).push(h.y)
    }
  }
  return gaps
}

// Score the same orthogonal segments the canvas will use. Endpoint junctions
// are not crossings, and a short shared port lead is normal in a fan-out/in.
export function routeMetrics(view: ProjectedCanvas, routes: Routes) {
  const drawn: {source: string; target: string; segments: Segment[]}[] = []
  let missing = 0, bends = 0, crossings = 0, shared = 0, near = 0, falseJunctions = 0, shortApproach = 0
  const between = (n: number, a: number, b: number) => n > Math.min(a,b) && n < Math.max(a,b)
  const ports = dependencyPorts(view)
  for (const {source,target} of view.edgeGroups) {
    const route = routes[source+':'+target]
    if (!route) { missing++; continue }
    const {source: start, target: end} = ports.get(edgeKey({source,target}))!
    const path = [start, ...route, end]
    const segments: Segment[] = []
    for (let i=1; i<path.length; i++) {
      const a=path[i-1], b=path[i]
      if (!length(a,b)) continue
      const last = segments.at(-1)
      if (last && (last[0].x === a.x && a.x === b.x || last[0].y === a.y && a.y === b.y)) last[1] = b
      else segments.push([a,b])
    }
    bends += Math.max(0,segments.length-1)
    const last = segments.at(-1)
    const minimum = ports.get(edgeKey({source,target}))!.approach
    if (minimum>stub) shortApproach += Math.max(0,minimum-(last ? length(...last) : 0))
    for (const previous of drawn) {
      for (const [a,b] of segments) for (const [u,v] of previous.segments) {
        const av=a.x===b.x, uv=u.x===v.x
        if (av===uv) {
          const distance = av ? Math.abs(a.x-u.x) : Math.abs(a.y-u.y)
          const span = av ? overlap(a.y,b.y,u.y,v.y) : overlap(a.x,b.x,u.x,v.x)
          const intended = !av && (previous.source===source && a.x===path[0].x && u.x===path[0].x ||
            previous.target===target && b.x===path.at(-1)!.x && v.x===path.at(-1)!.x)
          if (!distance) shared += intended ? Math.max(0,span-24) : span
          else if (distance<10) near += span*(10-distance)/10
        } else {
          const [p,q,r,s] = av ? [a,b,u,v] : [u,v,a,b]
          const xInside = between(p.x,r.x,s.x), yInside = between(r.y,p.y,q.y)
          if (xInside && yInside) crossings++
          else if (previous.source!==source && previous.target!==target &&
              (xInside && (r.y===p.y || r.y===q.y) || yInside && (p.x===r.x || p.x===s.x))) falseJunctions++
        }
      }
    }
    drawn.push({source,target,segments})
  }
  return {missing,bends,crossings,shared,near,falseJunctions,shortApproach}
}
