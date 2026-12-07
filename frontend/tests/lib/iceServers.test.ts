/**
 * Unit tests — src/lib/iceServers.ts
 * TURN for the peer-to-peer fallback, and when the fallback is allowed.
 */
import { describe, test, expect, vi, afterEach } from 'vitest'
import { iceServers, turnServer, meshFallbackAllowed } from '@/lib/iceServers'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('Peer-to-peer fallback ICE servers', () => {
  test('TC-ICE-01 without TURN only the public STUN server is used', () => {
    vi.stubEnv('VITE_TURN_URLS', '')
    expect(turnServer()).toBeNull()
    expect(iceServers()).toEqual([{ urls: 'stun:stun.l.google.com:19302' }])
  })

  test('TC-ICE-02 a configured TURN relay is added with its credentials', () => {
    vi.stubEnv('VITE_TURN_URLS', 'turn:t.example.com:3478, turns:t.example.com:5349')
    vi.stubEnv('VITE_TURN_USERNAME', 'u')
    vi.stubEnv('VITE_TURN_CREDENTIAL', 'p')
    expect(iceServers()[1]).toEqual({
      urls: ['turn:t.example.com:3478', 'turns:t.example.com:5349'],
      username: 'u',
      credential: 'p',
    })
  })

  test('TC-ICE-03 production allows the fallback only with TURN or an explicit opt-in', () => {
    vi.stubEnv('DEV', false)
    vi.stubEnv('VITE_TURN_URLS', '')
    vi.stubEnv('VITE_ALLOW_MESH_FALLBACK', '')
    expect(meshFallbackAllowed()).toBe(false)
    vi.stubEnv('VITE_ALLOW_MESH_FALLBACK', 'true')
    expect(meshFallbackAllowed()).toBe(true)
    vi.stubEnv('VITE_ALLOW_MESH_FALLBACK', '')
    vi.stubEnv('VITE_TURN_URLS', 'turn:t.example.com:3478')
    expect(meshFallbackAllowed()).toBe(true)
  })

  test('TC-ICE-04 development always allows the fallback', () => {
    vi.stubEnv('DEV', true)
    vi.stubEnv('VITE_TURN_URLS', '')
    expect(meshFallbackAllowed()).toBe(true)
  })
})
