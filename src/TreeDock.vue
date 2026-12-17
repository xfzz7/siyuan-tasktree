<script setup lang="ts">
import type { TaskWorkspace } from './workspace'

defineProps<{ model: TaskWorkspace; openTree: (id?: string) => void }>()
</script>

<template>
  <section class="tt-dock">
    <h2>任务树</h2>
    <button class="tt-btn tt-primary" @click="openTree()">打开工作台</button>
    <small v-if="model.state.error || model.state.workspace.readOnlyReason" class="tt-danger" role="status">
      {{ model.state.error ? '刷新失败' : '只读模式' }}，请打开工作台查看
    </small>
    <button v-for="tree in model.state.workspace.trees" :key="tree.id" class="tt-btn tt-dock-tree"
      @click="openTree(tree.id)">
      <span>{{ tree.name }}</span><small>{{ tree.nodes.length }}</small>
    </button>
  </section>
</template>
