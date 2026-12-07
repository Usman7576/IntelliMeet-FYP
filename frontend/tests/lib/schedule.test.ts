/**
 * Unit tests — src/lib/schedule.ts (meeting list, join-state and date helpers)
 */
import { describe, test, expect } from 'vitest'
import type { MeetingDto } from '@/lib/api'
import {
  joinState,
  isUpcoming,
  isScheduled,
  canManage,
  sortUpcoming,
  sortPast,
  statusMeta,
  formatDurationMinutes,
  relativeTime,
  startsLabel,
  toLocalInputs,
  fromLocalInputs,
  defaultStart,
  isEmail,
  splitEmails,
  googleCalendarUrl,
  browserTimeZone,
  DURATION_OPTIONS,
  REMINDER_OPTIONS,
  MAX_INVITEES,
} from '@/lib/schedule'

const NOW = Date.parse('2030-06-01T12:00:00Z')
const MIN = 60_000

const m = (over: Partial<MeetingDto> = {}): MeetingDto =>
  ({
    meetingId: 'abc-defg-hij',
    title: 'Sync',
    status: 'CREATED',
    isHost: false,
    scheduledFor: null,
    durationMinutes: 60,
    opensAt: null,
    closesAt: null,
    createdAt: '2030-05-01T00:00:00Z',
    startedAt: null,
    endedAt: null,
    cancelledAt: null,
    endedReason: null,
    ...over,
  }) as MeetingDto

const scheduledAt = (startOffsetMin: number, over: Partial<MeetingDto> = {}) => {
  const start = NOW + startOffsetMin * MIN
  return m({
    status: 'SCHEDULED',
    scheduledFor: new Date(start).toISOString(),
    opensAt: new Date(start - 15 * MIN).toISOString(),
    closesAt: new Date(start + 60 * MIN).toISOString(),
    ...over,
  })
}

describe('joinState — can I join right now?', () => {
  test('TC-FE-14 an instant or active meeting is open', () => {
    expect(joinState(m(), NOW)).toEqual({ kind: 'open' })
    expect(joinState(m({ status: 'ACTIVE' }), NOW)).toEqual({ kind: 'open' })
  })

  test('TC-FE-15 cancelled / ended / missed meetings are closed with the right reason', () => {
    expect(joinState(m({ status: 'CANCELLED' }), NOW)).toEqual({ kind: 'closed', reason: 'cancelled' })
    expect(joinState(m({ status: 'ENDED' }), NOW)).toEqual({ kind: 'closed', reason: 'ended' })
    expect(joinState(m({ status: 'ENDED', endedReason: 'SCHEDULED_EXPIRED' }), NOW)).toEqual({
      kind: 'closed',
      reason: 'expired',
    })
  })

  test('TC-FE-16 a guest before the join window waits until opensAt', () => {
    const meeting = scheduledAt(60)
    expect(joinState(meeting, NOW)).toEqual({ kind: 'waiting', opensAt: NOW + 45 * MIN })
  })

  test('TC-FE-17 the host can always open a scheduled meeting early', () => {
    expect(joinState(scheduledAt(60, { isHost: true }), NOW)).toEqual({ kind: 'open' })
  })

  test('TC-FE-18 inside the window it is open; after closesAt it is expired', () => {
    expect(joinState(scheduledAt(10), NOW)).toEqual({ kind: 'open' })
    expect(joinState(scheduledAt(-120), NOW)).toEqual({ kind: 'closed', reason: 'expired' })
  })
})

describe('Meeting list helpers', () => {
  test('TC-FE-19 upcoming = CREATED, SCHEDULED or ACTIVE', () => {
    expect(['CREATED', 'SCHEDULED', 'ACTIVE'].every((s) => isUpcoming(m({ status: s as MeetingDto['status'] })))).toBe(true)
    expect(isUpcoming(m({ status: 'ENDED' }))).toBe(false)
    expect(isScheduled(scheduledAt(10))).toBe(true)
    expect(isScheduled(m())).toBe(false)
  })

  test('TC-FE-20 only the host can manage a meeting that has not started', () => {
    expect(canManage(m({ isHost: true, status: 'SCHEDULED' }))).toBe(true)
    expect(canManage(m({ isHost: true, status: 'ACTIVE' }))).toBe(false)
    expect(canManage(m({ isHost: false, status: 'SCHEDULED' }))).toBe(false)
  })

  test('TC-FE-21 upcoming list puts live meetings first, then soonest first', () => {
    const later = scheduledAt(300, { meetingId: 'later' })
    const soon = scheduledAt(30, { meetingId: 'soon' })
    const live = m({ status: 'ACTIVE', meetingId: 'live' })
    expect(sortUpcoming([later, soon, live]).map((x) => x.meetingId)).toEqual(['live', 'soon', 'later'])
  })

  test('TC-FE-22 past list shows the most recently finished first', () => {
    const a = m({ meetingId: 'a', status: 'ENDED', endedAt: '2030-01-01T00:00:00Z' })
    const b = m({ meetingId: 'b', status: 'ENDED', endedAt: '2030-03-01T00:00:00Z' })
    const c = m({ meetingId: 'c', status: 'CANCELLED', cancelledAt: '2030-02-01T00:00:00Z' })
    expect(sortPast([a, b, c]).map((x) => x.meetingId)).toEqual(['b', 'c', 'a'])
  })

  test('TC-FE-23 sorting never mutates the original array', () => {
    const list = [scheduledAt(60), scheduledAt(10)]
    const copy = [...list]
    sortUpcoming(list)
    expect(list).toEqual(copy)
  })

  test('TC-FE-24 status badges: Missed, Open to join, and the normal labels', () => {
    expect(statusMeta(m({ status: 'ENDED', endedReason: 'SCHEDULED_EXPIRED' }), NOW).label).toBe('Missed')
    expect(statusMeta(scheduledAt(10), NOW).label).toBe('Open to join')
    expect(statusMeta(scheduledAt(120), NOW).label).toBe('Scheduled')
    expect(statusMeta(m({ status: 'ACTIVE' }), NOW).label).toBe('In progress')
    expect(statusMeta(m({ status: 'CANCELLED' }), NOW).label).toBe('Cancelled')
    expect(statusMeta(m({ status: 'CREATED' }), NOW).label).toBe('Not started')
  })
})

describe('Time and text formatting', () => {
  test('TC-FE-25 durations read as min / hr / hr min', () => {
    expect(formatDurationMinutes(45)).toBe('45 min')
    expect(formatDurationMinutes(60)).toBe('1 hr')
    expect(formatDurationMinutes(90)).toBe('1 hr 30 min')
    expect(formatDurationMinutes(180)).toBe('3 hr')
  })

  test('TC-FE-26 relative time covers seconds, minutes, hours and days', () => {
    expect(relativeTime(NOW + 20_000, NOW)).toBe('in less than a minute')
    expect(relativeTime(NOW - 20_000, NOW)).toBe('just now')
    expect(relativeTime(NOW + 5 * MIN, NOW)).toMatch(/5 minutes/)
    expect(relativeTime(NOW + 3 * 60 * MIN, NOW)).toMatch(/3 hours/)
    expect(relativeTime(NOW + 2 * 1440 * MIN, NOW)).toMatch(/2 days/)
  })

  test('TC-FE-27 startsLabel says "Starts …" or "Was due …", and nothing for live/instant meetings', () => {
    expect(startsLabel(scheduledAt(30), NOW)).toMatch(/^Starts /)
    expect(startsLabel(scheduledAt(-30), NOW)).toMatch(/^Was due /)
    expect(startsLabel(m({ status: 'ACTIVE', scheduledFor: new Date(NOW).toISOString() }), NOW)).toBeNull()
    expect(startsLabel(m(), NOW)).toBeNull()
  })

  test('TC-FE-28 date/time inputs round-trip through toLocalInputs and fromLocalInputs', () => {
    const iso = new Date(2030, 5, 1, 9, 5).toISOString()
    const { date, time } = toLocalInputs(iso)
    expect(date).toBe('2030-06-01')
    expect(time).toBe('09:05')
    expect(fromLocalInputs(date, time)?.toISOString()).toBe(iso)
  })

  test('TC-FE-29 fromLocalInputs returns null for missing or invalid input', () => {
    expect(fromLocalInputs('', '10:00')).toBeNull()
    expect(fromLocalInputs('2030-01-01', '')).toBeNull()
    expect(fromLocalInputs('not-a-date', '99:99')).toBeNull()
  })

  test('TC-FE-30 defaultStart rounds up to the next quarter hour at least 15 min ahead', () => {
    const now = new Date(2030, 0, 1, 10, 7).getTime()
    expect(defaultStart(now)).toEqual({ date: '2030-01-01', time: '10:30' })
  })

  test('TC-FE-31 email detection and splitting of a pasted invite list', () => {
    expect(isEmail(' a@b.com ')).toBe(true)
    expect(isEmail('a@b')).toBe(false)
    expect(isEmail('a b@c.com')).toBe(false)
    expect(splitEmails('A@x.com, b@y.com;c@z.com\n d@w.com  ,,')).toEqual(['a@x.com', 'b@y.com', 'c@z.com', 'd@w.com'])
  })

  test('TC-FE-32 Google Calendar link carries title, UTC times and the join link', () => {
    const meeting = m({ title: 'FYP Viva', scheduledFor: '2030-06-01T09:00:00.000Z', durationMinutes: 45 })
    const url = new URL(googleCalendarUrl(meeting)!)
    expect(url.hostname).toBe('calendar.google.com')
    expect(url.searchParams.get('text')).toBe('FYP Viva')
    expect(url.searchParams.get('dates')).toBe('20300601T090000Z/20300601T094500Z')
    expect(url.searchParams.get('details')).toContain('/meet/abc-defg-hij')
    expect(googleCalendarUrl(m())).toBeNull()
  })

  test('TC-FE-33 constants match the backend limits', () => {
    expect(MAX_INVITEES).toBe(100)
    expect(DURATION_OPTIONS.every((d) => d >= 1 && d <= 1440)).toBe(true)
    expect(REMINDER_OPTIONS.every((r) => r.minutesBefore <= 10080)).toBe(true)
    expect(typeof browserTimeZone()).toBe('string')
  })
})
