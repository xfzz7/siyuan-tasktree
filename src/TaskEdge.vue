<script setup lang="ts">
import { computed } from 'vue'
import { BaseEdge, EdgeLabelRenderer, getSmoothStepPath } from '@vue-flow/core'
import type { EdgeProps } from '@vue-flow/core'
import type { RouteGaps, SharedPort } from './compound-routing'
import type { Point } from './graph'

const props = defineProps<EdgeProps<{ bends?: Point[]; offset?: number; targetOffset?: number; targetAnchor?: Point;
  sourceLead?: Point; targetLead?: Point; sharedSource?: SharedPort;
  targetBundle?: SharedPort & { items: { id: string; label: string }[] };
  gaps?: RouteGaps; proxyItems?: {id: string; label: string}[]; title?: string; count?: number }>>()
const emit = defineEmits<{ inspectRelation: [id: string] }>()

// An offset without a physical handle must meet the actual card border.
const slottedTarget = computed(() => props.data?.targetOffset ? props.data.targetAnchor : undefined)
const trunkPath = (a: Point, b: Point) => `M${a.x},${a.y} L${b.x},${b.y}`
const path = computed(() => {
  const offset = props.data?.offset ?? 0
  const sourceY = props.sourceY
  const targetY = slottedTarget.value?.y ?? (props.targetY + (props.data?.targetOffset ?? 0))
  if (!props.data?.bends) {
    const start=props.data?.sourceLead ?? {x:props.sourceX,y:sourceY}
    const end=props.data?.targetLead ?? {x:slottedTarget.value?.x ?? props.targetX,y:targetY}
    const shifted = getSmoothStepPath({ ...props, sourceX:start.x, sourceY:start.y+offset, targetX:end.x, targetY:end.y+offset })[0]
    if (!offset) return shifted
    return `M${props.sourceX},${sourceY} L${props.sourceX},${sourceY + offset} ${shifted} L${props.targetX},${targetY}`
  }
  const points = [
    props.data.sourceLead ?? { x: props.sourceX, y: sourceY },
    ...(offset ? [{ x: props.sourceX, y: sourceY + offset }] : []),
    ...props.data.bends.map(point => ({ x: point.x, y: point.y + offset })),
    ...(offset ? [{ x: props.targetX, y: targetY + offset }] : []),
    props.data.targetLead ?? { x: slottedTarget.value?.x ?? props.targetX, y: targetY },
  ]
  return points.map(({ x, y }, index) => {
    if (!index) return `M${x},${y}`
    const previous = points[index-1]
    if (previous.x===x && previous.y===y) return ''
    // Skip the underpass without changing the actual arrowhead or endpoints.
    const gaps = offset ? undefined : props.data?.gaps?.[index]
    if (!gaps?.length) return `L${x},${y}`
    const merged: [number, number][] = []
    for (const center of gaps) {
      const last = merged.at(-1)
      if (last && center-5 <= last[1]) last[1] = center+5
      else merged.push([center-5,center+5])
    }
    const down = points[index-1].y < y
    if (!down) merged.reverse()
    return merged.map(([top,bottom]) => `L${x},${down ? top : bottom} M${x},${down ? bottom : top}`).join(' ') + ` L${x},${y}`
  }).join(' ')
})
</script>

<template>
  <BaseEdge :id="id" :path="path" :style="style" :marker-start="markerStart" :marker-end="data?.targetLead ? undefined : markerEnd"
    :interaction-width="interactionWidth" />
  <g v-if="data?.sharedSource" class="tt-shared-track" aria-hidden="true" pointer-events="none">
    <path :d="trunkPath(data.sharedSource.inner, data.sharedSource.outer)" />
    <circle :cx="data.sharedSource.outer.x" :cy="data.sharedSource.outer.y" r="3" />
  </g>
  <g v-if="data?.targetBundle" class="tt-shared-track" aria-hidden="true" pointer-events="none">
    <path :d="trunkPath(data.targetBundle.outer, data.targetBundle.inner)" :marker-end="markerEnd" />
    <circle :cx="data.targetBundle.outer.x" :cy="data.targetBundle.outer.y" r="3" />
  </g>
  <EdgeLabelRenderer v-if="data?.targetBundle">
    <details class="tt-bundle-label nodrag nopan"
      :style="{ transform: `translate(-100%,-100%) translate(${data.targetBundle.outer.x - 10}px,${data.targetBundle.outer.y - 8}px)` }"
      @click.stop @keydown.esc="($event.currentTarget as HTMLDetailsElement).open = false">
      <summary :aria-label="`查看 ${data.targetBundle.items.length} 条前置依赖`">{{ data.targetBundle.items.length }} 条前置</summary>
      <ul :aria-label="'全部前置依赖'">
        <li v-for="item in data.targetBundle.items" :key="item.id">
          <button type="button" class="tt-btn" @click="($event.currentTarget as HTMLElement).closest('details')?.removeAttribute('open'); emit('inspectRelation', item.id)">{{ item.label }}</button>
        </li>
      </ul>
    </details>
  </EdgeLabelRenderer>
  <EdgeLabelRenderer v-if="data?.title">
    <details class="tt-proxy-edge-label tt-bundle-label nodrag nopan"
      :style="{ transform: `translate(-50%, -50%) translate(${(sourceX + targetX) / 2}px, ${(sourceY + targetY) / 2}px)` }"
      @click.stop @keydown.esc="($event.currentTarget as HTMLDetailsElement).open = false">
      <summary :title="data.title" :aria-label="data.title">代理 {{ data.count }}</summary>
      <ul aria-label="折叠容器内的真实依赖">
        <li v-for="item in data.proxyItems" :key="item.id">
          <button type="button" class="tt-btn" @click="($event.currentTarget as HTMLElement).closest('details')?.removeAttribute('open'); emit('inspectRelation', item.id)">{{ item.label }}</button>
        </li>
      </ul>
    </details>
  </EdgeLabelRenderer>
</template>
