import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { resolve, dirname } from 'path'
import { fileURLToPath } from 'url'
import { visualizer } from 'rollup-plugin-visualizer'
import { nimiAppVitePlugin } from '@nimiplatform/app-tools/vite'

const __dirname = dirname(fileURLToPath(import.meta.url))

export default defineConfig(({ mode }) => {
  const isWebTarget =
    mode === 'web-release' || mode === 'web-preview' || process.env.NIMI_APP_CARRIER === 'web'
  return {
    base: './',
    cacheDir: '.vite',
    optimizeDeps: { entries: ['index.html'] },
    plugins: [
      nimiAppVitePlugin(),
      vue({
        template: {
          compilerOptions: {
            isCustomElement: (tag) => tag.startsWith('nimi-')
          }
        }
      }),
      process.env.ANALYZE === 'true' &&
        visualizer({
          open: true,
          filename: 'debug/bundle-stats.html',
          gzipSize: true,
          brotliSize: true
        })
    ].filter(Boolean),
    resolve: {
      alias: {
        '@': resolve(__dirname, 'src')
      }
    },
    build: {
      outDir: isWebTarget ? 'dist-web' : 'dist/renderer',
      emptyOutDir: true,
      chunkSizeWarningLimit: 500,
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (
              id.includes('node_modules/vue') ||
              id.includes('node_modules/pinia') ||
              id.includes('node_modules/vue-router') ||
              id.includes('node_modules/vueuse') ||
              id.includes('node_modules/vuedraggable') ||
              id.includes('node_modules/focus-trap')
            )
              return 'vendor-vue'
            if (id.includes('node_modules/@tiptap')) return 'vendor-tiptap'
            if (id.includes('node_modules/@vue-flow')) return 'vendor-flow'
            if (id.includes('node_modules/dexie')) return 'vendor-dexie'
            if (id.includes('node_modules/jspdf') || id.includes('node_modules/pdfjs'))
              return 'vendor-pdf'
            if (id.includes('node_modules/lucide-vue')) return 'vendor-lucide'
            if (id.includes('node_modules/gpt-tokenizer')) return 'vendor-tokenizer'
            if (id.includes('node_modules/@langchain') || id.includes('node_modules/zod'))
              return 'vendor-langgraph'
            if (id.includes('node_modules')) return 'vendor-misc'
          }
        }
      }
    },
    server: {
      watch: {
        ignored: [
          '**/backend/**',
          '**/obj/**',
          '**/bin/**',
          '**/.nimi/local/**',
          '**/dist/**',
          '**/dist-web/**',
          '**/dist-electron/**',
          '**/dist-electron-package/**',
          '**/dist-mobile/**'
        ]
      }
    }
  }
})
