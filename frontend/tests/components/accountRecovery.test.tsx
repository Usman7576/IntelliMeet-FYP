/**
 * Component tests — Verify Email (OTP), Forgot Password and Reset Password pages.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom'

const api = vi.hoisted(() => ({
  verifyOtp: vi.fn(),
  resendOtp: vi.fn(),
  forgotPassword: vi.fn(),
  resetPassword: vi.fn(),
}))
vi.mock('@/lib/api', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/api')>()
  return { ...real, authApi: { ...real.authApi, ...api } }
})

import { ApiError } from '@/lib/api'
import { useAuthStore } from '@/store/useAuthStore'
import { useToastStore } from '@/store/useToastStore'
import { VerifyEmailPage } from '@/pages/public/VerifyEmailPage'
import { ForgotPasswordPage } from '@/pages/public/ForgotPasswordPage'
import { ResetPasswordPage } from '@/pages/public/ResetPasswordPage'

function Where() {
  const l = useLocation()
  return <div data-testid="where">{l.pathname}</div>
}
const renderAt = (url: string, path: string, el: React.ReactNode) =>
  render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path={path} element={el} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>
  )
const where = () => screen.queryByTestId('where')?.textContent
const toasts = () => useToastStore.getState().toasts.map((t) => t.message)

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset())
  useToastStore.setState({ toasts: [] })
  useAuthStore.getState().logout()
})

// ============================================================
describe('Verify email (OTP) page', () => {
  const page = () => renderAt('/verify-email?email=u%40x.com', '/verify-email', <VerifyEmailPage />)
  const boxes = () => screen.getAllByRole('textbox') as HTMLInputElement[]
  const typeCode = (code: string) => code.split('').forEach((d, i) => fireEvent.change(boxes()[i], { target: { value: d } }))
  const verify = () => fireEvent.click(screen.getByRole('button', { name: /Verify Account/ }))

  test('TC-FE-121 without an email in the link the user is sent back to /register', () => {
    renderAt('/verify-email', '/verify-email', <VerifyEmailPage />)
    expect(where()).toBe('/register')
  })

  test('TC-FE-122 shows six single-digit boxes and refuses letters', () => {
    page()
    expect(boxes()).toHaveLength(6)
    fireEvent.change(boxes()[0], { target: { value: 'a' } })
    expect(boxes()[0].value).toBe('')
    fireEvent.change(boxes()[0], { target: { value: '7' } })
    expect(boxes()[0].value).toBe('7')
  })

  test('TC-FE-123 pasting a 6-digit code fills every box', () => {
    page()
    fireEvent.paste(boxes()[0], { clipboardData: { getData: () => '123456' } })
    expect(boxes().map((b) => b.value).join('')).toBe('123456')
  })

  test('TC-FE-124 an incomplete code is refused without calling the server', () => {
    page()
    typeCode('123')
    verify()
    expect(screen.getByText('Please enter all 6 digits')).toBeTruthy()
    expect(api.verifyOtp).not.toHaveBeenCalled()
  })

  test('TC-FE-125 the right code signs the user in and goes to the dashboard', async () => {
    api.verifyOtp.mockResolvedValue({ token: 'jwt', user: { _id: 'u1', fullName: 'U', email: 'u@x.com' } })
    page()
    typeCode('123456')
    verify()
    await waitFor(() => expect(where()).toBe('/dashboard'))
    expect(api.verifyOtp).toHaveBeenCalledWith({ email: 'u@x.com', otp: '123456' })
    expect(useAuthStore.getState().token).toBe('jwt')
    expect(toasts()).toContain('Email verified successfully!')
  })

  test('TC-FE-126 a wrong code shows the server message and does not sign in', async () => {
    api.verifyOtp.mockRejectedValue(new ApiError('Invalid OTP code', 401))
    page()
    typeCode('000000')
    verify()
    expect(await screen.findByText('Invalid OTP code')).toBeTruthy()
    expect(useAuthStore.getState().token).toBeNull()
  })

  describe('resend', () => {
    beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }))
    afterEach(() => vi.useRealTimers())

    test('TC-FE-127 "Resend" is locked for 60 seconds, then sends a new code', async () => {
      api.resendOtp.mockResolvedValue({})
      page()
      const btn = () => screen.getByRole('button', { name: /Resend/ }) as HTMLButtonElement
      expect(btn().textContent).toMatch(/Resend code in 60s/)
      expect(btn().disabled).toBe(true)
      await act(async () => {
        for (let i = 0; i < 61; i++) vi.advanceTimersByTime(1000)
      })
      expect(btn().textContent).toMatch(/Resend Code/)
      fireEvent.click(btn())
      await waitFor(() => expect(api.resendOtp).toHaveBeenCalledWith('u@x.com'))
      await waitFor(() => expect(toasts()).toContain('A new code has been sent to your email'))
      expect(btn().textContent).toMatch(/Resend code in 60s/)
    })
  })
})

// ============================================================
describe('Forgot password page', () => {
  const page = () => renderAt('/forgot-password', '/forgot-password', <ForgotPasswordPage />)
  const send = (email: string) => {
    fireEvent.change(screen.getByPlaceholderText('you@example.com'), { target: { value: email } })
    fireEvent.click(screen.getByRole('button', { name: /Send Reset Link/ }))
  }

  test('TC-FE-128 a known email shows "Check your inbox"', async () => {
    api.forgotPassword.mockResolvedValue({})
    page()
    send('u@x.com')
    expect(await screen.findByText('Check your inbox')).toBeTruthy()
    expect(api.forgotPassword).toHaveBeenCalledWith('u@x.com')
    expect(screen.getByText('Return to Sign In').closest('a')?.getAttribute('href')).toBe('/login')
  })

  test('TC-FE-129 an unknown email shows the server message', async () => {
    api.forgotPassword.mockRejectedValue(new ApiError('No account found with that email address', 404))
    page()
    send('nobody@x.com')
    expect(await screen.findByText('No account found with that email address')).toBeTruthy()
  })

  test('TC-FE-130 a network failure shows a retry message', async () => {
    api.forgotPassword.mockRejectedValue(new TypeError('Failed to fetch'))
    page()
    send('u@x.com')
    expect(await screen.findByText('Unable to process request. Please try again.')).toBeTruthy()
  })
})

// ============================================================
describe('Reset password page', () => {
  const page = (url = '/reset-password?token=abc123') => renderAt(url, '/reset-password', <ResetPasswordPage />)
  const fill = (p: string, c: string) => {
    const [a, b] = screen.getAllByPlaceholderText('••••••••')
    fireEvent.change(a, { target: { value: p } })
    fireEvent.change(b, { target: { value: c } })
    fireEvent.click(screen.getByRole('button', { name: /Reset Password/ }))
  }

  test('TC-FE-131 a link without a token goes back to forgot-password with an error toast', () => {
    page('/reset-password')
    expect(where()).toBe('/forgot-password')
    expect(toasts()).toContain('Invalid or expired token. Please request a new link.')
  })

  test('TC-FE-132 passwords shorter than 8 characters are refused', () => {
    page()
    fill('short', 'short')
    expect(screen.getByText('Password must be at least 8 characters')).toBeTruthy()
    expect(api.resetPassword).not.toHaveBeenCalled()
  })

  test('TC-FE-133 mismatched passwords are refused', () => {
    page()
    fill('NewPass1!', 'NewPass2!')
    expect(screen.getByText('Passwords do not match')).toBeTruthy()
  })

  test('TC-FE-134 success clears any old session and goes to /login', async () => {
    useAuthStore.setState({ token: 'stale', isAuthenticated: true })
    api.resetPassword.mockResolvedValue({})
    page()
    fill('NewPass1!', 'NewPass1!')
    await waitFor(() => expect(where()).toBe('/login'))
    expect(api.resetPassword).toHaveBeenCalledWith('NewPass1!', 'abc123')
    expect(useAuthStore.getState().token).toBeNull()
    expect(toasts()).toContain('Password reset successful! Please log in.')
  })

  test('TC-FE-135 an expired link shows the server message', async () => {
    api.resetPassword.mockRejectedValue(new ApiError('Invalid or expired password reset token', 400))
    page()
    fill('NewPass1!', 'NewPass1!')
    expect(await screen.findByText('Invalid or expired password reset token')).toBeTruthy()
  })
})
