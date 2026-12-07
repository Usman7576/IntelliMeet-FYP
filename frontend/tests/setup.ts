import { afterEach } from 'vitest'
import { cleanup } from '@testing-library/react'

// Node 25+ ships its own global localStorage / sessionStorage (Web Storage).
// Without a --localstorage-file they are undefined, and because they already
// exist on globalThis, Vitest's jsdom environment does not replace them with
// jsdom's working ones, so every storage call in the app and the tests fails.
// Point both globals at jsdom's real storage. A no-op on older Node, where
// the jsdom ones are already in place.
const jsdomWindow = (globalThis as { jsdom?: { window: Window } }).jsdom?.window
for (const key of ['localStorage', 'sessionStorage'] as const) {
  const current = (() => {
    try {
      return globalThis[key]
    } catch {
      return undefined
    }
  })()
  if (!current && jsdomWindow) {
    Object.defineProperty(globalThis, key, {
      value: jsdomWindow[key],
      configurable: true,
      writable: true,
    })
  }
}

// Unmount rendered components and forget any saved session between tests.
afterEach(() => {
  cleanup()
  localStorage.clear()
  sessionStorage.clear()
})
