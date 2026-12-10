<template>
  <svg class="tt-matrix-axes" width="1360" height="850" viewBox="0 0 1360 850" role="img" aria-label="横轴紧迫性，纵轴重要性">
    <rect class="tt-matrix-plot" x="230" y="80" width="1100" height="620" rx="14"/>
    <path class="tt-matrix-priority" d="M780 81h535q14 0 14 14v295H780Z"/>
    <path class="tt-matrix-guides" d="M780 80v620M230 390h1100M211 80v740M230 750h1100"/>
    <g class="tt-matrix-quadrants">
      <text x="250" y="118">重要 · 不急</text>
      <text x="803" y="118" class="tt-matrix-accent">重要 · 紧急</text>
      <text x="250" y="427">不重要 · 不急</text>
      <text x="803" y="427">不重要 · 紧急</text>
    </g>
    <g class="tt-matrix-ticks">
      <text x="179" y="87">100</text><text x="188" y="395">50</text><text x="197" y="705">0</text>
      <text x="38" y="730">无截止</text><text x="38" y="805">无重要性</text>
      <text x="230" y="728">远期</text><text x="392" y="728">30 天</text><text x="614" y="728">7 天</text>
      <text x="767" y="728">3 天</text><text x="984" y="728">24 小时</text><text x="1200" y="728">截止 / 逾期</text>
    </g>
    <text class="tt-matrix-axis-title" x="230" y="54">重要性 ↑</text>
    <text class="tt-matrix-axis-title" x="1238" y="770">紧迫性 →</text>
  </svg>
</template>
