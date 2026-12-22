import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// Every WebView that runs this app reads woff2, so the older woff copies are dead weight
const woff2Only = {
  name: 'woff2-only',
  enforce: 'pre',
  transform: (code, id) => (/@fontsource.*\.css/.test(id) ? code.replace(/,\s*url\([^)]*\.woff\)\s*format\(['"]woff['"]\)/g, '') : null)
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [woff2Only, react()],
  build: {
    rollupOptions: {
      output: { manualChunks: { react: ['react', 'react-dom'], leaflet: ['leaflet'] } }
    }
  },
  server: {
    host: '0.0.0.0', // Listen on all network interfaces including USB tethering
    port: 3000,
    strictPort: true
  }
})
