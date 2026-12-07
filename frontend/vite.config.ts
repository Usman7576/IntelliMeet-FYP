import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import basicSsl from '@vitejs/plugin-basic-ssl'
import path from 'path'
import os from 'os'
import type { Plugin } from 'vite'

/** This PC's IPv4 addresses on the local network (Wi-Fi / Ethernet). */
function lanAddresses(): string[] {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((i): i is os.NetworkInterfaceInfo => !!i && i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.'))
    .map((i) => i.address)
}

/** 192.168.1.5 → 192-168-1-5.nip.io, a public name that resolves back to the IP. */
const nipHost = (ip: string) => `${ip.replace(/\./g, '-')}.nip.io`

/**
 * Prints the Google-friendly LAN address next to Vite's own URLs, plus the
 * exact origin to register on the Google OAuth client.
 */
function printNipUrls(): Plugin {
  return {
    name: 'intellimeet:print-nip-urls',
    configureServer(server) {
      server.httpServer?.once('listening', () => {
        const port = server.config.server.port ?? 5173
        setTimeout(() => {
          for (const ip of lanAddresses()) {
            const url = `https://${nipHost(ip)}:${port}`
            server.config.logger.info(`  ➜  Google:  \x1b[36m${url}/\x1b[0m  (open this on other devices; add it as an Authorized JavaScript origin)`)
          }
        }, 50)
      })
    },
  }
}

/**
 * Where the Express API listens on THIS machine. The dev server proxies to it,
 * so the browser only ever talks to one origin: the page's own. That is what
 * lets a second device on the same Wi-Fi work — its "localhost" is itself, so
 * it can never reach an API addressed as http://localhost:3001.
 */
const BACKEND_URL = process.env.BACKEND_URL || 'http://127.0.0.1:3001'

export default defineConfig(({ mode, command }) => {
  // A production build without VITE_API_URL calls /api on its own origin.
  // That is right when Nginx serves the app AND proxies /api, wrong when the
  // API has its own domain (e.g. api.yourdomain.com), so say so loudly.
  if (command === 'build') {
    const env = loadEnv(mode, process.cwd(), 'VITE_')
    if (!env.VITE_API_URL) {
      console.warn(
        '\n⚠️  VITE_API_URL is not set: this build will call /api on the same domain it is served from.\n' +
          '   If your backend has its own domain, set VITE_API_URL=https://api.yourdomain.com/api in\n' +
          '   frontend/.env.production and build again.\n'
      )
    }
  }

  /**
   * `npm run dev:lan` (mode "lan") serves the app to other devices on the
   * same network. Two things change, and both are required:
   *
   *  - host: true  → listen on the Wi-Fi interface, not just localhost.
   *  - HTTPS       → browsers only allow camera and microphone on https:// or
   *                  on localhost. Over plain http://192.168.x.x a second
   *                  device gets no getUserMedia at all, so a meeting would
   *                  connect with no audio or video. basicSsl() issues a
   *                  self-signed certificate; each device accepts it once.
   *
   * Plain `npm run dev` is unchanged: http://localhost:5173, this machine only.
   *
   * Google sign-in refuses raw IP origins, so other devices should open the
   * nip.io name instead (https://192-168-1-5.nip.io:5173) — a public DNS name
   * that points at the same private IP. It is allowed via allowedHosts below,
   * and printed on startup.
   */
  const lan = mode === 'lan'
  /**
   * `npm run dev:public` (mode "public"): served through an ngrok https link.
   * ngrok terminates TLS, so Vite stays plain http locally. The browser sees
   * https on port 443, so hot reload must connect there too.
   */
  const isPublic = mode === 'public'

  return {
    plugins: [react(), tailwindcss(), ...(lan ? [basicSsl(), printNipUrls()] : [])],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
      },
    },
    server: {
      host: lan ? true : undefined,
      // Vite rejects unknown Host headers (DNS-rebinding protection); allow
      // the nip.io names used for Google sign-in on other devices.
      allowedHosts: lan ? ['.nip.io'] : isPublic ? ['.ngrok-free.app', '.ngrok-free.dev', '.ngrok.app', '.ngrok.dev'] : undefined,
      hmr: isPublic ? { clientPort: 443 } : undefined,
      proxy: {
        // REST API. Same-origin from the browser's point of view, so there is
        // no CORS preflight and no mixed-content block when the page is https.
        '/api': { target: BACKEND_URL, changeOrigin: true },
        // Socket.IO signalling for the legacy peer-to-peer fallback.
        '/socket.io': { target: BACKEND_URL, changeOrigin: true, ws: true },
      },
    },
  }
})
