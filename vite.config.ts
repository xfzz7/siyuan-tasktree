import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  plugins: [vue()],
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },

  build: {
    target: 'chrome110',
    lib: {
      entry: 'src/index.ts',
      name: 'TaskTreePlugin',
      formats: ['cjs'],
      fileName: () => 'index.js',
    },
    rollupOptions: {
      external: ['siyuan'],
      output: { exports: 'default', assetFileNames: asset => asset.names.some(name => name.endsWith('.css'))
        ? 'index.css' : '[name][extname]' },
    },
  },
})
