/**
 * Component tests — route guards, UI primitives, and the Login, Register and
 * Join Meeting pages. The API is mocked; the Google button is replaced by a stub.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom'

vi.mock('@/components/auth/GoogleAuthButton', () => ({
  GoogleAuthButton: () => <button type="button">Continue with Google</button>,
}))

const api = vi.hoisted(() => ({
  login: vi.fn(),
  register: vi.fn(),
  getMeeting: vi.fn(),
  listMeetings: vi.fn(),
  getConfig: vi.fn(),
}))
vi.mock('@/lib/api', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...real,
    authApi: { ...real.authApi, login: api.login, register: api.register },
    aiApi: { ...real.aiApi, getConfig: api.getConfig },
    meetingApi: { ...real.meetingApi, get: api.getMeeting, list: api.listMeetings },
  }
})

import { ApiError } from '@/lib/api'
import { useAuthStore } from '@/store/useAuthStore'
import { ProtectedRoute } from '@/components/auth/ProtectedRoute'
import { PublicOnlyRoute } from '@/components/auth/PublicOnlyRoute'
import { safeRedirectTarget } from '@/components/auth/usePostLoginRedirect'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { LoginPage } from '@/pages/public/LoginPage'
import { RegisterPage } from '@/pages/public/RegisterPage'
import { JoinMeetingPage } from '@/pages/meeting/JoinMeetingPage'
import { CreateMeetingPage } from '@/pages/meeting/CreateMeetingPage'
import { DashboardPage } from '@/pages/dashboard/DashboardPage'

/** Shows the current path so tests can assert on navigation. */
function Where() {
  const loc = useLocation()
  return <div data-testid="where">{loc.pathname + loc.search}</div>
}

function renderAt(path: string, routes: React.ReactNode, state?: unknown) {
  return render(
    <MemoryRouter initialEntries={[{ pathname: path.split('?')[0], search: path.includes('?') ? '?' + path.split('?')[1] : '', state }]}>
      <Routes>
        {routes}
        <Route path="*" element={<Where />} />
      </Routes>
      <Where />
    </MemoryRouter>
  )
}
const where = () => screen.getAllByTestId('where').at(-1)!.textContent

const signedIn = () =>
  useAuthStore.setState({
    token: 't',
    user: { id: 'u1', name: 'U', email: 'u@x.com', preferences: { sourceLanguage: 'en', targetLanguage: 'en' } },
    isAuthenticated: true,
    sessionChecked: true,
    sessionVerified: true,
  })
const signedOut = () =>
  useAuthStore.setState({ token: null, user: null, isAuthenticated: false, sessionChecked: true, sessionVerified: false })

beforeEach(() => {
  signedOut()
  api.login.mockReset()
  api.register.mockReset()
  api.getMeeting.mockReset()
  api.listMeetings.mockReset()
  api.listMeetings.mockResolvedValue({ meetings: [] })
  api.getConfig.mockReset()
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
        code: 'zh',
        label: 'Chinese',
        rtl: false,
        transcriptionSupported: true,
        speechSynthesisSupported: true,
        translationSupported: true,
      },
    ],
  })
})

// ============================================================
describe('Route guards', () => {
  const protectedRoutes = (
    <Route element={<ProtectedRoute />}>
      <Route path="/dashboard" element={<p>Dashboard</p>} />
    </Route>
  )
  const guestRoutes = (
    <Route element={<PublicOnlyRoute />}>
      <Route path="/login" element={<p>Login form</p>} />
    </Route>
  )

  test('TC-FE-92 a signed-out visitor to a protected page is sent to /login', () => {
    renderAt('/dashboard', protectedRoutes)
    expect(screen.queryByText('Dashboard')).toBeNull()
    expect(where()).toBe('/login')
  })

  test('TC-FE-93 a signed-in user sees the protected page', () => {
    signedIn()
    renderAt('/dashboard', protectedRoutes)
    expect(screen.getByText('Dashboard')).toBeTruthy()
  })

  test('TC-FE-94 while a saved session is being checked, a neutral loading screen is shown', () => {
    useAuthStore.setState({ token: 't', sessionChecked: false })
    renderAt('/dashboard', protectedRoutes)
    expect(screen.getByRole('status')).toBeTruthy()
    expect(screen.queryByText('Dashboard')).toBeNull()
  })

  test('TC-FE-95 a signed-in user opening /login is sent to the dashboard', () => {
    signedIn()
    renderAt('/login', guestRoutes)
    expect(where()).toBe('/dashboard')
  })

  test('TC-FE-96 a signed-out user can open /login', () => {
    renderAt('/login', guestRoutes)
    expect(screen.getByText('Login form')).toBeTruthy()
  })

  test('TC-FE-97 after login the user returns to the page they first asked for', () => {
    expect(safeRedirectTarget({ from: { pathname: '/meet/abc-defg-hij', search: '?x=1' } })).toBe('/meet/abc-defg-hij?x=1')
  })

  test('TC-FE-98 open-redirect and loop targets are refused (fall back to /dashboard)', () => {
    for (const pathname of ['//evil.com', '/\\evil.com', 'https://evil.com', '/login', '/register', '/reset-password']) {
      expect(safeRedirectTarget({ from: { pathname } }), pathname).toBe('/dashboard')
    }
    expect(safeRedirectTarget(null)).toBe('/dashboard')
    expect(safeRedirectTarget({})).toBe('/dashboard')
  })
})

// ============================================================
describe('UI primitives', () => {
  test('TC-FE-99 Button shows a spinner and is disabled while loading', () => {
    const onClick = vi.fn()
    const { container } = render(<Button isLoading onClick={onClick}>Save</Button>)
    const btn = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(btn.disabled).toBe(true)
    expect(container.querySelector('.animate-spin')).toBeTruthy()
    fireEvent.click(btn)
    expect(onClick).not.toHaveBeenCalled()
  })

  test('TC-FE-100 Input shows its label, error text, or helper text', () => {
    const { rerender } = render(<Input label="Email" helperText="We never share it" />)
    expect(screen.getByText('Email')).toBeTruthy()
    expect(screen.getByText('We never share it')).toBeTruthy()
    rerender(<Input label="Email" helperText="We never share it" error="Required" />)
    expect(screen.getByText('Required')).toBeTruthy()
    expect(screen.queryByText('We never share it')).toBeNull()
  })
})

// ============================================================
describe('Dashboard instant meeting', () => {
  test('TC-FE-150 Start Now opens the meeting form with transcript options', async () => {
    signedIn()
    renderAt(
      '/dashboard',
      <>
        <Route path="/dashboard" element={<DashboardPage />} />
        <Route path="/meeting/create" element={<CreateMeetingPage />} />
      </>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Start Now' }))

    expect(where()).toBe('/meeting/create?type=instant')
    expect(await screen.findByLabelText('Record transcript and minutes')).toBeTruthy()
  })
})

// ============================================================
describe('Login page', () => {
  const page = () =>
    renderAt('/login', <Route path="/login" element={<LoginPage />} />)
  const email = () => screen.getByPlaceholderText('you@example.com')
  const password = () => screen.getByPlaceholderText('••••••••')
  const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Sign In' }))

  test('TC-FE-101 submitting an empty form shows both field errors and calls no API', () => {
    page()
    submit()
    expect(screen.getByText('Please enter your email address.')).toBeTruthy()
    expect(screen.getByText('Please enter your password.')).toBeTruthy()
    expect(api.login).not.toHaveBeenCalled()
  })

  test('TC-FE-102 an invalid email is flagged when leaving the field', () => {
    page()
    fireEvent.change(email(), { target: { value: 'not-an-email' } })
    fireEvent.blur(email())
    expect(screen.getByText('Please enter a valid email address.')).toBeTruthy()
  })

  test('TC-FE-103 the password can be shown and hidden', () => {
    page()
    expect(password().getAttribute('type')).toBe('password')
    fireEvent.click(screen.getByLabelText('Show password'))
    expect(screen.getByPlaceholderText('••••••••').getAttribute('type')).toBe('text')
  })

  test('TC-FE-104 a successful login stores the session and goes to the dashboard', async () => {
    api.login.mockResolvedValue({ token: 'jwt', user: { _id: 'u1', fullName: 'Usman', email: 'u@x.com' } })
    page()
    fireEvent.change(email(), { target: { value: 'u@x.com' } })
    fireEvent.change(password(), { target: { value: 'Secret1!' } })
    submit()
    await waitFor(() => expect(where()).toBe('/dashboard'))
    expect(api.login).toHaveBeenCalledWith({ email: 'u@x.com', password: 'Secret1!' })
    expect(useAuthStore.getState().token).toBe('jwt')
    expect(useAuthStore.getState().user?.name).toBe('Usman')
  })

  test('TC-FE-105 wrong credentials show the server message', async () => {
    api.login.mockRejectedValue(new ApiError('Invalid email or password', 401))
    page()
    fireEvent.change(email(), { target: { value: 'u@x.com' } })
    fireEvent.change(password(), { target: { value: 'nope' } })
    submit()
    expect(await screen.findByText('Invalid email or password')).toBeTruthy()
    expect(useAuthStore.getState().token).toBeNull()
  })

  test('TC-FE-106 a network failure shows a connection message', async () => {
    api.login.mockRejectedValue(new TypeError('Failed to fetch'))
    page()
    fireEvent.change(email(), { target: { value: 'u@x.com' } })
    fireEvent.change(password(), { target: { value: 'x' } })
    submit()
    expect(await screen.findByText('Unable to connect to server. Please try again later.')).toBeTruthy()
  })

  test('TC-FE-107 an unverified account is sent to the verify-email page', async () => {
    api.login.mockRejectedValue(new ApiError('Email not verified', 403))
    page()
    fireEvent.change(email(), { target: { value: 'u@x.com' } })
    fireEvent.change(password(), { target: { value: 'x' } })
    submit()
    await waitFor(() => expect(where()).toBe('/verify-email?email=u%40x.com'))
  })

  test('TC-FE-108 the page links to forgot-password, sign-up and Google sign-in', () => {
    page()
    expect(screen.getByText('Forgot password?').closest('a')?.getAttribute('href')).toBe('/forgot-password')
    expect(screen.getByText('Create one for free').closest('a')?.getAttribute('href')).toBe('/register')
    expect(screen.getByText('Continue with Google')).toBeTruthy()
  })
})

// ============================================================
describe('Register page', () => {
  const page = () => renderAt('/register', <Route path="/register" element={<RegisterPage />} />)
  const fill = (name: string, email: string, pwd: string, confirm: string) => {
    fireEvent.change(screen.getByPlaceholderText('John Doe'), { target: { value: name } })
    fireEvent.change(screen.getByPlaceholderText('you@example.com'), { target: { value: email } })
    const [p, c] = screen.getAllByPlaceholderText('••••••••')
    fireEvent.change(p, { target: { value: pwd } })
    fireEvent.change(c, { target: { value: confirm } })
  }
  const submit = () => fireEvent.submit(screen.getByRole('button', { name: 'Sign Up' }).closest('form')!)

  test('TC-FE-109 an empty form shows every required-field error', () => {
    page()
    submit()
    for (const msg of ['Full name is required.', 'Email address is required.', 'Password is required.', 'Please confirm your password.']) {
      expect(screen.getByText(msg)).toBeTruthy()
    }
    expect(api.register).not.toHaveBeenCalled()
  })

  test('TC-FE-110 the same name/email/password rules as the server are checked in the browser', () => {
    page()
    fill('Usman 7', 'bad-email', 'weak', 'weak')
    submit()
    expect(screen.getByText('Full name can only contain letters and spaces.')).toBeTruthy()
    expect(screen.getByText('Please enter a valid email address.')).toBeTruthy()
    expect(screen.getByText('Password must be at least 8 characters.')).toBeTruthy()
  })

  test('TC-FE-111 each missing password ingredient has its own message', () => {
    const cases: Array<[string, string]> = [
      ['lowercase1!', 'Password must contain at least one uppercase letter.'],
      ['UPPERCASE1!', 'Password must contain at least one lowercase letter.'],
      ['NoNumbers!!', 'Password must contain at least one number.'],
      ['NoSpecial11', 'Password must contain at least one special character.'],
    ]
    for (const [pwd, msg] of cases) {
      const { unmount } = page()
      fill('Usman Hassan', 'u@x.com', pwd, pwd)
      submit()
      expect(screen.getByText(msg), pwd).toBeTruthy()
      unmount()
    }
  })

  test('TC-FE-112 mismatched passwords are caught', () => {
    page()
    fill('Usman Hassan', 'u@x.com', 'StrongPass1!', 'StrongPass2!')
    submit()
    expect(screen.getByText('Passwords do not match.')).toBeTruthy()
  })

  test('TC-FE-113 a valid sign-up calls the API and goes to email verification (not logged in)', async () => {
    api.register.mockResolvedValue({ user: {} })
    page()
    fill('Usman Hassan', 'u@x.com', 'StrongPass1!', 'StrongPass1!')
    submit()
    await waitFor(() => expect(where()).toBe('/verify-email?email=u%40x.com'))
    expect(api.register).toHaveBeenCalledWith({ fullName: 'Usman Hassan', email: 'u@x.com', password: 'StrongPass1!' })
    expect(useAuthStore.getState().token).toBeNull()
  })

  test('TC-FE-114 server field errors are shown under the matching field', async () => {
    api.register.mockRejectedValue(
      new ApiError('Validation failed', 422, [{ field: 'email', message: "Temporary or disposable email addresses aren't allowed." }])
    )
    page()
    fill('Usman Hassan', 'u@mailinator.com', 'StrongPass1!', 'StrongPass1!')
    submit()
    expect(await screen.findByText("Temporary or disposable email addresses aren't allowed.")).toBeTruthy()
  })

  test('TC-FE-115 an existing account shows the conflict message', async () => {
    api.register.mockRejectedValue(new ApiError('An account with this email already exists', 409))
    page()
    fill('Usman Hassan', 'u@x.com', 'StrongPass1!', 'StrongPass1!')
    submit()
    expect(await screen.findByText('An account with this email already exists')).toBeTruthy()
  })
})

// ============================================================
describe('Join meeting page', () => {
  const page = () => renderAt('/join', <Route path="/join" element={<JoinMeetingPage />} />)
  const type = (v: string) => fireEvent.change(screen.getByLabelText('Meeting code'), { target: { value: v } })
  const join = () => fireEvent.click(screen.getByRole('button', { name: /Join Meeting/ }))

  test('TC-FE-116 an empty code asks for one', () => {
    page()
    join()
    expect(screen.getByRole('alert').textContent).toBe('Meeting code is required.')
  })

  test('TC-FE-117 a malformed code is rejected before contacting the server', () => {
    page()
    type('hello')
    join()
    expect(screen.getByRole('alert').textContent).toMatch(/Codes look like abc-defg-hij/)
    expect(api.getMeeting).not.toHaveBeenCalled()
  })

  test('TC-FE-118 a valid code (even pasted as a link) opens the lobby', async () => {
    api.getMeeting.mockResolvedValue({ meeting: { meetingId: 'abc-defg-hij', status: 'CREATED' } })
    page()
    type('https://intellimeet.app/meet/ABC-DEFG-HIJ')
    join()
    await waitFor(() => expect(where()).toBe('/meet/abc-defg-hij'))
    expect(api.getMeeting).toHaveBeenCalledWith('abc-defg-hij')
  })

  test('TC-FE-119 ended and cancelled meetings explain why you cannot join', async () => {
    api.getMeeting.mockResolvedValueOnce({ meeting: { meetingId: 'abc-defg-hij', status: 'ENDED' } })
    page()
    type('abc-defg-hij')
    join()
    expect(await screen.findByText('This meeting has ended.')).toBeTruthy()
    api.getMeeting.mockResolvedValueOnce({ meeting: { meetingId: 'abc-defg-hij', status: 'CANCELLED' } })
    join()
    expect(await screen.findByText('This meeting was cancelled by the host.')).toBeTruthy()
  })

  test('TC-FE-120 server errors are translated to friendly text', async () => {
    api.getMeeting.mockRejectedValue(new ApiError('nope', 404, [], 'MEETING_NOT_FOUND'))
    page()
    type('abc-defg-hij')
    join()
    expect(await screen.findByText('Meeting not found. Check the code and try again.')).toBeTruthy()
  })
})
