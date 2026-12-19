import type { projectCanvas } from './canvas-projection'
import type { Point } from './graph'

type Canvas = ReturnType<typeof projectCanvas>

// A reading lane is a visual aid, not task priority or a computed critical
// path. Use only a unique longest chain of real, same-level ordinary tasks.
export function readingLanes(view: Canvas) {
  const roots = view.visible.filter(node => !view.parent.has(node.docId)).map(node => node.docId).sort()
  const rootOf = (id: string) => {
    const seen = new Set<string>()
    while (view.parent.has(id) && !seen.has(id)) { seen.add(id); id = view.parent.get(id)! }
    return id
  }
  const next = new Map(roots.map(id => [id,new Set<string>()]))
  const neighbors = new Map(roots.map(id => [id,new Set<string>()]))
  const real = new Map(roots.map(id => [id,new Set<string>()]))
  for (const edge of view.edgeGroups) {
    const a = rootOf(edge.source), b = rootOf(edge.target)
    if (a === b || !next.has(a) || !next.has(b)) continue
    next.get(a)!.add(b)
    neighbors.get(a)!.add(b)
    neighbors.get(b)!.add(a)
    if (a===edge.source && b===edge.target && !view.children.has(a) && !view.children.has(b)) real.get(a)!.add(b)
  }
  const outgoing = new Map<string,typeof view.edgeGroups>()
  const hasIncoming = new Set(view.edgeGroups.map(edge=>edge.target))
  for (const edge of view.edgeGroups) {
    const previous = outgoing.get(edge.source)
    if (previous) previous.push(edge)
    else outgoing.set(edge.source,[edge])
  }
  const box = (id: string) => view.boxes.get(id)!
  const seen = new Set<string>()
  const lanes: { chain: string[]; shifts: Map<string,Point> }[] = []
  for (const root of roots) {
    if (seen.has(root)) continue
    const ids = [root]
    seen.add(root)
    for (let i=0;i<ids.length;i++) for (const n of neighbors.get(ids[i])!) {
      if (!seen.has(n)) { seen.add(n); ids.push(n) }
    }
    if (ids.length<3) continue
    const indegree = new Map(ids.map(id => [id,0]))
    for (const id of ids) for (const n of next.get(id)!) indegree.set(n,indegree.get(n)!+1)
    const order = ids.filter(id=>!indegree.get(id))
    for (let i=0;i<order.length;i++) for (const n of next.get(order[i])!) {
      indegree.set(n,indegree.get(n)!-1)
      if (!indegree.get(n)) order.push(n)
    }
    if (order.length!==ids.length) continue
    const best = new Map(ids.map(id=>[id,{length:1,ways:1,previous:undefined as string|undefined}]))
    for (const id of order) for (const n of real.get(id)!) {
      if (box(id).x+box(id).width >= box(n).x) continue
      const from=best.get(id)!, to=best.get(n)!
      if (from.length+1>to.length) best.set(n,{length:from.length+1,ways:from.ways,previous:id})
      else if (from.length+1===to.length) to.ways=Math.min(2,to.ways+from.ways)
    }
    const longest = Math.max(...[...best.values()].map(x=>x.length))
    const ends = ids.filter(id=>best.get(id)!.length===longest)
    if (longest<3 || ends.length!==1 || best.get(ends[0])!.ways!==1) continue
    const chain: string[] = []
    for (let id: string|undefined=ends[0];id;id=best.get(id)!.previous) chain.unshift(id)
    const branch = ids.filter(id=>!chain.includes(id))
    const top = Math.min(...ids.map(id=>box(id).y))
    const laneHeight = Math.max(...chain.map(id=>box(id).height))
    const branchTop = Math.min(...branch.map(id=>box(id).y))
    const branchShift = branch.length ? top+laneHeight+48-branchTop : 0
    const shifts = new Map(chain.map(id=>[id,{x:0,y:top+(laneHeight-box(id).height)/2-box(id).y}]))
    for (const id of branch) shifts.set(id,{x:0,y:branchShift})
    // A branch's sole feeder can share its child's row, rather than aim at
    // the center of the group frame and introduce a gratuitous dogleg.
    const band = new Set(branch)
    for (const id of branch) {
      const out = outgoing.get(id)
      if (view.children.has(id) || hasIncoming.has(id) || out?.length!==1) continue
      const child = out[0].target, owner = rootOf(child)
      if (owner===child || !band.has(owner) || box(id).x+box(id).width>=box(owner).x) continue
      const y = box(child).y+box(child).height/2+branchShift-box(id).height/2
      const overlaps = ids.some(other=>{
        if (other===id) return false
        const a=box(id), b=box(other), by=b.y+shifts.get(other)!.y
        return a.x<b.x+b.width && b.x<a.x+a.width && y<by+b.height+10 && by<y+a.height+10
      })
      if (!overlaps && Math.abs(y-box(id).y-branchShift)<=72) shifts.set(id,{x:0,y:y-box(id).y})
    }
    if ([...shifts.values()].some(p=>Math.abs(p.y)>0.05)) lanes.push({chain,shifts})
  }
  return lanes
}
