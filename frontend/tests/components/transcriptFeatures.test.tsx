/**
 * Component tests — transcript & minutes in the UI, and the production
 * "media server not set up" screen.
 *   Create Meeting: the transcript switch is sent with the meeting
 *   My Meetings:    Transcript / Minutes downloads and Regenerate
 *   Meeting room:   "Transcribing" badge; no silent peer-to-peer fallback
 *   lib/api.ts:     authenticated text downloads
 */
import { describe, test, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

const api = vi.hoisted(() => ({
  getConfig: vi.fn(),
  create: vi.fn(),
  list: vi.fn(),
  minutes: vi.fn(),
  downloadText: vi.fn(),
  regenerateMinutes: vi.fn(),
}))
vi.mock('@/lib/api', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...real,
    aiApi: {
      ...real.aiApi,
      getConfig: api.getConfig,
    },
    meetingApi: {
      ...real.meetingApi,
      create: api.create,
      list: api.list,
      minutes: api.minutes,
      downloadText: api.downloadText,
      regenerateMinutes: api.regenerateMinutes,
    },
    __realMeetingApi: real.meetingApi,
  }
})

const room = vi.hoisted(() => ({ phase: { kind: 'unavailable' } as { kind: string }, meshAllowed: false }))
vi.mock('@/hooks/useLiveKitMeeting', () => ({
  useLiveKitMeeting: () => ({
    room: null,
    phase: room.phase,
    meeting: null,
    role: 'PARTICIPANT',
    identity: 'u1',
    mediaError: null,
    needsAudioUnlock: false,
    unlockAudio: () => {},
    retry: () => {},
  }),
}))
vi.mock('@/lib/iceServers', () => ({
  meshFallbackAllowed: () => room.meshAllowed,
  iceServers: () => [],
  turnServer: () => null,
}))

import * as apiModule from '@/lib/api'
import { ApiError } from '@/lib/api'
import { useAuthStore } from '@/store/useAuthStore'
import { CreateMeetingPage } from '@/pages/meeting/CreateMeetingPage'
import { MyMeetingsPage } from '@/pages/dashboard/MyMeetingsPage'
import { LiveKitMeetingRoom } from '@/pages/meeting/LiveKitMeetingRoom'
import { TranscriptBadge } from '@/components/meeting/TranscriptBadge'

const realMeetingApi = (apiModule as unknown as { __realMeetingApi: typeof apiModule.meetingApi }).__realMeetingApi

const endedMeeting = (overrides: Record<string, unknown> = {}) => ({
  meetingId: 'abc-defg-hij',
  title: 'Release planning',
  status: 'ENDED',
  host: { id: 'u1', name: 'U' },
  isHost: true,
  joined: true,
  locked: false,
  scheduledFor: null,
  durationMinutes: 60,
  joinWindowMinutes: 15,
  timezone: 'UTC',
  invitees: [],
  inviteeCount: 0,
  inviteOnly: false,
  opensAt: null,
  closesAt: null,
  cancelledAt: null,
  cancelledReason: null,
  endedReason: 'HOST_ENDED',
  reminders: [],
  sourceLanguage: 'en',
  targetLanguage: 'ur',
  transcript: { enabled: true, language: 'en' },
  startedAt: new Date(Date.now() - 3_600_000).toISOString(),
  endedAt: new Date(Date.now() - 600_000).toISOString(),
  createdAt: new Date(Date.now() - 7_200_000).toISOString(),
  url: 'http://localhost/meet/abc-defg-hij',
  ...overrides,
})

beforeEach(() => {
  Object.values(api).forEach((fn) => fn.mockReset())
  api.getConfig.mockResolvedValue({
    languages: [
      {
        code: 'en',
        label: 'English',
        rtl: false,
        transcriptionSupported: true,
        speechSynthesisSupported: true,
        translationSupported: true,
      },
      {
        code: 'ur',
        label: 'Urdu',
        rtl: true,
        transcriptionSupported: false,
        speechSynthesisSupported: false,
        translationSupported: true,
      },
    ],
  })
  useAuthStore.setState({
    token: 't',
    user: { id: 'u1', name: 'U', email: 'u@x.com', preferences: { sourceLanguage: 'en', targetLanguage: 'en' } },
  } as never)
})

// ------------------------------------------------------------
describe('Create Meeting: transcript switch', () => {
  const renderPage = () =>
    render(
      <MemoryRouter initialEntries={['/meeting/create']}>
        <Routes>
          <Route path="/meeting/create" element={<CreateMeetingPage />} />
        </Routes>
      </MemoryRouter>
    )

  const waitForLanguages = () =>
    waitFor(() => {
      expect((screen.getByRole('button', { name: 'Create Meeting' }) as HTMLButtonElement).disabled).toBe(false)
    })

  test('TC-FE-140 off by default: the meeting is created without a transcript', async () => {
    api.create.mockResolvedValue({ meeting: endedMeeting({ status: 'CREATED' }) })
    renderPage()
    await waitForLanguages()
    expect(screen.queryByText('Transcript language')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Create Meeting' }))
    await waitFor(() => expect(api.create).toHaveBeenCalled())
    expect(api.create.mock.calls[0][0]).toMatchObject({ transcriptEnabled: false })
    expect(api.create.mock.calls[0][0].transcriptLanguage).toBeUndefined()
  })

  test('TC-FE-141 switching it on shows the language and sends both with the meeting', async () => {
    api.create.mockResolvedValue({ meeting: endedMeeting({ status: 'CREATED' }) })
    renderPage()
    await waitForLanguages()
    fireEvent.click(screen.getByLabelText('Record transcript and minutes'))
    expect(screen.getByText('Transcript language')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Create Meeting' }))
    await waitFor(() => expect(api.create).toHaveBeenCalled())
    expect(api.create.mock.calls[0][0]).toMatchObject({ transcriptEnabled: true, transcriptLanguage: 'en' })
  })
})

// ------------------------------------------------------------
describe('My Meetings: transcript and minutes', () => {
  const showPast = async () => {
    render(
      <MemoryRouter>
        <MyMeetingsPage />
      </MemoryRouter>
    )
    fireEvent.click(await screen.findByRole('tab', { name: /past/i }))
  }

  test('TC-FE-142 a finished, transcribed meeting offers both downloads when minutes are ready', async () => {
    api.list.mockResolvedValue({ meetings: [endedMeeting()] })
    api.minutes.mockResolvedValue({ meetingId: 'abc-defg-hij', minutes: { status: 'READY' } })
    api.downloadText.mockResolvedValue(undefined)
    await showPast()
    const minutesButton = await screen.findByRole('button', { name: /^Minutes$/ })
    await waitFor(() => expect((minutesButton as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: /Transcript/ }))
    fireEvent.click(minutesButton)
    await waitFor(() => expect(api.downloadText).toHaveBeenCalledTimes(2))
    expect(api.downloadText.mock.calls).toEqual([
      ['abc-defg-hij', 'transcript'],
      ['abc-defg-hij', 'minutes'],
    ])
  })

  test('TC-FE-143 failed minutes can be regenerated by the host', async () => {
    api.list.mockResolvedValue({ meetings: [endedMeeting()] })
    api.minutes.mockResolvedValue({ meetingId: 'abc-defg-hij', minutes: { status: 'FAILED' } })
    api.regenerateMinutes.mockResolvedValue({ minutes: { status: 'PENDING' } })
    await showPast()
    expect(await screen.findByText(/Minutes failed/)).toBeTruthy()
    fireEvent.click(screen.getByLabelText('Regenerate minutes'))
    await waitFor(() => expect(api.regenerateMinutes).toHaveBeenCalledWith('abc-defg-hij'))
  })

  test('TC-FE-144 guests see downloads but no Regenerate; untranscribed meetings show neither', async () => {
    api.list.mockResolvedValue({
      meetings: [
        endedMeeting({ isHost: false }),
        endedMeeting({ meetingId: 'zzz-zzzz-zzz', title: 'No transcript', transcript: { enabled: false, language: null } }),
      ],
    })
    api.minutes.mockResolvedValue({ meetingId: 'abc-defg-hij', minutes: { status: 'FAILED' } })
    await showPast()
    expect(await screen.findAllByRole('button', { name: /Transcript/ })).toHaveLength(1)
    expect(screen.queryByLabelText('Regenerate minutes')).toBeNull()
  })
})

// ------------------------------------------------------------
describe('Meeting room', () => {
  test('TC-FE-145 the "Transcribing" badge shows only while the meeting is transcribed', () => {
    const { rerender } = render(<TranscriptBadge enabled />)
    expect(screen.getByRole('status').textContent).toMatch(/Transcribing/)
    rerender(<TranscriptBadge enabled={false} />)
    expect(screen.queryByRole('status')).toBeNull()
  })

  const renderRoom = () =>
    render(
      <MemoryRouter>
        <LiveKitMeetingRoom meetingId="abc-defg-hij" fallback={<div>peer-to-peer fallback</div>} />
      </MemoryRouter>
    )

  test('TC-FE-146 without a media server, production shows an error instead of a call that cannot connect', () => {
    room.meshAllowed = false
    renderRoom()
    expect(screen.getByText('Meetings are unavailable')).toBeTruthy()
    expect(screen.queryByText('peer-to-peer fallback')).toBeNull()
  })

  test('TC-FE-147 where the fallback is allowed (dev, or TURN configured), it is used', () => {
    room.meshAllowed = true
    renderRoom()
    expect(screen.getByText('peer-to-peer fallback')).toBeTruthy()
  })
})

// ------------------------------------------------------------
describe('Authenticated text downloads', () => {
  test('TC-FE-148 the file is fetched with the session token and saved under its name', async () => {
    const fetchMock = vi.fn(async () => new Response('hello', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const created = vi.fn(() => 'blob:x')
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: created, revokeObjectURL: vi.fn() }))
    const clicked: string[] = []
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this.download)
    })
    await realMeetingApi.downloadText('abc-defg-hij', 'transcript')
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toMatch(/\/meetings\/abc-defg-hij\/transcript\?format=txt$/)
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer t')
    expect(clicked).toEqual(['transcript-abc-defg-hij.txt'])
    click.mockRestore()
    vi.unstubAllGlobals()
  })

  test('TC-FE-149 a refused download surfaces the server message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ success: false, message: 'The minutes are not ready yet.', code: 'MINUTES_NOT_READY' }), { status: 404 }))
    )
    const err = await realMeetingApi.downloadText('abc-defg-hij', 'minutes').catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.message).toBe('The minutes are not ready yet.')
    expect(err.code).toBe('MINUTES_NOT_READY')
    vi.unstubAllGlobals()
  })
})
