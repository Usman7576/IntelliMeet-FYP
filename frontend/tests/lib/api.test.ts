/**
 * Unit tests — src/lib/api.ts (HTTP client, endpoint wiring, error messages)
 * `fetch` is mocked; no backend is needed.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest'
import { authApi, userApi, meetingApi, aiApi, ApiError, toApiError, describeApiError } from '@/lib/api'
import { useAuthStore } from '@/store/useAuthStore'

const ok = (data: unknown, status = 200) =>
  ({ ok: true, status, json: async () => ({ success: true, message: 'ok', data }) }) as Response
const fail = (status: number, body: object | null) =>
  ({
    ok: false,
    status,
    json: async () => {
      if (body === null) throw new SyntaxError('Unexpected token <')
      return { success: false, ...body }
    },
  }) as Response

let fetchMock: ReturnType<typeof vi.fn>
beforeEach(() => {
  fetchMock = vi.fn(async () => ok({}))
  vi.stubGlobal('fetch', fetchMock)
  useAuthStore.setState({ token: null, user: null, isAuthenticated: false })
})
const lastCall = () => {
  const [url, init] = fetchMock.mock.calls.at(-1)!
  return { url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers }
}

describe('Request wrapper', () => {
  test('TC-FE-56 sends JSON and attaches the Bearer token when signed in', async () => {
    useAuthStore.setState({ token: 'jwt-123' })
    await userApi.getProfile()
    const { headers } = lastCall()
    expect(headers['Content-Type']).toBe('application/json')
    expect(headers['Authorization']).toBe('Bearer jwt-123')
  })

  test('TC-FE-57 sends no Authorization header when signed out', async () => {
    await authApi.login({ email: 'a@b.com', password: 'x' })
    expect(lastCall().headers['Authorization']).toBeUndefined()
  })

  test('TC-FE-58 returns only the data part of a successful response', async () => {
    fetchMock.mockResolvedValueOnce(ok({ meeting: { meetingId: 'abc-defg-hij' } }))
    expect(await meetingApi.get('abc-defg-hij')).toEqual({ meeting: { meetingId: 'abc-defg-hij' } })
  })

  test('TC-FE-59 a server error becomes ApiError with status, code and field errors', async () => {
    fetchMock.mockResolvedValueOnce(
      fail(422, { message: 'Validation failed', code: 'VALIDATION_FAILED', errors: [{ field: 'email', message: 'Bad email' }] })
    )
    const err = await authApi.register({ fullName: 'A', email: 'x', password: 'y' }).catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.status).toBe(422)
    expect(err.code).toBe('VALIDATION_FAILED')
    expect(err.errors[0]).toEqual({ field: 'email', message: 'Bad email' })
  })

  test('TC-FE-60 a network failure becomes ApiError status 0 / NETWORK', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const err = await userApi.getProfile().catch((e) => e)
    expect(err.status).toBe(0)
    expect(err.code).toBe('NETWORK')
  })

  test('TC-FE-61 a non-JSON reply (proxy error page) is handled, not crashed on', async () => {
    fetchMock.mockResolvedValueOnce(fail(502, null))
    const err = await userApi.getProfile().catch((e) => e)
    expect(err.status).toBe(502)
    expect(err.message).toBe('Request failed (502)')
  })

  test('TC-FE-62 an expired/invalid session token logs the user out', async () => {
    useAuthStore.setState({ token: 'old', user: { id: 'u' } as never, isAuthenticated: true })
    fetchMock.mockResolvedValueOnce(fail(401, { message: 'Token has expired', code: 'TOKEN_INVALID' }))
    await userApi.getProfile().catch(() => {})
    expect(useAuthStore.getState().token).toBeNull()
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
  })

  test('TC-FE-63 a wrong-password 401 does NOT log anyone out', async () => {
    useAuthStore.setState({ token: 'keep', isAuthenticated: true })
    fetchMock.mockResolvedValueOnce(fail(401, { message: 'Incorrect current password' }))
    await userApi.updatePassword({ currentPassword: 'x', newPassword: 'y' }).catch(() => {})
    expect(useAuthStore.getState().token).toBe('keep')
  })
})

describe('Endpoint wiring (method + path + body)', () => {
  const cases: Array<[string, () => Promise<unknown>, string, string, unknown?]> = [
    ['register', () => authApi.register({ fullName: 'A B', email: 'a@b.com', password: 'P' }), 'POST', '/auth/register', { fullName: 'A B', email: 'a@b.com', password: 'P' }],
    ['login', () => authApi.login({ email: 'a@b.com', password: 'P' }), 'POST', '/auth/login'],
    ['google', () => authApi.googleAuth('gtok'), 'POST', '/auth/google', { token: 'gtok' }],
    ['verify OTP', () => authApi.verifyOtp({ email: 'a@b.com', otp: '123456' }), 'POST', '/auth/verify-otp'],
    ['resend OTP', () => authApi.resendOtp('a@b.com'), 'POST', '/auth/resend-otp', { email: 'a@b.com' }],
    ['forgot password', () => authApi.forgotPassword('a@b.com'), 'POST', '/auth/forgot-password'],
    ['reset password', () => authApi.resetPassword('NewPass1!', 'tok'), 'POST', '/auth/reset-password', { password: 'NewPass1!', token: 'tok' }],
    ['get profile', () => userApi.getProfile(), 'GET', '/users/profile'],
    ['update profile', () => userApi.updateProfile({ fullName: 'N' }), 'PUT', '/users/profile'],
    ['preferences', () => userApi.updatePreferences({ spokenLanguage: 'ur' }), 'PATCH', '/users/preferences'],
    ['password', () => userApi.updatePassword({ currentPassword: 'a', newPassword: 'b' }), 'PUT', '/users/password'],
    ['delete account', () => userApi.deleteAccount(), 'DELETE', '/users/profile'],
    ['upload avatar', () => userApi.uploadAvatar('data:x'), 'PUT', '/users/profile/avatar', { image: 'data:x' }],
    ['remove avatar', () => userApi.removeAvatar(), 'DELETE', '/users/profile/avatar'],
    ['create meeting', () => meetingApi.create({ title: 'T' }), 'POST', '/meetings'],
    ['list meetings', () => meetingApi.list('ENDED'), 'GET', '/meetings?status=ENDED'],
    ['get meeting', () => meetingApi.get('abc-defg-hij'), 'GET', '/meetings/abc-defg-hij'],
    ['update meeting', () => meetingApi.update('abc-defg-hij', { locked: true }), 'PATCH', '/meetings/abc-defg-hij', { locked: true }],
    ['reschedule', () => meetingApi.reschedule('abc-defg-hij', { scheduledFor: '2030-01-01T00:00:00Z' }), 'POST', '/meetings/abc-defg-hij/reschedule'],
    ['cancel', () => meetingApi.cancel('abc-defg-hij', 'ill'), 'POST', '/meetings/abc-defg-hij/cancel', { reason: 'ill' }],
    ['end', () => meetingApi.end('abc-defg-hij'), 'POST', '/meetings/abc-defg-hij/end'],
    ['token', () => meetingApi.token('abc-defg-hij'), 'POST', '/meetings/abc-defg-hij/token'],
    ['remove', () => meetingApi.removeParticipant('abc-defg-hij', 'u1'), 'DELETE', '/meetings/abc-defg-hij/participants/u1'],
    ['remove+ban', () => meetingApi.removeParticipant('abc-defg-hij', 'u1', true), 'DELETE', '/meetings/abc-defg-hij/participants/u1?ban=true'],
    ['mute', () => meetingApi.muteParticipant('abc-defg-hij', 'u1', 'camera'), 'POST', '/meetings/abc-defg-hij/participants/u1/mute', { source: 'camera' }],
    ['AI config', () => aiApi.getConfig(), 'GET', '/ai/config'],
    ['translate', () => aiApi.translate({ text: 'hi', sourceLanguage: 'en', targetLanguage: 'ur' }), 'POST', '/ai/translate'],
  ]

  test.each(cases)('TC-FE-64 %s', async (_name, call, method, path, body) => {
    await call()
    const c = lastCall()
    expect(c.method).toBe(method)
    expect(c.url.endsWith(path)).toBe(true)
    if (body !== undefined) expect(c.body).toEqual(body)
  })

  test('TC-FE-65 meeting codes and identities are URL-encoded', async () => {
    await meetingApi.get('a/b?c')
    expect(lastCall().url.endsWith('/meetings/a%2Fb%3Fc')).toBe(true)
  })

  test('TC-FE-66 cancelling without a reason sends an empty body', async () => {
    await meetingApi.cancel('abc-defg-hij')
    expect(lastCall().body).toEqual({})
  })
})

describe('Friendly error messages', () => {
  const coded = (code: string, message = 'server message', errors: Array<{ field?: string; message: string }> = []) =>
    new ApiError(message, 400, errors, code)

  test('TC-FE-67 every known error code has a human-readable message', () => {
    const expectations: Record<string, RegExp> = {
      INVALID_MEETING_ID: /abc-defg-hij/,
      MEETING_NOT_FOUND: /not found/i,
      MEETING_ENDED: /has ended/,
      MEETING_CANCELLED: /cancelled/,
      MEETING_EXPIRED: /has passed/,
      MEETING_NOT_OPEN: /hasn't opened/,
      NOT_INVITED: /invite-only/,
      MEETING_NOT_RESCHEDULABLE: /can no longer be changed/,
      MEETING_NOT_CANCELLABLE: /can no longer be cancelled/,
      INVALID_SCHEDULE: /future/,
      IMAGE_TOO_LARGE: /too large/,
      MEETING_LOCKED: /locked/,
      PARTICIPANT_BANNED: /removed/,
      NOT_HOST: /Only the host/,
      LIVEKIT_NOT_CONFIGURED: /media server/,
      LIVEKIT_ERROR: /media server/,
      PARTICIPANT_NOT_FOUND: /no longer in the meeting/,
      TRACK_NOT_FOUND: /already turned off/,
      UNAUTHORIZED: /sign in again/,
      RATE_LIMITED: /Too many attempts/,
      TRANSLATION_NOT_CONFIGURED: /not configured/,
      TRANSLATION_UNAVAILABLE: /unavailable/,
      LANGUAGE_UNSUPPORTED: /not supported/,
      NETWORK: /Unable to connect/,
    }
    for (const [code, pattern] of Object.entries(expectations)) {
      expect(describeApiError(coded(code)), code).toMatch(pattern)
    }
  })

  test('TC-FE-68 validation errors show the first field message', () => {
    expect(describeApiError(coded('VALIDATION_FAILED', 'Validation failed', [{ field: 'title', message: 'Title too long' }]))).toBe(
      'Title too long'
    )
  })

  test('TC-FE-69 unknown codes fall back to the server message, then a generic one', () => {
    expect(describeApiError(coded('SOMETHING_NEW', 'Specific reason'))).toBe('Specific reason')
    expect(describeApiError(new ApiError('', 500))).toBe('Something went wrong. Please try again.')
  })

  test('TC-FE-70 toApiError wraps any thrown value', () => {
    const e = toApiError(new Error('boom'))
    expect(e).toBeInstanceOf(ApiError)
    expect(e.code).toBe('NETWORK')
    expect(toApiError('weird').message).toBe('Unable to connect to server')
    const original = new ApiError('x', 404)
    expect(toApiError(original)).toBe(original)
  })
})
