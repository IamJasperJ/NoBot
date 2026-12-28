import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  envDir: false,
  plugins: [react()],
  // Open tabs can still request a previous release's hashed modules after a deployment.
  build: { emptyOutDir: false, license: { fileName: 'licenses/dependencies.txt' } },
})
