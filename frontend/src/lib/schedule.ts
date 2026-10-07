/**
 * ============================================================
 * Scheduling helpers — shared by the create/edit form, the
 * dashboard, My Meetings and the lobby so they all agree on
 * when a meeting can be joined and how it is described.
 * The server enforces the same rules; these are for display.
 * ============================================================
 */

import { useEffect, useState } from "react"
import type { MeetingDto, MeetingStatusDto } from "@/lib/api"
import { meetingLink } from "@/lib/meetingId"

export const DURATION_OPTIONS = [15, 30, 45, 60, 90, 120, 180, 240]

/** Reminder choices offered in the form; all are delivered by email. */
export const REMINDER_OPTIONS = [
  { minutesBefore: 10, label: "10 minutes before" },
  { minutesBefore: 30, label: "30 minutes before" },
  { minutesBefore: 60, label: "1 hour before" },
  { minutesBefore: 1440, label: "1 day before" },
]

export const MAX_INVITEES = 100

/** The viewer's IANA time zone, e.g. "Asia/Karachi" */
export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
  } catch {
    return "UTC"
  }
}

/** Re-render every `intervalMs` so countdowns and "open now" stay current. */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs)
    return () => window.clearInterval(id)
  }, [intervalMs])
  return now
}

export const isUpcoming = (m: MeetingDto) => m.status === "CREATED" || m.status === "SCHEDULED" || m.status === "ACTIVE"
export const isScheduled = (m: MeetingDto) => !!m.scheduledFor

/** The host can still change or call off a meeting nobody has joined. */
export const canManage = (m: MeetingDto) => m.isHost && (m.status === "SCHEDULED" || m.status === "CREATED")

export type JoinState =
  | { kind: "open" }
  | { kind: "waiting"; opensAt: number }
  | { kind: "closed"; reason: "ended" | "cancelled" | "expired" }

/** Mirrors the server's assertJoinable timing rules for this viewer. */
export function joinState(m: MeetingDto, now = Date.now()): JoinState {
  if (m.status === "CANCELLED") return { kind: "closed", reason: "cancelled" }
  if (m.status === "ENDED") return { kind: "closed", reason: m.endedReason === "SCHEDULED_EXPIRED" ? "expired" : "ended" }
  if (m.status === "ACTIVE" || !m.opensAt || !m.closesAt) return { kind: "open" }
  if (now > new Date(m.closesAt).getTime()) return { kind: "closed", reason: "expired" }
  const opensAt = new Date(m.opensAt).getTime()
  if (!m.isHost && now < opensAt) return { kind: "waiting", opensAt }
  return { kind: "open" }
}

/** Upcoming first by what matters: live meetings, then soonest start. */
export function sortUpcoming(list: MeetingDto[]): MeetingDto[] {
  const key = (m: MeetingDto) =>
    m.status === "ACTIVE" ? -Infinity : new Date(m.scheduledFor || m.createdAt).getTime()
  return [...list].sort((a, b) => key(a) - key(b))
}

/** Past meetings, most recent first. */
export function sortPast(list: MeetingDto[]): MeetingDto[] {
  const key = (m: MeetingDto) => new Date(m.endedAt || m.cancelledAt || m.scheduledFor || m.createdAt).getTime()
  return [...list].sort((a, b) => key(b) - key(a))
}

export interface StatusMeta {
  label: string
  className: string
}

const STATUS_STYLES: Record<MeetingStatusDto, StatusMeta> = {
  CREATED: { label: "Not started", className: "bg-[#EFF6FF] text-[#3B82F6]" },
  SCHEDULED: { label: "Scheduled", className: "bg-[#EEF2FF] text-[#4F46E5]" },
  ACTIVE: { label: "In progress", className: "bg-[#FEF3C7] text-[#D97706]" },
  ENDED: { label: "Ended", className: "bg-[#F0FDF4] text-[#16A34A]" },
  CANCELLED: { label: "Cancelled", className: "bg-[#FEF2F2] text-[#DC2626]" },
}

export function statusMeta(m: MeetingDto, now = Date.now()): StatusMeta {
  if (m.status === "ENDED" && m.endedReason === "SCHEDULED_EXPIRED") {
    return { label: "Missed", className: "bg-[#F1F5F9] text-[#64748B]" }
  }
  if (m.status === "SCHEDULED" && m.opensAt && now >= new Date(m.opensAt).getTime()) {
    return { label: "Open to join", className: "bg-[#DCFCE7] text-[#15803D]" }
  }
  return STATUS_STYLES[m.status] ?? STATUS_STYLES.CREATED
}

/** "Tue, 14 Oct" */
export function formatDay(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })
}

/** "3:00 PM" */
export function formatTime(iso: string | number): string {
  return new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
}

/** "3:00 – 4:00 PM" in the viewer's zone */
export function formatTimeRange(m: MeetingDto): string {
  if (!m.scheduledFor) return formatTime(m.startedAt || m.createdAt)
  const start = new Date(m.scheduledFor)
  const end = new Date(start.getTime() + m.durationMinutes * 60_000)
  return `${formatTime(start.getTime())} – ${formatTime(end.getTime())}`
}

/** "Tuesday, 14 October 2026 at 3:00 PM" */
export function formatLongDateTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })
}

export function formatDurationMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  if (!h) return `${m} min`
  return m ? `${h} hr ${m} min` : `${h} hr`
}

/** "in 3 hours", "tomorrow", "5 minutes ago" */
export function relativeTime(target: number, now = Date.now()): string {
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" })
  const diff = target - now
  const abs = Math.abs(diff)
  const minute = 60_000
  const hour = 60 * minute
  const day = 24 * hour
  if (abs < minute) return diff >= 0 ? "in less than a minute" : "just now"
  if (abs < hour) return rtf.format(Math.round(diff / minute), "minute")
  if (abs < day) return rtf.format(Math.round(diff / hour), "hour")
  return rtf.format(Math.round(diff / day), "day")
}

/** "Starts in 2 hours" / "Started 5 minutes ago" for a scheduled meeting */
export function startsLabel(m: MeetingDto, now = Date.now()): string | null {
  if (!m.scheduledFor || !isUpcoming(m) || m.status === "ACTIVE") return null
  const start = new Date(m.scheduledFor).getTime()
  return start >= now ? `Starts ${relativeTime(start, now)}` : `Was due ${relativeTime(start, now)}`
}

/** Local date and time strings for <input type="date"> / <input type="time"> */
export function toLocalInputs(iso: string): { date: string; time: string } {
  const d = new Date(iso)
  const pad = (n: number) => String(n).padStart(2, "0")
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
  }
}

/** The next quarter hour at least 15 minutes from now, as form defaults. */
export function defaultStart(now = Date.now()): { date: string; time: string } {
  const quarter = 15 * 60_000
  const next = Math.ceil((now + quarter) / quarter) * quarter
  return toLocalInputs(new Date(next).toISOString())
}

/** Combine local date + time inputs into an instant; null if invalid. */
export function fromLocalInputs(date: string, time: string): Date | null {
  if (!date || !time) return null
  const d = new Date(`${date}T${time}`)
  return Number.isNaN(d.getTime()) ? null : d
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
export const isEmail = (value: string) => EMAIL_RE.test(value.trim())

/** Split pasted text ("a@x.com, b@y.com; c@z.com") into addresses. */
export function splitEmails(text: string): string[] {
  return text
    .split(/[\s,;]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
}

/** Prefilled "Add to Google Calendar" link — no API access needed. */
export function googleCalendarUrl(m: MeetingDto): string | null {
  if (!m.scheduledFor) return null
  const fmt = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "")
  const start = new Date(m.scheduledFor)
  const end = new Date(start.getTime() + m.durationMinutes * 60_000)
  const link = meetingLink(m.meetingId)
  const params = new URLSearchParams({
    action: "TEMPLATE",
    text: m.title,
    dates: `${fmt(start)}/${fmt(end)}`,
    details: `Join the IntelliMeet meeting: ${link}\nMeeting code: ${m.meetingId}`,
    location: link,
  })
  return `https://calendar.google.com/calendar/render?${params.toString()}`
}
