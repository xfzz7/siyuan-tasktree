<script setup lang="ts">
import { DECISION, urgencyCoordinate } from './decision'
import { urgencyX, importanceY } from './matrix-frame'

const ticks = [
  [720, '30 天'], [168, '7 天'], [24, '24 小时'], [0, '截止'],
] as const
const levels = Object.entries(DECISION.importance)
</script>

<template>
  <svg class="tt-matrix-axes" width="1360" height="850" viewBox="0 0 1360 850" role="img" aria-label="横轴越向右越紧迫，纵轴按重要性分档，档内越高影响越大">
    <rect class="tt-matrix-plot" x="230" y="80" width="1100" height="620" rx="14"/>
    <path class="tt-matrix-priority" d="M780 81h535q14 0 14 14v295H780Z"/>
    <path class="tt-matrix-guides" d="M780 80v620M230 390h1100M211 80v740M230 750h1100"/>
    <g class="tt-matrix-quadrants">
      <text x="250" y="110">重要 · 可安排</text>
      <text x="803" y="110" class="tt-matrix-accent">重要 · 优先关注</text>
      <text x="250" y="420">常规 · 可安排</text>
      <text x="803" y="420">常规 · 需留意时间</text>
    </g>
    <g class="tt-matrix-ticks" text-anchor="middle">
      <text v-for="[name, score] in levels" :key="name" x="205" :y="importanceY(score) + 5" text-anchor="end">{{ name }} {{ score }}</text>
      <text x="183" y="395">50</text><text x="183" :y="importanceY(100) + 5">100</text>
      <text x="90" y="54">无截止</text><text x="179" y="786">未评级</text>
      <text x="258" y="728">远期</text>
      <text v-for="[hours, label] in ticks" :key="hours" :x="urgencyX(urgencyCoordinate(hours * 3600000, 0))" y="728">{{ label }}</text>
      <text x="780" y="728">72 小时</text><text x="1290" y="728">逾期</text>
    </g>
    <text class="tt-matrix-axis-title" x="230" y="54">重要性 ↑</text>
    <text class="tt-matrix-ticks" x="323" y="54">分档刻度 · 档内越高，影响越大</text>
    <text class="tt-matrix-axis-title" x="1238" y="54">紧迫性 →</text>
  </svg>
</template>
