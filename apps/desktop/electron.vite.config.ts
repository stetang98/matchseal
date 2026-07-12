import { resolve } from 'node:path'
import { builtinModules } from 'node:module'
import { defineConfig } from 'electron-vite'

const preloadExternal = [
  'electron',
  ...builtinModules,
  ...builtinModules.map((name) => `node:${name}`)
]

export default defineConfig({
  main: {
    build: {
      lib: { entry: resolve(import.meta.dirname, 'src/main/index.ts') },
      rollupOptions: { external: preloadExternal }
    }
  },
  preload: {
    build: {
      lib: { entry: resolve(import.meta.dirname, 'src/preload/index.ts') },
      rollupOptions: {
        external: preloadExternal,
        output: { format: 'cjs', entryFileNames: 'index.cjs' }
      }
    }
  },
  renderer: {
    root: resolve(import.meta.dirname, 'src/renderer'),
    build: { rollupOptions: { input: resolve(import.meta.dirname, 'src/renderer/index.html') } }
  }
})
