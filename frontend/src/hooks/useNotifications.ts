/**
 * ============================================================
 * useNotifications — the header bell's feed, built from the
 * user's real meetings (GET /api/meetings). Nothing is invented:
 * every item points at a meeting the server returned.
 *
 *  - invitation   someone else scheduled a meeting you're invited to
 *  - starting     a scheduled meeting starts within the hour / is open
 *  - live         a meeting you're part of is in progress right now
 *  - cancelled    a host cancelled a meeting you were invited to
 *
 * Read state is a per-browser convenience (localStorage, keyed by
 * user), so it never blocks the feed if storage is unavailable.
 * ============================================================
 */

import { useCallback, useEffect, useMemo, useState } from "react"
import { meetingApi, type MeetingDto } from "@/lib/api"
import { formatDay, formatTime, joinState, relativeTime } from "@/lib/schedule"

export type NotificationKind = "invitation" | "starting" | "live" | "cancelled"

export interface AppNotification {
  id: string
  kind: NotificationKind
  title: string
  body: string
  /** When it happened, for sorting and the "5 minutes ago" label */
  at: number
  /** Live reminders (starting, in progress) are about now, so no timestamp */
  timeless?: boolean
  /** Where clicking the notification goes */
  href: string
  read: boolean
}

const POLL_MS = 60_000
const STARTING_SOON_MS = 60 * 60_000
const RECENT_MS = 14 * 24 * 60 * 60_000
const MAX_ITEMS = 20

const storageKey = (userId: string) => `intellimeet:notifications-read:${userId}`

function loadRead(userId: string): Set<string> {
  try {
    const raw = localStorage.getItem(storageKey(userId))
    return new Set(raw ? (JSON.parse(raw) as string[]) : [])
  } catch {
    return new Set()
  }
}

function saveRead(userId: string, ids: Set<string>) {
  try {
    // Keep the newest few hundred so the key cannot grow forever.
    localStorage.setItem(storageKey(userId), JSON.stringify([...ids].slice(-300)))
  } catch {
    /* private mode / storage blocked: read state simply isn't remembered */
  }
}

function hostName(m: MeetingDto) {
  return m.host.name || "The host"
}

/** Turn the meeting list into notifications. Pure, so it is easy to reason about. */
export function buildNotifications(meetings: MeetingDto[], now = Date.now()): Omit<AppNotification, "read">[] {
  const items: Omit<AppNotification, "read">[] = []

  for (const m of meetings) {
    const lobby = `/meet/${m.meetingId}`
    const start = m.scheduledFor ? new Date(m.scheduledFor).getTime() : null
    const state = joinState(m, now)

    if (m.status === "ACTIVE" && !m.isHost) {
      items.push({
        id: `live:${m.meetingId}:${m.startedAt}`,
        kind: "live",
        title: `${m.title} is in progress`,
        body: `${hostName(m)} has started the meeting. Join now.`,
        at: now,
        timeless: true,
        href: lobby,
      })
      continue
    }

    if (m.status === "CANCELLED") {
      const at = m.cancelledAt ? new Date(m.cancelledAt).getTime() : now
      if (!m.isHost && now - at < RECENT_MS) {
        items.push({
          id: `cancelled:${m.meetingId}`,
          kind: "cancelled",
          title: `${m.title} was cancelled`,
          body: m.cancelledReason
            ? `${hostName(m)} cancelled it: ${m.cancelledReason}`
            : `${hostName(m)} cancelled the meeting${start ? ` planned for ${formatDay(m.scheduledFor!)}` : ""}.`,
          at,
          href: "/dashboard/meetings",
        })
      }
      continue
    }

    if (!start || state.kind === "closed" || m.status !== "SCHEDULED") continue

    // Starting soon (or already open) — for host and guests alike.
    if (start - now <= STARTING_SOON_MS) {
      const open = state.kind === "open"
      items.push({
        // Keyed on the start time, so a rescheduled meeting notifies again.
        id: `starting:${m.meetingId}:${m.scheduledFor}`,
        kind: "starting",
        title: open ? `${m.title} is open to join` : `${m.title} starts ${relativeTime(start, now)}`,
        body: `${formatTime(m.scheduledFor!)} · ${m.isHost ? "You're the host" : `Hosted by ${hostName(m)}`}`,
        at: now,
        timeless: true,
        href: lobby,
      })
    }

    // An invitation from someone else that you haven't acted on yet.
    if (!m.isHost && !m.joined && now - new Date(m.createdAt).getTime() < RECENT_MS) {
      items.push({
        id: `invitation:${m.meetingId}`,
        kind: "invitation",
        title: `${hostName(m)} invited you to ${m.title}`,
        body: `${formatDay(m.scheduledFor!)} at ${formatTime(m.scheduledFor!)}`,
        at: new Date(m.createdAt).getTime(),
        href: "/dashboard/meetings",
      })
    }
  }

  return items.sort((a, b) => b.at - a.at).slice(0, MAX_ITEMS)
}

export function useNotifications(userId: string | undefined) {
  const [meetings, setMeetings] = useState<MeetingDto[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const [readIds, setReadIds] = useState<Set<string>>(() => (userId ? loadRead(userId) : new Set()))

  useEffect(() => {
    setReadIds(userId ? loadRead(userId) : new Set())
  }, [userId])

  const refresh = useCallback(async () => {
    if (!userId) return
    try {
      const { meetings } = await meetingApi.list()
      setMeetings(meetings)
      setError(false)
    } catch {
      setError(true)
    } finally {
      setLoaded(true)
      setNow(Date.now())
    }
  }, [userId])

  // Poll while signed in, and refresh as soon as the tab is looked at again.
  useEffect(() => {
    if (!userId) return
    refresh()
    const id = window.setInterval(refresh, POLL_MS)
    const onVisible = () => document.visibilityState === "visible" && refresh()
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      window.clearInterval(id)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [userId, refresh])

  const notifications: AppNotification[] = useMemo(
    () => buildNotifications(meetings, now).map((n) => ({ ...n, read: readIds.has(n.id) })),
    [meetings, now, readIds]
  )

  const markRead = useCallback(
    (ids: string[]) => {
      if (!userId || !ids.length) return
      setReadIds((prev) => {
        const next = new Set(prev)
        ids.forEach((id) => next.add(id))
        saveRead(userId, next)
        return next
      })
    },
    [userId]
  )

  return {
    notifications,
    unreadCount: notifications.filter((n) => !n.read).length,
    loaded,
    error,
    refresh,
    markRead,
    markAllRead: () => markRead(notifications.map((n) => n.id)),
  }
}
