<script setup lang="ts">
import type { TaskWorkspace } from './workspace'

defineProps<{ model: TaskWorkspace; openTree: (id?: string) => void }>()
</script>

<template>
  <section class="tt-dock">
    <h2>任务树</h2>
    <button class="tt-btn tt-primary" @click="openTree()">打开工作台</button>
    <button v-for="tree in model.state.workspace.trees" :key="tree.id" class="tt-btn tt-dock-tree"
      @click="openTree(tree.id)">
      <span>{{ tree.name }}</span><small>{{ tree.nodes.length }}</small>
    </button>
  </section>
</template>
