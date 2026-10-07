/**
 * npm run dev:public
 *
 * Runs the frontend dev server and opens a FIXED public https link to it with
 * ngrok, so the app (and "Continue with Google") works on any device, on any
 * network or mobile data, without deploying anything. Your PC stays the server.
 *
 * Needs two values in frontend/.env.local (git-ignored, never sent to the browser):
 *   NGROK_AUTHTOKEN=...            ngrok dashboard → "Your Authtoken"
 *   NGROK_DOMAIN=xyz.ngrok-free.app ngrok dashboard → Domains (free static domain)
 *
 * The backend must be running too (npm start in backend/); /api is proxied to it.
 */

import { createServer, loadEnv } from 'vite'
import ngrok from '@ngrok/ngrok'

const PORT = 5174 // separate from dev / dev:lan (5173) so both can run
const env = loadEnv('public', process.cwd(), '')
const authtoken = env.NGROK_AUTHTOKEN?.trim()
const domain = env.NGROK_DOMAIN?.trim().replace(/^https?:\/\//, '').replace(/\/+$/, '')

if (!authtoken || !domain || authtoken.startsWith('paste_') || domain.startsWith('paste_')) {
  console.error(`
  ✖  dev:public needs your ngrok details in frontend/.env.local:

       NGROK_AUTHTOKEN=<your authtoken>
       NGROK_DOMAIN=<your-free-static-domain>.ngrok-free.app

     1. Sign up free at https://ngrok.com
     2. Dashboard → "Your Authtoken"  → copy it
     3. Dashboard → Domains → claim your free static domain → copy it
     4. Paste both into frontend/.env.local and run this again.
`)
  process.exit(1)
}

const server = await createServer({ mode: 'public', server: { port: PORT, strictPort: true } })
await server.listen()

let listener
try {
  listener = await ngrok.forward({ addr: PORT, authtoken, domain })
} catch (err) {
  console.error(`\n  ✖  ngrok could not open ${domain}: ${err.message}\n` +
    '     Check the authtoken and that the domain is the one claimed on YOUR ngrok account.\n')
  await server.close()
  process.exit(1)
}

const url = listener.url()
console.log(`
  ✔  IntelliMeet is live at:  \x1b[36m${url}\x1b[0m

     Open this link on ANY device / network. In Google Cloud Console add it once
     under "Authorized JavaScript origins" (no slash at the end):
         ${url}

     Keep this window, and the backend (npm start), running. Ctrl+C to stop.
`)

const shutdown = async () => {
  try { await listener?.close() } catch { /* already closed */ }
  await server.close()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
