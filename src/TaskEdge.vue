<script setup lang="ts">
import { computed } from 'vue'
import { BaseEdge, getSmoothStepPath } from '@vue-flow/core'
import type { EdgeProps } from '@vue-flow/core'
import type { Point } from './graph'

const props = defineProps<EdgeProps<{ bends?: Point[] }>>()

const path = computed(() => {
  if (!props.data?.bends) return getSmoothStepPath(props)[0]
  const points = [
    { x: props.sourceX, y: props.sourceY }, ...props.data.bends,
    { x: props.targetX, y: props.targetY },
  ]
  return points.map(({ x, y }, index) => (index === 0 ? 'M' : 'L') + x + ',' + y).join(' ')
})
</script>

<template>
  <BaseEdge :id="id" :path="path" :style="style" :marker-start="markerStart" :marker-end="markerEnd"
    :interaction-width="interactionWidth" />
</template>
