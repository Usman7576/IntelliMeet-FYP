/**
 * ============================================================
 * API Client — IntelliMeet Frontend
 * ============================================================
 * Centralised HTTP client for all backend API communication.
 *
 * Features:
 *  - Automatic Bearer token injection from the auth store
 *  - Consistent error handling & response parsing
 *  - Machine-readable error codes (ApiError.code)
 *  - Automatic logout on 401 (token expired / invalid)
 * ============================================================
 */

import { useAuthStore } from '@/store/useAuthStore'
import type { AvailableLanguage } from '@/lib/languages'

// In development the Vite dev server proxies /api to the backend (see
// vite.config.ts), so a RELATIVE path works from any device on the network —
// including over https in `npm run dev:lan`. An absolute
// http://localhost:3001 would point a second device at itself.
// Production builds default to the same origin too (Nginx serving the app and
// proxying /api); a deployed site must never call the VISITOR's localhost.
// When the API lives on its own domain, set VITE_API_URL at build time
// (vite.config.ts warns if a production build has neither).
const API_BASE_URL = import.meta.env.VITE_API_URL || '/api'

// ---- Types ----

export interface ApiResponse<T = unknown> {
  success: boolean
  message: string
  code?: string
  data?: T
  errors?: Array<{ field?: string; message: string }>
  timestamp: string
}

export interface AuthResponseData {
  token: string
  user: BackendUser
}

export interface BackendUser {
  _id: string
  fullName: string
  email: string
  phoneNumber?: string
  profilePicture?: string | null
  preferences: {
    spokenLanguage: string
    listeningLanguage: string
  }
  isEmailVerified: boolean
  lastLoginAt: string | null
  createdAt: string
  updatedAt: string
}

/**
 * CREATED: instant meeting nobody has joined · SCHEDULED: has a future start
 * ACTIVE: someone is in · ENDED / CANCELLED: terminal
 */
export type MeetingStatusDto = 'CREATED' | 'SCHEDULED' | 'ACTIVE' | 'ENDED' | 'CANCELLED'

export type ReminderChannel = 'IN_APP' | 'EMAIL'

export interface ReminderDto {
  minutesBefore: number
  channel: ReminderChannel
  sentAt: string | null
}

export interface InviteeDto {
  userId: string | null
  email: string | null
  status: 'INVITED' | 'ACCEPTED' | 'DECLINED'
  invitedAt: string
  respondedAt: string | null
}

/** Fields the host sets when scheduling or editing a meeting */
export interface ScheduleInput {
  title?: string
  scheduledFor?: string
  durationMinutes?: number
  joinWindowMinutes?: number
  timezone?: string
  inviteeEmails?: string[]
  reminders?: { minutesBefore: number; channel: ReminderChannel }[]
  sourceLanguage?: string
  targetLanguage?: string
  /** Record a transcript (and write minutes) for this meeting. */
  transcriptEnabled?: boolean
  /** Language the transcript is stored in; defaults to sourceLanguage. */
  transcriptLanguage?: string
}

export interface LiveKitTokenDto {
  /** Short-lived JWT scoped to exactly one room */
  token: string
  /** wss:// URL of the LiveKit server */
  url: string
  roomName: string
  /** Always the authenticated user's id — never client-supplied */
  identity: string
  name: string
  role: 'HOST' | 'PARTICIPANT'
  expiresIn: number
  meeting: MeetingDto
}

export interface MeetingDto {
  meetingId: string
  title: string
  status: MeetingStatusDto
  host: { id: string; name: string | null }
  isHost: boolean
  /** The viewer has been in this meeting at least once */
  joined: boolean
  locked: boolean
  scheduledFor: string | null
  durationMinutes: number
  joinWindowMinutes: number
  timezone: string
  /** When non-hosts may join a scheduled meeting; null when unscheduled */
  opensAt: string | null
  closesAt: string | null
  /** Full guest list for the host; empty for everyone else */
  invitees: InviteeDto[]
  inviteeCount: number
  /** Only invited people (and the host) can join */
  inviteOnly: boolean
  reminders: ReminderDto[]
  sourceLanguage: string
  targetLanguage: string
  /** Absent on responses from older servers. */
  transcript?: { enabled: boolean; language: string | null }
  startedAt: string | null
  endedAt: string | null
  endedReason: 'HOST_ENDED' | 'EMPTY_TIMEOUT' | 'SCHEDULED_EXPIRED' | null
  cancelledAt: string | null
  cancelledReason: string | null
  createdAt: string
  participantCount: number
  url?: string
}

// ---- Error class ----

export class ApiError extends Error {
  status: number
  code: string | null
  errors: Array<{ field?: string; message: string }>

  constructor(
    message: string,
    status: number,
    errors: Array<{ field?: string; message: string }> = [],
    code: string | null = null
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.errors = errors
    this.code = code
  }
}

/** Narrow any thrown value to an ApiError (network failures become status 0 / NETWORK) */
export function toApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err
  const message = err instanceof Error ? err.message : 'Unable to connect to server'
  return new ApiError(message || 'Unable to connect to server', 0, [], 'NETWORK')
}

export interface MeetingMinutesDto {
  status: 'NOT_STARTED' | 'PENDING' | 'READY' | 'EMPTY' | 'FAILED'
  language?: string | null
  summary?: string
  keyPoints?: string[]
  decisions?: string[]
  actionItems?: { task: string; owner: string | null; dueDate: string | null }[]
  openQuestions?: string[]
  generatedBy?: string | null
  generatedAt?: string | null
  error?: string | null
}

// ---- Core fetch wrapper ----

async function request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const url = `${API_BASE_URL}${endpoint}`
  const token = useAuthStore.getState().token

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) || {}),
  }
  if (token) headers['Authorization'] = `Bearer ${token}`

  let response: Response
  try {
    response = await fetch(url, { ...options, headers })
  } catch {
    throw new ApiError('Unable to connect to server', 0, [], 'NETWORK')
  }

  // A proxy error page, an empty body or a dropped connection is not JSON.
  let data: ApiResponse<T> | null = null
  try {
    data = (await response.json()) as ApiResponse<T>
  } catch {
    data = null
  }

  if (!response.ok || !data || !data.success) {
    if (response.status === 401 && data?.code === 'TOKEN_INVALID') {
      // Session token expired or invalid (NOT a wrong-password 401):
      // clear the in-memory store, which also rewrites the persisted
      // copy so stale state cannot be resurrected.
      useAuthStore.getState().logout()
    }
    throw new ApiError(
      data?.message || `Request failed (${response.status})`,
      response.status,
      data?.errors || [],
      data?.code || null
    )
  }

  return data.data as T
}

/**
 * Fetch an authenticated text file and hand it to the browser as a download.
 * A plain <a href> cannot send the Bearer token, so the file is fetched here.
 */
async function downloadTextFile(endpoint: string, filename: string): Promise<void> {
  const token = useAuthStore.getState().token
  let response: Response
  try {
    response = await fetch(`${API_BASE_URL}${endpoint}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
  } catch {
    throw new ApiError('Unable to connect to server', 0, [], 'NETWORK')
  }
  if (!response.ok) {
    let data: ApiResponse | null = null
    try {
      data = (await response.json()) as ApiResponse
    } catch {
      data = null
    }
    throw new ApiError(data?.message || `Download failed (${response.status})`, response.status, [], data?.code || null)
  }
  const url = URL.createObjectURL(await response.blob())
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

// ============================================================
// Auth API
// ============================================================

export const authApi = {
  /** Register a new account. No token is returned until the OTP is verified. */
  register: (body: { fullName: string; email: string; password: string }) =>
    request<{ user: BackendUser }>('/auth/register', { method: 'POST', body: JSON.stringify(body) }),

  login: (body: { email: string; password: string }) =>
    request<AuthResponseData>('/auth/login', { method: 'POST', body: JSON.stringify(body) }),

  googleAuth: (token: string) =>
    request<AuthResponseData>('/auth/google', { method: 'POST', body: JSON.stringify({ token }) }),

  verifyOtp: (body: { email: string; otp: string }) =>
    request<AuthResponseData>('/auth/verify-otp', { method: 'POST', body: JSON.stringify(body) }),

  resendOtp: (email: string) =>
    request<{ message: string }>('/auth/resend-otp', { method: 'POST', body: JSON.stringify({ email }) }),

  forgotPassword: (email: string) =>
    request<{ message: string }>('/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) }),

  resetPassword: (password: string, token: string) =>
    request<{ message: string }>('/auth/reset-password', { method: 'POST', body: JSON.stringify({ password, token }) }),
}

// ============================================================
// User API (Protected)
// ============================================================

export const userApi = {
  getProfile: () => request<{ user: BackendUser }>('/users/profile', { method: 'GET' }),

  updateProfile: (body: {
    fullName?: string
    email?: string
    phoneNumber?: string
    sourceLanguage?: string
    targetLanguage?: string
  }) => request<{ user: BackendUser }>('/users/profile', { method: 'PUT', body: JSON.stringify(body) }),

  updatePreferences: (body: { spokenLanguage?: string; listeningLanguage?: string }) =>
    request<{ user: BackendUser }>('/users/preferences', { method: 'PATCH', body: JSON.stringify(body) }),

  updatePassword: (body: { currentPassword?: string; newPassword?: string }) =>
    request<{ success: boolean }>('/users/password', { method: 'PUT', body: JSON.stringify(body) }),

  deleteAccount: () => request<{ success: boolean }>('/users/profile', { method: 'DELETE' }),

  /** Set the profile photo from a small (already resized) image data URL. */
  uploadAvatar: (image: string) =>
    request<{ user: BackendUser }>('/users/profile/avatar', { method: 'PUT', body: JSON.stringify({ image }) }),

  /** Remove the profile photo; initials are shown instead. */
  removeAvatar: () => request<{ user: BackendUser }>('/users/profile/avatar', { method: 'DELETE' }),
}

// ============================================================
// Meeting API (Protected)
// ============================================================

export const meetingApi = {
  /**
   * Create a meeting; the caller becomes host. The server generates the id.
   * With scheduledFor it is a SCHEDULED meeting and invitees are emailed.
   */
  create: (body: ScheduleInput = {}) =>
    request<{ meeting: MeetingDto }>('/meetings', { method: 'POST', body: JSON.stringify(body) }),

  /**
   * Host only: change the time and details of a meeting that has not started.
   * Newly added invitees get an invitation; existing ones hear about time changes.
   */
  reschedule: (meetingId: string, body: ScheduleInput & { scheduledFor: string }) =>
    request<{ meeting: MeetingDto }>(`/meetings/${encodeURIComponent(meetingId)}/reschedule`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /** Host only: call off a meeting that has not started. Invitees are emailed. */
  cancel: (meetingId: string, reason?: string) =>
    request<{ meeting: MeetingDto }>(`/meetings/${encodeURIComponent(meetingId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify(reason ? { reason } : {}),
    }),

  /** Meetings the caller hosts, attended or is invited to, newest first. */
  list: (status?: MeetingStatusDto) =>
    request<{ meetings: MeetingDto[] }>(`/meetings${status ? `?status=${status}` : ''}`, { method: 'GET' }),

  /**
   * Validate / look up a meeting. 404 MEETING_NOT_FOUND if it does not exist,
   * 403 PARTICIPANT_BANNED if the caller was blocked. Never creates anything.
   */
  get: (meetingId: string) =>
    request<{ meeting: MeetingDto }>(`/meetings/${encodeURIComponent(meetingId)}`, { method: 'GET' }),

  /** Host only: rename or lock. */
  update: (
    meetingId: string,
    body: { title?: string; locked?: boolean; transcriptEnabled?: boolean; transcriptLanguage?: string }
  ) =>
    request<{ meeting: MeetingDto }>(`/meetings/${encodeURIComponent(meetingId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  /** Host only: end for everyone. */
  end: (meetingId: string) =>
    request<{ meeting: MeetingDto }>(`/meetings/${encodeURIComponent(meetingId)}/end`, { method: 'POST' }),

  /**
   * Authorise and mint a LiveKit token. This is the single gate for joining:
   * it fails with MEETING_NOT_FOUND / MEETING_ENDED / PARTICIPANT_BANNED /
   * MEETING_LOCKED, and with LIVEKIT_NOT_CONFIGURED when no media server is set up.
   */
  token: (meetingId: string) =>
    request<LiveKitTokenDto>(`/meetings/${encodeURIComponent(meetingId)}/token`, { method: 'POST' }),

  /** Host only: disconnect a participant, optionally blocking re-entry. */
  removeParticipant: (meetingId: string, identity: string, ban = false) =>
    request<{ removed: boolean; banned: boolean; disconnected: boolean }>(
      `/meetings/${encodeURIComponent(meetingId)}/participants/${encodeURIComponent(identity)}${ban ? '?ban=true' : ''}`,
      { method: 'DELETE' }
    ),

  /** Host only: server-side mute of someone's microphone or camera. */
  muteParticipant: (meetingId: string, identity: string, source: 'microphone' | 'camera') =>
    request<{ muted: boolean; source: string }>(
      `/meetings/${encodeURIComponent(meetingId)}/participants/${encodeURIComponent(identity)}/mute`,
      { method: 'POST', body: JSON.stringify({ source }) }
    ),

  /** Download the transcript or minutes as a .txt file (host + attendees). */
  downloadText: (meetingId: string, kind: 'transcript' | 'minutes') =>
    downloadTextFile(`/meetings/${encodeURIComponent(meetingId)}/${kind}?format=txt`, `${kind}-${meetingId}.txt`),

  /** Minutes as data; status NOT_STARTED / PENDING / READY / EMPTY / FAILED. */
  minutes: (meetingId: string) =>
    request<{ meetingId: string; minutes: MeetingMinutesDto }>(`/meetings/${encodeURIComponent(meetingId)}/minutes`, {
      method: 'GET',
    }),

  /** Host only: write the minutes again after the meeting has ended. */
  regenerateMinutes: (meetingId: string) =>
    request<{ minutes: { status: string } }>(`/meetings/${encodeURIComponent(meetingId)}/minutes/regenerate`, {
      method: 'POST',
    }),
}

// ============================================================
// AI API (real-time translation)
// ============================================================

export interface AiConfig {
  /** AWS speech services and the server-side LiveKit agent are configured. */
  speechEnabled: boolean
  /** A translation provider is configured. */
  translationEnabled: boolean
  /** Prefix used to identify the trusted server-side translation agent. */
  agentIdentityPrefix: string
  languages: AvailableLanguage[]
}

export const aiApi = {
  /** What this deployment supports — used to disable the UI rather than fail on click. */
  getConfig: () => request<AiConfig>('/ai/config', { method: 'GET' }),

  /** One call per FINALISED utterance. Never call this for interim results. */
  translate: (body: { text: string; sourceLanguage: string; targetLanguage: string }) =>
    request<{ translatedText: string; sourceLanguage: string; targetLanguage: string }>(
      '/ai/translate',
      { method: 'POST', body: JSON.stringify(body) }
    ),
}

/** Human-readable copy for known error codes */
export function describeApiError(err: unknown): string {
  const e = toApiError(err)
  switch (e.code) {
    case 'INVALID_MEETING_ID':
      return "That doesn't look like a meeting code. Codes look like abc-defg-hij."
    case 'MEETING_NOT_FOUND':
      return 'Meeting not found. Check the code and try again.'
    case 'MEETING_ENDED':
      return 'This meeting has ended.'
    case 'MEETING_CANCELLED':
      return 'This meeting was cancelled by the host.'
    case 'MEETING_EXPIRED':
      return 'The time for this scheduled meeting has passed.'
    case 'MEETING_NOT_OPEN':
      return "This meeting hasn't opened yet. You can join shortly before the start time."
    case 'NOT_INVITED':
      return "This meeting is invite-only and your account isn't on the guest list."
    case 'MEETING_NOT_RESCHEDULABLE':
      return 'This meeting has already started or finished, so it can no longer be changed.'
    case 'MEETING_NOT_CANCELLABLE':
      return 'This meeting is in progress or finished, so it can no longer be cancelled.'
    case 'INVALID_SCHEDULE':
      return 'Pick a start time in the future.'
    case 'INVALID_INVITEES':
      return e.message || 'One or more invitees are not valid.'
    case 'INVALID_IMAGE':
      return e.message || 'That file is not a supported image.'
    case 'IMAGE_TOO_LARGE':
      return 'That image is too large. Please choose a smaller one.'
    case 'VALIDATION_FAILED':
      return e.errors[0]?.message || e.message || 'Some details are not valid.'
    case 'MEETING_LOCKED':
      return 'The host has locked this meeting.'
    case 'PARTICIPANT_BANNED':
      return "You were removed from this meeting and can't rejoin."
    case 'NOT_HOST':
      return 'Only the host can do that.'
    case 'LIVEKIT_NOT_CONFIGURED':
      return 'The media server is not configured yet.'
    case 'LIVEKIT_ERROR':
      return "Couldn't reach the media server. Please try again."
    case 'PARTICIPANT_NOT_FOUND':
      return 'That person is no longer in the meeting.'
    case 'TRACK_NOT_FOUND':
      return 'That is already turned off.'
    case 'UNAUTHORIZED':
      return 'Please sign in again.'
    case 'RATE_LIMITED':
      return 'Too many attempts. Wait a few minutes and try again.'
    case 'TRANSLATION_NOT_CONFIGURED':
      return 'Translation is not configured on this server.'
    case 'TRANSLATION_UNAVAILABLE':
      return 'Translation temporarily unavailable.'
    case 'LANGUAGE_UNSUPPORTED':
      return 'That language is not supported.'
    case 'NETWORK':
      return 'Unable to connect to the server. Check your connection and try again.'
    default:
      return e.message || 'Something went wrong. Please try again.'
  }
}
