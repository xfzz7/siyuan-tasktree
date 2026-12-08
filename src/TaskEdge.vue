<script setup lang="ts">
import { computed } from 'vue'
import { BaseEdge, EdgeLabelRenderer, getSmoothStepPath } from '@vue-flow/core'
import type { EdgeProps } from '@vue-flow/core'
import type { Point } from './graph'

const props = defineProps<EdgeProps<{ bends?: Point[]; offset?: number; title?: string; count?: number }>>()

const path = computed(() => {
  const offset = props.data?.offset ?? 0
  if (!props.data?.bends) {
    const shifted = getSmoothStepPath({ ...props, sourceY: props.sourceY + offset, targetY: props.targetY + offset })[0]
    if (!offset) return shifted
    return `M${props.sourceX},${props.sourceY} L${props.sourceX},${props.sourceY + offset} ${shifted} L${props.targetX},${props.targetY}`
  }
  const points = [
    { x: props.sourceX, y: props.sourceY },
    ...(offset ? [{ x: props.sourceX, y: props.sourceY + offset }] : []),
    ...props.data.bends.map(point => ({ x: point.x, y: point.y + offset })),
    ...(offset ? [{ x: props.targetX, y: props.targetY + offset }] : []),
    { x: props.targetX, y: props.targetY },
  ]
  return points.map(({ x, y }, index) => (index === 0 ? 'M' : 'L') + x + ',' + y).join(' ')
})
</script>

<template>
  <BaseEdge :id="id" :path="path" :style="style" :marker-start="markerStart" :marker-end="markerEnd"
    :interaction-width="interactionWidth" />
  <EdgeLabelRenderer v-if="data?.title">
    <span class="tt-proxy-edge-label" :style="{ transform: `translate(-50%, -50%) translate(${(sourceX + targetX) / 2}px, ${(sourceY + targetY) / 2}px)` }" :title="data.title" :aria-label="data.title">代理 {{ data.count }}</span>
  </EdgeLabelRenderer>
</template>
