import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  envDir: false,
  plugins: [react()],
  // Open tabs can still request a previous release's hashed modules after a deployment.
  build: {
    emptyOutDir: false,
    license: { fileName: 'licenses/dependencies.txt' },
    rolldownOptions: {
      input: {
        index: fileURLToPath(new URL('./index.html', import.meta.url)),
        panel: fileURLToPath(new URL('../src/plugins/sdk/install.js', import.meta.url)),
      },
      output: {
        // 隔离页直接内联 SDK，不能从宿主页面或网络加载依赖。
        entryFileNames: (chunk) => (chunk.name === 'panel' ? 'panel.js' : 'assets/[name]-[hash].js'),
      },
    },
  },
})
