/**
 * Unit tests — src/store/useAuthStore.ts, useMeetingStore.ts, useToastStore.ts
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'

const emit = vi.fn()
vi.mock('@/lib/socket', () => ({ getSocket: () => ({ emit }) }))

import { useAuthStore, mapBackendUser, selectAuthStatus } from '@/store/useAuthStore'
import { useMeetingStore } from '@/store/useMeetingStore'
import { useToastStore } from '@/store/useToastStore'

const user = {
  id: 'u1',
  name: 'Usman',
  email: 'u@test.invalid',
  preferences: { sourceLanguage: 'en', targetLanguage: 'ur' },
}
const jwtExpiringIn = (seconds: number) => {
  const payload = btoa(JSON.stringify({ id: 'u1', exp: Math.floor(Date.now() / 1000) + seconds })).replace(/=+$/, '')
  return `h.${payload}.s`
}

describe('Auth store', () => {
  beforeEach(() => useAuthStore.getState().logout())

  test('TC-FE-71 maps a backend user into the app shape with language defaults', () => {
    expect(
      mapBackendUser({ _id: 'u1', fullName: 'Usman', email: 'u@x.com', profilePicture: '', preferences: { spokenLanguage: 'ur' } })
    ).toEqual({
      id: 'u1',
      name: 'Usman',
      email: 'u@x.com',
      phoneNumber: undefined,
      avatarUrl: null,
      preferences: { sourceLanguage: 'ur', targetLanguage: 'en' },
    })
  })

  test('TC-FE-71A normalizes a legacy Azure language preference to the app code', () => {
    const mapped = mapBackendUser({
      _id: 'u1',
      fullName: 'Usman',
      email: 'u@x.com',
      preferences: { spokenLanguage: 'en', listeningLanguage: 'zh-Hans' },
    })
    expect(mapped.preferences.targetLanguage).toBe('zh')
  })

  test('TC-FE-72 login stores the token and user and marks the session verified', () => {
    useAuthStore.getState().login('tok', user)
    const s = useAuthStore.getState()
    expect(s.token).toBe('tok')
    expect(s.isAuthenticated).toBe(true)
    expect(selectAuthStatus(s)).toBe('authenticated')
  })

  test('TC-FE-73 logout clears everything', () => {
    useAuthStore.getState().login('tok', user)
    useAuthStore.getState().logout()
    const s = useAuthStore.getState()
    expect([s.token, s.user, s.isAuthenticated]).toEqual([null, null, false])
    expect(selectAuthStatus(s)).toBe('unauthenticated')
  })

  test('TC-FE-74 auth status: loading until checked, then authenticated or unverified', () => {
    const base = useAuthStore.getState()
    expect(selectAuthStatus({ ...base, token: 't', sessionChecked: false })).toBe('loading')
    expect(selectAuthStatus({ ...base, token: 't', sessionChecked: true, sessionVerified: true })).toBe('authenticated')
    expect(selectAuthStatus({ ...base, token: 't', sessionChecked: true, sessionVerified: false })).toBe('unverified')
  })

  test('TC-FE-75 updating preferences or profile merges into the current user', () => {
    useAuthStore.getState().login('tok', user)
    useAuthStore.getState().updatePreferences({ targetLanguage: 'fr' })
    useAuthStore.getState().updateProfile({ name: 'New Name' })
    const u = useAuthStore.getState().user!
    expect(u.preferences).toEqual({ sourceLanguage: 'en', targetLanguage: 'fr' })
    expect(u.name).toBe('New Name')
  })

  test('TC-FE-76 profile updates do nothing when signed out', () => {
    useAuthStore.getState().updateProfile({ name: 'X' })
    expect(useAuthStore.getState().user).toBeNull()
  })

  test('TC-FE-77 only the token and user are saved to localStorage', () => {
    useAuthStore.getState().login('tok', user)
    const saved = JSON.parse(localStorage.getItem('intellimeet-auth-storage')!)
    expect(Object.keys(saved.state).sort()).toEqual(['token', 'user'])
  })

  test('TC-FE-78 on reload, a valid saved token is restored but must be re-checked', async () => {
    const token = jwtExpiringIn(3600)
    localStorage.setItem('intellimeet-auth-storage', JSON.stringify({ state: { token, user }, version: 0 }))
    await useAuthStore.persist.rehydrate()
    const s = useAuthStore.getState()
    expect(s.token).toBe(token)
    expect(s.isAuthenticated).toBe(true)
    expect(selectAuthStatus(s)).toBe('loading')
  })

  test('TC-FE-79 on reload, an expired saved token is discarded', async () => {
    localStorage.setItem(
      'intellimeet-auth-storage',
      JSON.stringify({ state: { token: jwtExpiringIn(-60), user }, version: 0 })
    )
    await useAuthStore.persist.rehydrate()
    expect(useAuthStore.getState().token).toBeNull()
    expect(useAuthStore.getState().user).toBeNull()
  })
})

describe('Meeting store (in-call state for the mesh room)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    emit.mockClear()
    useMeetingStore.getState().reset()
    useMeetingStore.getState().joinMeeting({
      meetingId: 'abc-defg-hij',
      title: '',
      userId: 'me',
      userName: 'usman',
      sourceLang: 'ur',
      targetLang: 'en',
      micOn: true,
      videoOn: false,
    })
  })
  afterEach(() => vi.useRealTimers())

  test('TC-FE-80 joining creates the local participant from the lobby choices', () => {
    const s = useMeetingStore.getState()
    expect(s.status).toBe('connecting')
    expect(s.title).toBe('IntelliMeet Session')
    expect(s.participants[0]).toMatchObject({ id: 'me', initials: 'US', language: 'Urdu', isMuted: false, isVideoOff: true })
  })

  test('TC-FE-81 going active starts the meeting clock; tick counts elapsed seconds', () => {
    useMeetingStore.getState().setStatus('active')
    vi.advanceTimersByTime(5000)
    useMeetingStore.getState().tick()
    expect(useMeetingStore.getState().elapsedSeconds).toBe(5)
  })

  test('TC-FE-82 participants can be added, updated and removed', () => {
    const st = useMeetingStore.getState()
    st.addParticipant({ ...st.participants[0], id: 'p2', name: 'Ali' })
    useMeetingStore.getState().updateParticipant('p2', { isMuted: true })
    expect(useMeetingStore.getState().participants.find((p) => p.id === 'p2')?.isMuted).toBe(true)
    useMeetingStore.getState().removeParticipant('p2')
    expect(useMeetingStore.getState().participants.map((p) => p.id)).toEqual(['me'])
  })

  test('TC-FE-83 sending a chat message shows it as "You" and emits it to the server, trimmed', () => {
    useMeetingStore.getState().sendMessage('  Hello  ')
    const msg = useMeetingStore.getState().messages[0]
    expect(msg).toMatchObject({ senderName: 'You', message: 'Hello', isOwn: true })
    expect(emit).toHaveBeenCalledWith('send-message', 'abc-defg-hij', expect.objectContaining({ message: 'Hello', senderName: 'usman' }))
  })

  test('TC-FE-84 blank chat messages are not sent', () => {
    useMeetingStore.getState().sendMessage('   ')
    expect(useMeetingStore.getState().messages).toHaveLength(0)
    expect(emit).not.toHaveBeenCalled()
  })

  test('TC-FE-85 incoming messages raise the unread badge; opening chat clears it', () => {
    const incoming = { senderId: 'p2', senderName: 'Ali', senderInitials: 'AL', message: 'Hi', timestamp: '10:00' }
    useMeetingStore.getState().receiveMessage(incoming)
    useMeetingStore.getState().receiveMessage(incoming)
    expect(useMeetingStore.getState().unreadCount).toBe(2)
    useMeetingStore.getState().clearUnread()
    expect(useMeetingStore.getState().unreadCount).toBe(0)
  })

  test('TC-FE-86 chat history marks my own old messages as "You"', () => {
    useMeetingStore.getState().loadHistory([
      { senderId: 'me', senderName: 'usman', senderInitials: 'US', message: 'mine', timestamp: 't' },
      { senderId: 'p2', senderName: 'Ali', senderInitials: 'AL', message: 'theirs', timestamp: 't' },
    ])
    const [mine, theirs] = useMeetingStore.getState().messages
    expect(mine).toMatchObject({ isOwn: true, senderName: 'You' })
    expect(theirs).toMatchObject({ isOwn: false, senderName: 'Ali' })
  })

  test('TC-FE-87 toggling mic / camera / screen updates me and tells the room', () => {
    const st = useMeetingStore.getState()
    st.toggleMic()
    expect(useMeetingStore.getState().localIsMuted).toBe(true)
    expect(emit).toHaveBeenLastCalledWith('toggle-media', 'abc-defg-hij', 'me', { isMuted: true })
    useMeetingStore.getState().toggleVideo()
    expect(emit).toHaveBeenLastCalledWith('toggle-media', 'abc-defg-hij', 'me', { isVideoOff: false })
    useMeetingStore.getState().toggleScreenShare()
    expect(useMeetingStore.getState().participants[0].isScreenSharing).toBe(true)
  })

  test('TC-FE-88 in-call notifications disappear after 2.5 seconds', () => {
    useMeetingStore.getState().toggleMic()
    expect(useMeetingStore.getState().events[0].message).toBe('You muted your microphone')
    vi.advanceTimersByTime(2600)
    expect(useMeetingStore.getState().events).toHaveLength(0)
  })

  test('TC-FE-89 leaving resets the whole meeting state', () => {
    useMeetingStore.getState().sendMessage('bye')
    useMeetingStore.getState().leaveMeeting()
    const s = useMeetingStore.getState()
    expect([s.meetingId, s.status, s.participants.length, s.messages.length]).toEqual([null, 'idle', 0, 0])
  })
})

describe('Toast store', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    useToastStore.setState({ toasts: [] })
  })
  afterEach(() => vi.useRealTimers())

  test('TC-FE-90 a toast appears and disappears after its duration (default 4 s)', () => {
    useToastStore.getState().addToast({ message: 'Saved', variant: 'success' })
    expect(useToastStore.getState().toasts[0]).toMatchObject({ message: 'Saved', duration: 4000 })
    vi.advanceTimersByTime(4001)
    expect(useToastStore.getState().toasts).toHaveLength(0)
  })

  test('TC-FE-91 a toast can be dismissed early', () => {
    useToastStore.getState().addToast({ message: 'x', variant: 'info', duration: 10000 })
    const id = useToastStore.getState().toasts[0].id
    useToastStore.getState().removeToast(id)
    expect(useToastStore.getState().toasts).toHaveLength(0)
  })
})
