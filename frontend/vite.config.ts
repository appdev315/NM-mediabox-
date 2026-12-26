import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Манифест ассетов для precache в service worker (public/sw.js): SW при установке
// кэширует весь список, чтобы lazy-роуты (музыка/радио/ТВ) работали офлайн сразу
// после первого онлайнового запуска, а не только если раздел успели открыть.
// hls-чанк исключён: он нужен только для стриминга и офлайн всё равно не играет.
function precacheManifestPlugin(): Plugin {
  return {
    name: 'precache-manifest',
    generateBundle(_options, bundle) {
      const files = Object.keys(bundle)
        .filter((name) => name.startsWith('assets/') && !name.includes('hls') && /\.(js|css)$/.test(name))
        .map((name) => `/${name}`)
      this.emitFile({
        type: 'asset',
        fileName: 'precache-manifest.json',
        source: JSON.stringify(['/index.html', '/favicon.svg', ...files]),
      })
    },
  }
}

export default defineConfig({
  // Инъекция временной метки сборки: позволяет клиенту мгновенно определять новый билд
  define: {
    __APP_BUILD_TIME__: JSON.stringify(new Date().toISOString()),
  },
  plugins: [react(), tailwindcss(), precacheManifestPlugin()],
  server: {
    proxy: {
      '/api': {
        target: 'http://localhost:7860',
        changeOrigin: true,
      }
    }
  },
  build: {
    chunkSizeWarningLimit: 600,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/react/') || id.includes('node_modules/react-dom/') || id.includes('node_modules/react-router-dom/')) {
            return 'vendor';
          }
          if (id.includes('@capacitor')) {
            return 'capacitor';
          }
          if (id.includes('hls.js')) {
            return 'hls';
          }
        }
      }
    }
  }
})
