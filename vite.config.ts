import { defineConfig, type Plugin } from 'vite'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Bundle the PDF decoder's character maps, fallback fonts and image codecs for offline use.
function pdfAssets(): Plugin {
  const dirs = ['cmaps', 'standard_fonts', 'wasm'] as const
  let assetPaths: Map<string, string> | null = null
  const getAssetPaths = (): Map<string, string> => {
    if (assetPaths) return assetPaths
    const map = new Map<string, string>()
    for (const directory of dirs) {
      const root = fileURLToPath(new URL(`./node_modules/pdfjs-dist/${directory}/`, import.meta.url))
      for (const name of readdirSync(root)) {
        // PDF scripting is disabled. Keep the image decoder fallbacks and licenses.
        if (/^quickjs-eval\./i.test(name)) continue
        map.set(`pdfjs/${directory}/${name}`, `${root}${name}`)
      }
    }
    assetPaths = map
    return map
  }
  return {
    name: 'pdf-assets',
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const cleanPath = request.url?.split('?')[0]?.replace(/^\//, '')
        if (!cleanPath) return next()
        const diskPath = getAssetPaths().get(cleanPath)
        if (!diskPath) return next()
        response.setHeader(
          'Content-Type',
          cleanPath.endsWith('.wasm')
            ? 'application/wasm'
            : cleanPath.endsWith('.js')
              ? 'application/javascript'
              : 'application/octet-stream',
        )
        response.end(readFileSync(diskPath))
      })
    },
    generateBundle() {
      for (const [name, diskPath] of getAssetPaths().entries()) {
        this.emitFile({ type: 'asset', fileName: name, source: readFileSync(diskPath) })
      }
    },
  }
}

// Hash the final build, including public icons and the non-fingerprinted PDF resources.
function offlineShell(): Plugin {
  return {
    name: 'offline-shell',
    apply: 'build',
    writeBundle({ dir }, bundle) {
      if (!dir) throw new Error('Offline shell requires a build directory')
      const files = [
        'index.html', 'manifest.webmanifest', 'favicon.svg', 'apple-touch-icon.png',
        'icon-192.png', 'icon-512.png',
        ...Object.keys(bundle).filter(name => /^(assets|pdfjs)\//.test(name) && !name.endsWith('.map')),
      ]
      const manifest = Object.fromEntries(files.sort().map(name => {
        const hash = createHash('sha256').update(readFileSync(join(dir, name))).digest('base64')
        return [name === 'index.html' ? '/' : `/${name}`, `sha256-${hash}`]
      }))
      const path = join(dir, 'sw.js')
      const source = `const PRECACHE = ${JSON.stringify(manifest)};\n${readFileSync(path, 'utf8')}`
      const version = createHash('sha256').update(source).digest('hex').slice(0, 16)
      writeFileSync(path, `const CACHE_NAME = 'omnireader-shell-${version}';\n${source}`)
    },
  }
}

const pkgVersion = JSON.parse(
  readFileSync(fileURLToPath(new URL('./package.json', import.meta.url)), 'utf8')
).version as string

// https://vite.dev/config/
export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(pkgVersion),
  },
  plugins: [react(), tailwindcss(), pdfAssets(), offlineShell()],
  worker: {
    format: 'es',
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/react/') || id.includes('node_modules/react-dom/') || id.includes('node_modules/scheduler/')) {
            return 'react-vendor'
          }
          if (id.includes('node_modules/@crackrammer/prism-design-react/')) {
            return 'prism-ui'
          }
          return undefined
        },
      },
    },
  },

  // Vite options tailored for Tauri development
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    // Android serves dev pages through tauri.localhost. Connect HMR directly to
    // the CLI-selected host instead of first attempting that proxy's port 80.
    hmr: process.env.TAURI_DEV_HOST
      ? { host: process.env.TAURI_DEV_HOST, clientPort: 1420 }
      : undefined,
    watch: {
      ignored: ['**/src-tauri/**'],
    },
  },
})
