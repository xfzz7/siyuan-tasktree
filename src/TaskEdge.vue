<script setup lang="ts">
import { computed } from 'vue'
import { BaseEdge, EdgeLabelRenderer, getSmoothStepPath } from '@vue-flow/core'
import type { EdgeProps } from '@vue-flow/core'
import type { RouteGaps } from './compound-routing'
import type { Point } from './graph'

const props = defineProps<EdgeProps<{ bends?: Point[]; offset?: number; sourceOffset?: number; targetOffset?: number; sourceAnchor?: Point; targetAnchor?: Point; gaps?: RouteGaps; title?: string; count?: number }>>()

// Vue Flow puts the interaction handle outside the card. A slot with no
// handle must meet the actual card rim instead of stopping in mid-air.
const slottedSource = computed(() => props.data?.sourceOffset && props.data.bends ? props.data.sourceAnchor : undefined)
const slottedTarget = computed(() => props.data?.targetOffset && props.data.bends ? props.data.targetAnchor : undefined)
const path = computed(() => {
  const offset = props.data?.offset ?? 0
  const sourceY = slottedSource.value?.y ?? (props.sourceY + (props.data?.sourceOffset ?? 0))
  const targetY = slottedTarget.value?.y ?? (props.targetY + (props.data?.targetOffset ?? 0))
  if (!props.data?.bends) {
    const shifted = getSmoothStepPath({ ...props, sourceY: sourceY + offset, targetY: targetY + offset })[0]
    if (!offset) return shifted
    return `M${props.sourceX},${sourceY} L${props.sourceX},${sourceY + offset} ${shifted} L${props.targetX},${targetY}`
  }
  const points = [
    { x: slottedSource.value?.x ?? props.sourceX, y: sourceY },
    ...(offset ? [{ x: props.sourceX, y: sourceY + offset }] : []),
    ...props.data.bends.map(point => ({ x: point.x, y: point.y + offset })),
    ...(offset ? [{ x: props.targetX, y: targetY + offset }] : []),
    { x: slottedTarget.value?.x ?? props.targetX, y: targetY },
  ]
  return points.map(({ x, y }, index) => {
    if (!index) return `M${x},${y}`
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
  <BaseEdge :id="id" :path="path" :style="style" :marker-start="markerStart" :marker-end="markerEnd"
    :interaction-width="interactionWidth" />
  <circle v-if="slottedSource" :cx="slottedSource.x" :cy="slottedSource.y" :fill="style?.stroke"
    r="2.5" aria-hidden="true" pointer-events="none" />
  <EdgeLabelRenderer v-if="data?.title">
    <span class="tt-proxy-edge-label" :style="{ transform: `translate(-50%, -50%) translate(${(sourceX + targetX) / 2}px, ${(sourceY + targetY) / 2}px)` }" :title="data.title" :aria-label="data.title">代理 {{ data.count }}</span>
  </EdgeLabelRenderer>
</template>
