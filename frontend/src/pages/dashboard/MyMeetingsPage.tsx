import { useState, useEffect, useCallback } from "react"
import { Link, useNavigate } from "react-router-dom"
import { Card, CardContent } from "@/components/ui/Card"
import { Button } from "@/components/ui/Button"
import {
  Video, Calendar, Clock, Users, Search, Loader2, Pencil, XCircle, Link2, CalendarPlus, Lock, CalendarClock,
  Download, FileText, RefreshCw,
} from "lucide-react"
import { Input } from "@/components/ui/Input"
import { meetingApi, describeApiError, type MeetingDto, type MeetingMinutesDto } from "@/lib/api"
import { meetingLink } from "@/lib/meetingId"
import { useToastStore } from "@/store/useToastStore"
import {
  canManage, formatDay, formatDurationMinutes, formatTime, formatTimeRange, googleCalendarUrl, isUpcoming, joinState,
  sortPast, sortUpcoming, startsLabel, statusMeta, useNow,
} from "@/lib/schedule"

function formatActualDuration(m: MeetingDto): string | null {
  if (!m.startedAt || !m.endedAt) return null
  const secs = Math.max(0, (new Date(m.endedAt).getTime() - new Date(m.startedAt).getTime()) / 1000)
  const h = Math.floor(secs / 3600)
  const min = Math.round((secs % 3600) / 60)
  return h ? `${h}h ${min}m` : `${min}m`
}

/** Section heading for an upcoming meeting: live, unscheduled, or its day. */
function groupLabel(m: MeetingDto, now: number): string {
  if (m.status === "ACTIVE") return "Happening now"
  if (!m.scheduledFor) return "Ready to start"
  const day = new Date(m.scheduledFor)
  const today = new Date(now)
  const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const diffDays = Math.round((startOf(day) - startOf(today)) / 86_400_000)
  if (diffDays <= 0) return "Today"
  if (diffDays === 1) return "Tomorrow"
  return day.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" })
}

/**
 * Download the transcript and the AI-written minutes of a finished meeting.
 * Minutes are written in the background after the meeting ends, so their
 * button reflects the current state and the host can regenerate them.
 */
function TranscriptActions({ meeting }: { meeting: MeetingDto }) {
  const addToast = useToastStore((s) => s.addToast)
  const [minutes, setMinutes] = useState<MeetingMinutesDto["status"] | null>(null)
  const [busy, setBusy] = useState<"transcript" | "minutes" | "regenerate" | null>(null)

  const refresh = useCallback(() => {
    meetingApi
      .minutes(meeting.meetingId)
      .then(({ minutes: m }) => setMinutes(m.status))
      .catch(() => setMinutes(null))
  }, [meeting.meetingId])

  useEffect(() => {
    refresh()
  }, [refresh])

  // A meeting that ended a while ago with no minutes job (e.g. the server
  // restarted meanwhile) will not get one by itself: offer Regenerate instead
  // of waiting.
  const endedLongAgo = !!meeting.endedAt && Date.now() - new Date(meeting.endedAt).getTime() > 3 * 60_000
  const stuck = minutes === "NOT_STARTED" && endedLongAgo

  // While minutes are being written, check back every few seconds.
  useEffect(() => {
    if (minutes !== "PENDING" && !(minutes === "NOT_STARTED" && !stuck)) return
    const timer = setTimeout(refresh, 5000)
    return () => clearTimeout(timer)
  }, [minutes, stuck, refresh])

  const download = async (kind: "transcript" | "minutes") => {
    setBusy(kind)
    try {
      await meetingApi.downloadText(meeting.meetingId, kind)
    } catch (err) {
      addToast({ message: describeApiError(err), variant: "error" })
    } finally {
      setBusy(null)
    }
  }

  const regenerate = async () => {
    setBusy("regenerate")
    try {
      await meetingApi.regenerateMinutes(meeting.meetingId)
      setMinutes("PENDING")
      addToast({ message: "Writing the minutes again…", variant: "success" })
    } catch (err) {
      addToast({ message: describeApiError(err), variant: "error" })
    } finally {
      setBusy(null)
    }
  }

  const minutesLabel =
    minutes === "READY"
      ? "Minutes"
      : stuck
        ? "No minutes yet"
        : minutes === "PENDING" || minutes === "NOT_STARTED"
        ? "Writing minutes…"
        : minutes === "EMPTY"
          ? "No speech recorded"
          : minutes === "FAILED"
            ? "Minutes failed"
            : "Minutes"

  return (
    <div className="flex flex-wrap items-center sm:justify-end gap-2 shrink-0 w-full sm:w-auto">
      <Button
        size="sm"
        variant="ghost"
        onClick={() => download("transcript")}
        isLoading={busy === "transcript"}
        className="h-10 sm:h-8 border border-[#E2E8F0] text-[#0F172A]"
      >
        <Download className="h-4 w-4 mr-1" /> Transcript
      </Button>
      <Button
        size="sm"
        variant="ghost"
        onClick={() => download("minutes")}
        isLoading={busy === "minutes"}
        disabled={minutes !== "READY"}
        title={minutes === "FAILED" ? "The minutes could not be written" : undefined}
        className="h-10 sm:h-8 border border-[#E2E8F0] text-[#0F172A]"
      >
        <FileText className="h-4 w-4 mr-1" /> {minutesLabel}
      </Button>
      {meeting.isHost && (minutes === "FAILED" || minutes === "READY" || stuck) && (
        <Button
          size="sm"
          variant="ghost"
          onClick={regenerate}
          isLoading={busy === "regenerate"}
          title={minutes === "READY" ? "Regenerate minutes" : "Retry minutes"}
          aria-label={minutes === "READY" ? "Regenerate minutes" : "Retry minutes"}
          className="h-10 sm:h-8 text-[#64748B]"
        >
          <RefreshCw className="h-4 w-4 mr-1" />
          {minutes === "READY" ? "Regenerate minutes" : "Retry minutes"}
        </Button>
      )}
    </div>
  )
}

function MeetingCard({
  meeting,
  now,
  onCancelled,
}: {
  meeting: MeetingDto
  now: number
  onCancelled: (m: MeetingDto) => void
}) {
  const navigate = useNavigate()
  const addToast = useToastStore((s) => s.addToast)
  const [confirming, setConfirming] = useState(false)
  const [cancelling, setCancelling] = useState(false)

  const status = statusMeta(meeting, now)
  const join = joinState(meeting, now)
  const upcoming = isUpcoming(meeting)
  const when = meeting.scheduledFor || meeting.startedAt || meeting.createdAt
  const starts = startsLabel(meeting, now)
  const calendarUrl = upcoming ? googleCalendarUrl(meeting) : null
  const actual = formatActualDuration(meeting)

  const copyLink = () =>
    navigator.clipboard
      .writeText(meetingLink(meeting.meetingId))
      .then(() => addToast({ message: "Invite link copied", variant: "success" }))
      .catch(() => addToast({ message: "Couldn't copy the link.", variant: "error" }))

  const cancel = async () => {
    setCancelling(true)
    try {
      const { meeting: updated } = await meetingApi.cancel(meeting.meetingId)
      onCancelled({ ...meeting, ...updated })
      addToast({
        message: meeting.inviteeCount ? "Meeting cancelled. Guests are being notified." : "Meeting cancelled.",
        variant: "success",
      })
    } catch (err) {
      addToast({ message: describeApiError(err), variant: "error" })
    } finally {
      setCancelling(false)
      setConfirming(false)
    }
  }

  return (
    <Card className="hover:shadow-md transition-shadow border-[#E2E8F0] bg-white">
      <CardContent className="p-4 sm:p-5">
        <div className="flex flex-col sm:flex-row sm:items-center gap-4">
          <div className="flex-1 min-w-0">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mb-2">
              <h3 className="text-[15px] font-semibold text-[#0F172A] truncate max-w-full">{meeting.title}</h3>
              <span className={`shrink-0 text-[11px] font-medium px-2.5 py-0.5 rounded-full ${status.className}`}>{status.label}</span>
              {meeting.inviteOnly && (
                <span className="shrink-0 inline-flex items-center gap-1 text-[11px] text-[#64748B]" title="Only invited people can join">
                  <Lock className="h-3 w-3" /> Invite-only
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-x-3 sm:gap-x-5 gap-y-1.5 text-[13px] text-[#64748B]">
              <span className="flex items-center gap-1.5">
                <Calendar className="h-3.5 w-3.5 shrink-0" />
                {formatDay(when)}
              </span>
              <span className="flex items-center gap-1.5">
                <Clock className="h-3.5 w-3.5 shrink-0" />
                {meeting.scheduledFor ? formatTimeRange(meeting) : formatTime(when)}
                {meeting.scheduledFor && upcoming && ` · ${formatDurationMinutes(meeting.durationMinutes)}`}
                {!upcoming && actual && ` · ${actual}`}
              </span>
              {upcoming && meeting.inviteeCount > 0 ? (
                <span className="flex items-center gap-1.5">
                  <Users className="h-3.5 w-3.5 shrink-0" />
                  {meeting.inviteeCount} invited
                </span>
              ) : meeting.participantCount > 0 ? (
                <span className="flex items-center gap-1.5">
                  <Users className="h-3.5 w-3.5 shrink-0" />
                  {meeting.participantCount} {meeting.participantCount === 1 ? "participant" : "participants"}
                </span>
              ) : null}
              {starts && <span className="font-medium text-[#4F46E5]">{starts}</span>}
            </div>

            <div className="flex flex-wrap items-center gap-2 mt-2">
              <span className="text-[12px] text-[#94A3B8]">Host: {meeting.isHost ? "You" : meeting.host.name || "—"}</span>
              <span className="text-[#E2E8F0]">·</span>
              <button
                type="button"
                className="max-w-full truncate text-[11px] font-mono bg-[#F8FAFC] text-[#3B82F6] font-semibold border border-[#E2E8F0] px-2 py-0.5 rounded cursor-pointer hover:bg-[#EFF6FF] transition-colors"
                title="Copy invite link"
                onClick={copyLink}
              >
                {meeting.meetingId}
              </button>
              {meeting.status === "CANCELLED" && meeting.cancelledReason && (
                <span className="text-[12px] text-[#94A3B8] break-words">Reason: {meeting.cancelledReason}</span>
              )}
            </div>
          </div>

          {meeting.status === "ENDED" && meeting.transcript?.enabled && (meeting.isHost || meeting.joined) && (
            <TranscriptActions meeting={meeting} />
          )}

          {upcoming && (
            <div className="flex flex-col items-stretch sm:items-end gap-2 shrink-0 w-full sm:w-auto">
              {confirming ? (
                <div className="flex flex-col sm:items-end gap-2" role="group" aria-label="Confirm cancellation">
                  <p className="text-[13px] text-[#0F172A]">
                    Cancel this meeting?{meeting.inviteeCount ? " Guests will be emailed." : ""}
                  </p>
                  <div className="flex gap-2">
                    <Button size="sm" variant="ghost" onClick={() => setConfirming(false)} disabled={cancelling} className="h-10 sm:h-8 flex-1 sm:flex-none text-[#64748B]">
                      Keep it
                    </Button>
                    <Button size="sm" onClick={cancel} isLoading={cancelling} className="h-10 sm:h-8 flex-1 sm:flex-none bg-[#DC2626] text-white hover:bg-[#B91C1C] border-0">
                      Cancel meeting
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                  {join.kind === "open" ? (
                    <Button
                      onClick={() => navigate(`/meet/${meeting.meetingId}`)}
                      size="sm"
                      className={`${meeting.status === "ACTIVE" ? "bg-[#D97706] hover:bg-[#B45309]" : "bg-[#3B82F6] hover:bg-[#2563EB]"} text-white border-0 w-full sm:w-auto h-10 sm:h-8`}
                    >
                      {meeting.status === "ACTIVE"
                        ? "Rejoin"
                        : meeting.isHost
                          ? meeting.opensAt && now < new Date(meeting.opensAt).getTime() ? "Start early" : "Start"
                          : "Join"}
                    </Button>
                  ) : join.kind === "waiting" ? (
                    <Button disabled size="sm" className="bg-[#E2E8F0] text-[#64748B] border-0 w-full sm:w-auto h-10 sm:h-8">
                      Opens at {formatTime(join.opensAt)}
                    </Button>
                  ) : null}
                  <div className="flex items-center justify-end gap-1">
                    <button type="button" onClick={copyLink} title="Copy invite link" aria-label="Copy invite link" className="rounded-md p-2 text-[#64748B] hover:bg-[#F1F5F9] hover:text-[#0F172A]">
                      <Link2 className="h-4 w-4" />
                    </button>
                    {calendarUrl && (
                      <a href={calendarUrl} target="_blank" rel="noopener noreferrer" title="Add to Google Calendar" aria-label="Add to Google Calendar" className="rounded-md p-2 text-[#64748B] hover:bg-[#F1F5F9] hover:text-[#0F172A]">
                        <CalendarPlus className="h-4 w-4" />
                      </a>
                    )}
                    {canManage(meeting) && (
                      <>
                        <Link
                          to={`/meeting/${meeting.meetingId}/edit`}
                          title={meeting.scheduledFor ? "Edit or reschedule" : "Schedule for later"}
                          aria-label={meeting.scheduledFor ? "Edit or reschedule" : "Schedule for later"}
                          className="rounded-md p-2 text-[#64748B] hover:bg-[#F1F5F9] hover:text-[#0F172A]"
                        >
                          {meeting.scheduledFor ? <Pencil className="h-4 w-4" /> : <CalendarClock className="h-4 w-4" />}
                        </Link>
                        <button type="button" onClick={() => setConfirming(true)} title="Cancel meeting" aria-label="Cancel meeting" className="rounded-md p-2 text-[#64748B] hover:bg-[#FEF2F2] hover:text-[#DC2626]">
                          <XCircle className="h-4 w-4" />
                        </button>
                      </>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  )
}

export function MyMeetingsPage() {
  const now = useNow(30_000)
  const [activeTab, setActiveTab] = useState<"upcoming" | "past">("upcoming")
  const [search, setSearch] = useState("")
  const [meetings, setMeetings] = useState<MeetingDto[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState("")

  const load = useCallback(async (signal?: { cancelled: boolean }) => {
    try {
      const { meetings } = await meetingApi.list()
      if (!signal?.cancelled) {
        setMeetings(meetings)
        setError("")
      }
    } catch (err) {
      if (!signal?.cancelled) setError(describeApiError(err))
    } finally {
      if (!signal?.cancelled) setIsLoading(false)
    }
  }, [])

  // Load now, and again whenever the tab regains focus, so statuses
  // (started, expired, cancelled by the host) stay current.
  useEffect(() => {
    const signal = { cancelled: false }
    load(signal)
    const onFocus = () => load(signal)
    window.addEventListener("focus", onFocus)
    return () => {
      signal.cancelled = true
      window.removeEventListener("focus", onFocus)
    }
  }, [load])

  const replaceMeeting = (updated: MeetingDto) =>
    setMeetings((list) => list.map((m) => (m.meetingId === updated.meetingId ? updated : m)))

  // A scheduled meeting whose window passed is shown as past right away,
  // even before the server's next sweep marks it ENDED.
  const isLive = (m: MeetingDto) => isUpcoming(m) && joinState(m, now).kind !== "closed"
  const upcomingMeetings = sortUpcoming(meetings.filter(isLive))
  const pastMeetings = sortPast(meetings.filter((m) => !isLive(m)))

  const list = activeTab === "upcoming" ? upcomingMeetings : pastMeetings
  const q = search.trim().toLowerCase()
  const filtered = q ? list.filter((m) => m.title.toLowerCase().includes(q) || m.meetingId.includes(q)) : list

  const groups: { label: string; items: MeetingDto[] }[] = []
  if (activeTab === "upcoming") {
    for (const m of filtered) {
      const label = groupLabel(m, now)
      const group = groups.find((g) => g.label === label)
      if (group) group.items.push(m)
      else groups.push({ label, items: [m] })
    }
  } else {
    groups.push({ label: "", items: filtered })
  }

  return (
    <div className="w-full max-w-5xl mx-auto p-4 sm:p-8 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold font-display tracking-tight text-[#0F172A]">My Meetings</h1>
          <p className="text-[#64748B] text-sm mt-1">Meetings you host, joined, or were invited to.</p>
        </div>
        <div className="flex flex-col sm:flex-row gap-2 w-full sm:w-auto shrink-0">
          <Button asChild variant="ghost" className="border border-[#E2E8F0] text-[#3B82F6] w-full sm:w-auto">
            <Link to="/meeting/create?type=scheduled">
              <CalendarClock className="h-4 w-4 mr-2" />
              Schedule
            </Link>
          </Button>
          <Button asChild className="bg-[#3B82F6] text-white hover:bg-[#2563EB] border-0 w-full sm:w-auto">
            <Link to="/meeting/create">
              <Video className="h-4 w-4 mr-2" />
              New Meeting
            </Link>
          </Button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex items-center gap-6 border-b border-[#E2E8F0]" role="tablist">
        {(["upcoming", "past"] as const).map((tab) => (
          <button
            key={tab}
            role="tab"
            aria-selected={activeTab === tab}
            onClick={() => setActiveTab(tab)}
            className={`pt-2 sm:pt-0 pb-3 text-sm font-medium border-b-2 transition-colors ${
              activeTab === tab ? "border-[#3B82F6] text-[#3B82F6]" : "border-transparent text-[#64748B] hover:text-[#0F172A]"
            }`}
          >
            {tab === "upcoming" ? `Upcoming (${upcomingMeetings.length})` : `Past (${pastMeetings.length})`}
          </button>
        ))}
      </div>

      <div className="max-w-sm">
        <Input
          placeholder="Search by title or code..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          icon={<Search className="h-4 w-4" />}
        />
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-[14px] text-red-600">{error}</div>
      )}

      <div className="space-y-6">
        {isLoading ? (
          <Card>
            <CardContent className="p-8 sm:p-12 text-center">
              <Loader2 className="h-6 w-6 animate-spin text-[#3B82F6] mx-auto" />
            </CardContent>
          </Card>
        ) : filtered.length === 0 ? (
          <Card>
            <CardContent className="p-8 sm:p-12 text-center">
              <CalendarClock className="h-10 w-10 text-[#94A3B8] mx-auto mb-3" />
              <p className="text-[#64748B] text-sm">
                {search
                  ? "No meetings match your search."
                  : activeTab === "upcoming"
                    ? "No upcoming meetings. Schedule one or start an instant meeting."
                    : "No past meetings yet."}
              </p>
              {!search && activeTab === "upcoming" && (
                <Button asChild size="sm" className="mt-4 bg-[#3B82F6] text-white hover:bg-[#2563EB] border-0">
                  <Link to="/meeting/create?type=scheduled">Schedule a meeting</Link>
                </Button>
              )}
            </CardContent>
          </Card>
        ) : (
          groups.map((group) => (
            <section key={group.label || "all"} className="space-y-3">
              {group.label && (
                <h2 className="text-[13px] font-semibold uppercase tracking-wider text-[#64748B] px-1">{group.label}</h2>
              )}
              {group.items.map((meeting) => (
                <MeetingCard key={meeting.meetingId} meeting={meeting} now={now} onCancelled={replaceMeeting} />
              ))}
            </section>
          ))
        )}
      </div>
    </div>
  )
}
