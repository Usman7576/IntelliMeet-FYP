/**
 * ============================================================
 * ICE servers for the legacy peer-to-peer fallback
 * ============================================================
 * The mesh fallback (MeshMeetingRoom) connects browsers directly. With STUN
 * alone that fails behind symmetric NAT and strict campus/office firewalls,
 * so a TURN relay can be configured at build time:
 *
 *   VITE_TURN_URLS=turn:turn.example.com:3478,turns:turn.example.com:5349
 *   VITE_TURN_USERNAME=...
 *   VITE_TURN_CREDENTIAL=...
 *
 * Production builds only use the fallback when it can work reliably: a TURN
 * relay is configured, or VITE_ALLOW_MESH_FALLBACK=true says so explicitly.
 * Otherwise the room shows "media server not set up" instead of a call that
 * silently connects nobody. Development always allows it.
 * ============================================================
 */

const STUN: RTCIceServer = { urls: 'stun:stun.l.google.com:19302' }

const env = import.meta.env

/** TURN relay from the build environment, or null when not configured. */
export function turnServer(): RTCIceServer | null {
  const urls = String(env.VITE_TURN_URLS || '')
    .split(',')
    .map((u: string) => u.trim())
    .filter(Boolean)
  if (!urls.length) return null
  return {
    urls,
    ...(env.VITE_TURN_USERNAME ? { username: String(env.VITE_TURN_USERNAME) } : {}),
    ...(env.VITE_TURN_CREDENTIAL ? { credential: String(env.VITE_TURN_CREDENTIAL) } : {}),
  }
}

/** STUN, plus TURN when configured. */
export function iceServers(): RTCIceServer[] {
  const turn = turnServer()
  return turn ? [STUN, turn] : [STUN]
}

/** Whether falling back to the peer-to-peer mesh is acceptable here. */
export function meshFallbackAllowed(): boolean {
  if (env.DEV) return true
  return env.VITE_ALLOW_MESH_FALLBACK === 'true' || turnServer() !== null
}
