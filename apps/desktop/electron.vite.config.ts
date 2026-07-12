import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'

export default defineConfig({
  main: {
    build: { lib: { entry: resolve(import.meta.dirname, 'src/main/index.ts') } }
  },
  preload: {
    build: {
      lib: { entry: resolve(import.meta.dirname, 'src/preload/index.ts') },
      rollupOptions: { output: { format: 'cjs', entryFileNames: 'index.cjs' } }
    }
  },
  renderer: {
    root: resolve(import.meta.dirname, 'src/renderer'),
    build: { rollupOptions: { input: resolve(import.meta.dirname, 'src/renderer/index.html') } }
  }
})
