import { useEffect, useMemo, useState } from "react"
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom"
import { Button } from "@/components/ui/Button"
import { Input } from "@/components/ui/Input"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/Card"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/Select"
import {
  Copy, Calendar as CalendarIcon, Clock, CheckCircle2, ClipboardCheck, X, Bell, Users, Globe, Loader2, CalendarPlus,
  FileText,
} from "lucide-react"
import { Switch } from "@/components/ui/Switch"
import { useToastStore } from "@/store/useToastStore"
import { aiApi, meetingApi, describeApiError, type MeetingDto, type ScheduleInput } from "@/lib/api"
import { meetingLink } from "@/lib/meetingId"
import { selectableLanguages, sharedMeetingLanguages, type AvailableLanguage } from "@/lib/languages"
import {
  DURATION_OPTIONS, REMINDER_OPTIONS, MAX_INVITEES, browserTimeZone, canManage, defaultStart, formatDurationMinutes,
  formatLongDateTime, fromLocalInputs, googleCalendarUrl, isEmail, splitEmails, toLocalInputs,
} from "@/lib/schedule"
import { useAuthStore } from "@/store/useAuthStore"

type MeetingType = "instant" | "scheduled"

interface FormState {
  title: string
  type: MeetingType
  date: string
  time: string
  durationMinutes: number
  invitees: string[]
  reminders: number[]
  primaryLang: string
  secondaryLang: string
  /** Record a transcript and write meeting minutes when it ends. */
  transcriptEnabled: boolean
  /** Language the transcript and minutes are stored in. */
  transcriptLang: string
}

const initialForm = (type: MeetingType): FormState => ({
  title: type === "scheduled" ? "" : "New Meeting",
  type,
  ...defaultStart(),
  durationMinutes: 60,
  invitees: [],
  reminders: [30],
  primaryLang: "en",
  secondaryLang: "zh",
  transcriptEnabled: false,
  transcriptLang: "en",
})

const labelClass = "block text-[13px] font-medium text-[#0F172A] mb-1.5"

/** Clicking anywhere in a date/time field opens the browser's picker
 *  (its own icon is hidden by the .picker-input CSS). */
const openPicker = (e: React.MouseEvent<HTMLInputElement>) => {
  try {
    e.currentTarget.showPicker?.()
  } catch {
    /* not allowed in this context (e.g. cross-origin iframe): typing still works */
  }
}

/** Email chips: type or paste addresses, Enter / comma / blur adds them. */
function InviteeField({
  value,
  onChange,
  hostEmail,
  disabled,
}: {
  value: string[]
  onChange: (next: string[]) => void
  hostEmail?: string
  disabled?: boolean
}) {
  const [draft, setDraft] = useState("")
  const [error, setError] = useState("")

  const commit = (text: string) => {
    const parts = splitEmails(text)
    if (!parts.length) return
    const invalid = parts.filter((p) => !isEmail(p))
    const self = parts.filter((p) => hostEmail && p === hostEmail.toLowerCase())
    const fresh = parts.filter((p) => isEmail(p) && !value.includes(p) && !self.includes(p))
    const next = [...value, ...fresh].slice(0, MAX_INVITEES)
    onChange(next)
    if (invalid.length) {
      setError(`Not a valid email: ${invalid.join(", ")}`)
      setDraft(invalid.join(", "))
    } else {
      setError(self.length ? "You're the host, so you don't need an invitation." : "")
      setDraft("")
    }
  }

  return (
    <div>
      <label htmlFor="invitee-input" className={labelClass}>
        Invite people <span className="font-normal text-[#94A3B8]">(optional)</span>
      </label>
      <div
        className={`flex flex-wrap gap-1.5 rounded-[6px] border bg-white px-2 py-1.5 min-h-10 focus-within:border-[#3B82F6] focus-within:ring-2 focus-within:ring-[#3B82F6] ${
          error ? "border-[#EF4444]" : "border-[#E2E8F0]"
        }`}
      >
        {value.map((email) => (
          <span key={email} className="inline-flex max-w-full items-center gap-1 rounded-full bg-[#EFF6FF] pl-2.5 pr-1 py-0.5 text-[13px] text-[#1D4ED8]">
            <span className="truncate">{email}</span>
            <button
              type="button"
              onClick={() => onChange(value.filter((e) => e !== email))}
              disabled={disabled}
              aria-label={`Remove ${email}`}
              className="rounded-full p-0.5 hover:bg-[#DBEAFE]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </span>
        ))}
        <input
          id="invitee-input"
          type="email"
          inputMode="email"
          autoComplete="off"
          value={draft}
          disabled={disabled || value.length >= MAX_INVITEES}
          placeholder={value.length ? "Add another…" : "name@example.com, another@example.com"}
          onChange={(e) => {
            setError("")
            const text = e.target.value
            if (/[,;\s]$/.test(text)) commit(text)
            else setDraft(text)
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault()
              commit(draft)
            } else if (e.key === "Backspace" && !draft && value.length) {
              onChange(value.slice(0, -1))
            }
          }}
          onPaste={(e) => {
            const text = e.clipboardData.getData("text")
            if (/[,;\s]/.test(text.trim())) {
              e.preventDefault()
              commit(text)
            }
          }}
          onBlur={() => commit(draft)}
          className="flex-1 min-w-[12rem] h-8 bg-transparent px-1 text-[16px] sm:text-sm text-[#0F172A] placeholder:text-[#94A3B8] focus:outline-none"
        />
      </div>
      {error ? (
        <p className="mt-1 text-xs text-[#EF4444]">{error}</p>
      ) : (
        <p className="mt-1 text-xs text-[#64748B]">
          {value.length
            ? `${value.length} ${value.length === 1 ? "person" : "people"} will get an email invitation. Only invited people can join.`
            : "Invited people get an email with the link and a calendar invite. Leave empty to let anyone with the link join."}
        </p>
      )}
    </div>
  )
}

export function CreateMeetingPage() {
  const navigate = useNavigate()
  const { meetingId: editId } = useParams()
  const [searchParams] = useSearchParams()
  const isEdit = !!editId
  const addToast = useToastStore((state) => state.addToast)
  const hostEmail = useAuthStore((s) => s.user?.email)
  const timezone = useMemo(browserTimeZone, [])

  const [form, setForm] = useState<FormState>(() =>
    initialForm(isEdit || searchParams.get("type") === "scheduled" ? "scheduled" : "instant")
  )
  const [isLoading, setIsLoading] = useState(false)
  const [languageOptions, setLanguageOptions] = useState<AvailableLanguage[] | null>(null)
  const meetingLanguages = useMemo(
    () => (languageOptions ? sharedMeetingLanguages(languageOptions) : []),
    [languageOptions]
  )
  const [languageLoading, setLanguageLoading] = useState(true)
  const [languageError, setLanguageError] = useState("")
  const [loadingExisting, setLoadingExisting] = useState(isEdit)
  /** Edit mode only: the meeting could not be loaded or may not be changed */
  const [blocked, setBlocked] = useState(false)
  const [error, setError] = useState("")
  const [created, setCreated] = useState<MeetingDto | null>(null)
  const [isCopiedId, setIsCopiedId] = useState(false)
  const [isCopiedLink, setIsCopiedLink] = useState(false)

  const update = (patch: Partial<FormState>) => setForm((f) => ({ ...f, ...patch }))

  useEffect(() => {
    let cancelled = false
    aiApi
      .getConfig()
      .then(({ languages }) => {
        if (!cancelled) setLanguageOptions(languages)
      })
      .catch((err) => {
        if (!cancelled) setLanguageError(`Couldn't load AWS-supported languages: ${describeApiError(err)}`)
      })
      .finally(() => {
        if (!cancelled) setLanguageLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!meetingLanguages.length) return
    const fallback = meetingLanguages.find((language) => language.code === "en")?.code ?? meetingLanguages[0].code
    setForm((current) => {
      const primaryLang = meetingLanguages.some((language) => language.code === current.primaryLang)
        ? current.primaryLang
        : fallback
      const secondaryLang = meetingLanguages.some((language) => language.code === current.secondaryLang)
        ? current.secondaryLang
        : primaryLang
      if (primaryLang === current.primaryLang && secondaryLang === current.secondaryLang) return current
      return { ...current, primaryLang, secondaryLang }
    })
  }, [meetingLanguages, form.primaryLang, form.secondaryLang])

  // Edit mode: load the meeting and prefill the form.
  useEffect(() => {
    if (!editId) return
    let cancelled = false
    meetingApi
      .get(editId)
      .then(({ meeting }) => {
        if (cancelled) return
        if (!canManage(meeting)) {
          setBlocked(true)
          setError(
            meeting.isHost
              ? "This meeting has already started or finished, so it can no longer be changed."
              : "Only the host can edit this meeting."
          )
          return
        }
        const when = meeting.scheduledFor ? toLocalInputs(meeting.scheduledFor) : defaultStart()
        setForm({
          title: meeting.title,
          type: "scheduled",
          ...when,
          durationMinutes: meeting.durationMinutes,
          invitees: meeting.invitees.map((i) => i.email).filter((e): e is string => !!e),
          reminders: meeting.reminders.filter((r) => r.channel === "EMAIL").map((r) => r.minutesBefore),
          primaryLang: meeting.sourceLanguage,
          secondaryLang: meeting.targetLanguage,
          transcriptEnabled: !!meeting.transcript?.enabled,
          transcriptLang: meeting.transcript?.language || meeting.sourceLanguage,
        })
      })
      .catch((err) => {
        if (cancelled) return
        setBlocked(true)
        setError(describeApiError(err))
      })
      .finally(() => !cancelled && setLoadingExisting(false))
    return () => {
      cancelled = true
    }
  }, [editId])

  const startAt = form.type === "scheduled" ? fromLocalInputs(form.date, form.time) : null
  const startError =
    form.type === "scheduled" && form.date && form.time
      ? !startAt
        ? "Enter a valid date and time."
        : startAt.getTime() <= Date.now()
          ? "Pick a time in the future."
          : null
      : null
  const durationChoices = DURATION_OPTIONS.includes(form.durationMinutes)
    ? DURATION_OPTIONS
    : [...DURATION_OPTIONS, form.durationMinutes].sort((a, b) => a - b)
  const sourceLanguages = meetingLanguages
  const targetLanguages = meetingLanguages
  const transcriptLanguages = languageOptions
    ? selectableLanguages(languageOptions, "translationSupported", form.transcriptLang)
    : []

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError("")
    if (languageLoading || languageError || !languageOptions) return
    if (!sourceLanguages.some((language) => language.code === form.primaryLang && language.transcriptionSupported)) {
      setError("Choose a spoken language supported by AWS Transcribe.")
      return
    }
    if (!targetLanguages.some((language) => language.code === form.secondaryLang)) {
      setError("Choose a language supported for both speaking and translation.")
      return
    }
    if (
      form.transcriptEnabled &&
      !transcriptLanguages.some((language) => language.code === form.transcriptLang && language.translationSupported)
    ) {
      setError("Choose a transcript language supported by AWS Translate.")
      return
    }
    if (form.type === "scheduled" && (!startAt || startError)) {
      setError(startError || "Choose a date and time for the meeting.")
      return
    }
    setIsLoading(true)
    try {
      const title = form.title.trim() || "Untitled meeting"
      const transcript = {
        transcriptEnabled: form.transcriptEnabled,
        ...(form.transcriptEnabled ? { transcriptLanguage: form.transcriptLang } : {}),
      }
      const languages = { sourceLanguage: form.primaryLang, targetLanguage: form.secondaryLang, ...transcript }
      if (form.type === "instant") {
        const { meeting } = await meetingApi.create({ title, ...languages })
        setCreated(meeting)
        return
      }
      const schedule: ScheduleInput & { scheduledFor: string } = {
        title,
        ...languages,
        scheduledFor: startAt!.toISOString(),
        durationMinutes: form.durationMinutes,
        timezone,
        inviteeEmails: form.invitees,
        reminders: form.reminders.map((minutesBefore) => ({ minutesBefore, channel: "EMAIL" as const })),
      }
      if (isEdit) {
        await meetingApi.reschedule(editId!, schedule)
        // Rescheduling covers time and guests; transcript settings are a
        // separate host edit.
        await meetingApi.update(editId!, transcript)
        addToast({ message: "Meeting updated. Guests have been notified of any changes.", variant: "success" })
        navigate("/dashboard/meetings")
        return
      }
      const { meeting } = await meetingApi.create(schedule)
      setCreated(meeting)
    } catch (err) {
      setError(describeApiError(err))
    } finally {
      setIsLoading(false)
    }
  }

  const copy = async (text: string, onDone: () => void, message: string) => {
    try {
      await navigator.clipboard.writeText(text)
      onDone()
      addToast({ message, variant: "success" })
    } catch {
      addToast({ message: "Couldn't copy. Select the text and copy it manually.", variant: "error" })
    }
  }

  const copyId = () => {
    if (!created) return
    copy(created.meetingId, () => {
      setIsCopiedId(true)
      setTimeout(() => setIsCopiedId(false), 2000)
    }, "Meeting code copied")
  }

  const copyLink = () => {
    if (!created) return
    copy(meetingLink(created.meetingId), () => {
      setIsCopiedLink(true)
      setTimeout(() => setIsCopiedLink(false), 2000)
    }, "Invite link copied")
  }

  const heading = isEdit ? "Edit Meeting" : form.type === "scheduled" ? "Schedule Meeting" : "Create Meeting"
  const today = toLocalInputs(new Date().toISOString()).date

  if (created) {
    const scheduled = !!created.scheduledFor
    const calendarUrl = googleCalendarUrl(created)
    return (
      <div className="w-full max-w-2xl mx-auto space-y-6 p-4 sm:p-8">
        <Card className="text-center overflow-hidden border-[#22C55E]/30 shadow-lg bg-white">
          <div className="bg-[#DCFCE7] p-6 sm:p-8 flex flex-col items-center">
            <CheckCircle2 className="h-12 w-12 sm:h-16 sm:w-16 text-[#22C55E] mb-4" />
            <h2 className="text-xl sm:text-2xl font-bold text-[#0F172A] mb-2 font-display">
              {scheduled ? "Meeting Scheduled" : "Meeting Created"}
            </h2>
            <p className="text-[#64748B] max-w-md break-words">
              <span className="font-semibold text-[#0F172A]">{created.title}</span>{" "}
              {scheduled ? (
                <>
                  is booked for <span className="font-semibold text-[#0F172A]">{formatLongDateTime(created.scheduledFor!)}</span>{" "}
                  ({formatDurationMinutes(created.durationMinutes)}).
                </>
              ) : (
                "is ready. Share the code or link below to invite participants. You are the host."
              )}
            </p>
            {scheduled && (
              <p className="text-[13px] text-[#15803D] mt-2">
                {created.inviteeCount
                  ? `Invitations are being emailed to ${created.inviteeCount} ${created.inviteeCount === 1 ? "person" : "people"}.`
                  : "Share the link below with anyone you want to join."}
              </p>
            )}
          </div>

          <CardContent className="p-4 sm:p-8 space-y-6">
            <div className="bg-[#F8FAFC] border border-[#E2E8F0] rounded-xl p-4 sm:p-6 max-w-md mx-auto relative group hover:border-[#3B82F6]/50 transition-all flex flex-col items-center gap-3">
              <span className="text-[12px] font-semibold tracking-wider text-[#64748B] uppercase">Meeting Code</span>
              <p className="w-full text-2xl sm:text-3xl font-mono tracking-wider sm:tracking-widest text-[#0F172A] font-extrabold select-all break-all">{created.meetingId}</p>
              <Button
                onClick={copyId}
                className="mt-2 h-10 sm:h-9 px-4 bg-[#3B82F6] hover:bg-[#2563EB] text-white rounded-lg flex items-center gap-2 text-xs font-semibold shadow-sm"
              >
                {isCopiedId ? <ClipboardCheck className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                {isCopiedId ? "Copied!" : "Copy Meeting Code"}
              </Button>
            </div>

            <div className="max-w-md mx-auto space-y-2">
              <label className="block text-left text-xs font-semibold text-[#64748B] uppercase">Invitation Link</label>
              <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                <Input readOnly value={meetingLink(created.meetingId)} className="h-11 sm:h-10 font-mono text-[16px] sm:text-sm bg-[#F8FAFC] min-w-0" />
                <Button
                  onClick={copyLink}
                  title="Copy Link"
                  className="bg-[#EFF6FF] text-[#3B82F6] hover:bg-[#DBEAFE] h-11 sm:h-10 px-4 rounded-lg shrink-0 flex items-center justify-center gap-1.5 font-semibold text-xs border border-[#BFDBFE]"
                >
                  {isCopiedLink ? <ClipboardCheck className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                  {isCopiedLink ? "Copied!" : "Copy"}
                </Button>
              </div>
              {calendarUrl && (
                <a
                  href={calendarUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 pt-1 text-[13px] font-medium text-[#3B82F6] hover:text-[#2563EB]"
                >
                  <CalendarPlus className="h-4 w-4" /> Add to Google Calendar
                </a>
              )}
            </div>

            <div className="pt-6 flex flex-col sm:flex-row justify-center gap-4">
              {scheduled ? (
                <>
                  <Button variant="ghost" onClick={() => navigate(`/meet/${created.meetingId}`)} className="h-11 sm:h-10 text-[#64748B] hover:text-[#0F172A] font-medium">
                    Start early
                  </Button>
                  <Button size="lg" onClick={() => navigate("/dashboard/meetings")} className="bg-[#3B82F6] text-white hover:bg-[#2563EB] font-semibold px-6 rounded-lg">
                    View My Meetings
                  </Button>
                </>
              ) : (
                <>
                  <Button variant="ghost" onClick={() => navigate("/dashboard")} className="h-11 sm:h-10 text-[#64748B] hover:text-[#0F172A] font-medium">Go to Dashboard</Button>
                  <Button size="lg" onClick={() => navigate(`/meet/${created.meetingId}`)} className="bg-[#3B82F6] text-white hover:bg-[#2563EB] font-semibold px-6 rounded-lg">
                    Start Meeting Now
                  </Button>
                </>
              )}
            </div>
          </CardContent>
        </Card>
      </div>
    )
  }

  return (
    <div className="w-full max-w-2xl mx-auto space-y-6 p-4 sm:p-8">
      <h1 className="text-2xl sm:text-3xl font-bold font-display tracking-tight text-[#0F172A]">{heading}</h1>
      <Card>
        <CardHeader className="p-4 sm:p-6">
          <CardTitle className="text-xl sm:text-2xl text-[#0F172A] font-display">
            {isEdit ? "Update meeting details" : "Create New Meeting"}
          </CardTitle>
          <CardDescription>
            {isEdit
              ? "Guests are emailed if the time changes, and anyone you add gets an invitation."
              : "Start now, or schedule it for later and invite people by email."}
          </CardDescription>
        </CardHeader>
        <CardContent className="p-4 pt-0 sm:p-6 sm:pt-0">
          {(error || languageError) && (
            <div role="alert" className="mb-6 rounded-lg border border-red-200 bg-red-50 p-3 text-[14px] text-red-600 break-words">
              {error || languageError}
              {blocked && (
                <Link to="/dashboard/meetings" className="block mt-1 font-medium underline">Back to My Meetings</Link>
              )}
            </div>
          )}
          {loadingExisting ? (
            <div className="py-12 flex justify-center">
              <Loader2 className="h-6 w-6 animate-spin text-[#3B82F6]" />
            </div>
          ) : blocked ? null : (
            <form onSubmit={handleSubmit} className="space-y-6" noValidate>
              <Input
                label="Meeting Title"
                required
                placeholder={form.type === "scheduled" ? "e.g. Weekly project sync" : undefined}
                value={form.title}
                onChange={(e) => update({ title: e.target.value })}
                minLength={1}
                maxLength={100}
                className="h-11 sm:h-10 text-[16px] sm:text-sm"
              />

              {!isEdit && (
                <fieldset>
                  <legend className={labelClass}>Meeting Type</legend>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {([
                      ["instant", "Instant meeting", "Start right away"],
                      ["scheduled", "Schedule for later", "Pick a time and invite people"],
                    ] as const).map(([value, title, hint]) => (
                      <label
                        key={value}
                        className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors ${
                          form.type === value ? "border-[#3B82F6] bg-[#EFF6FF]" : "border-[#E2E8F0] hover:border-[#93C5FD]"
                        }`}
                      >
                        <input
                          type="radio"
                          name="meeting-type"
                          className="mt-1 text-[#3B82F6] focus:ring-[#3B82F6]"
                          checked={form.type === value}
                          onChange={() =>
                            update({
                              type: value,
                              title: value === "scheduled" && form.title === "New Meeting" ? "" : form.title,
                            })
                          }
                        />
                        <span>
                          <span className="block text-[14px] font-medium text-[#0F172A]">{title}</span>
                          <span className="block text-[12px] text-[#64748B]">{hint}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}

              {form.type === "scheduled" && (
                <div className="space-y-5 rounded-lg border border-[#E2E8F0] bg-white p-4 sm:p-5">
                  <div className="grid grid-cols-1 sm:grid-cols-[1.25fr_1fr_1fr] gap-4">
                    <Input
                      label="Date"
                      type="date"
                      icon={<CalendarIcon className="h-4 w-4" />}
                      required
                      min={today}
                      value={form.date}
                      onChange={(e) => update({ date: e.target.value })}
                      onClick={openPicker}
                      className="picker-input h-11 sm:h-10 pr-3 text-[16px] sm:text-sm"
                    />
                    <Input
                      label="Start time"
                      type="time"
                      icon={<Clock className="h-4 w-4" />}
                      required
                      step={300}
                      value={form.time}
                      onChange={(e) => update({ time: e.target.value })}
                      onClick={openPicker}
                      className="picker-input h-11 sm:h-10 pr-3 text-[16px] sm:text-sm"
                    />
                    <div>
                      <label className={labelClass}>Duration</label>
                      <Select value={String(form.durationMinutes)} onValueChange={(v) => update({ durationMinutes: Number(v) })}>
                        <SelectTrigger className="h-11 sm:h-10"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          {durationChoices.map((m) => (
                            <SelectItem key={m} value={String(m)}>{formatDurationMinutes(m)}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  {startError ? (
                    <p className="-mt-2 text-xs text-[#EF4444]">{startError}</p>
                  ) : (
                    startAt && (
                      <p className="-mt-2 flex items-center gap-1.5 text-xs text-[#64748B]">
                        <Globe className="h-3.5 w-3.5 shrink-0" />
                        {formatLongDateTime(startAt.toISOString())} · {timezone}. Guests can join 15 minutes early.
                      </p>
                    )
                  )}

                  <InviteeField
                    value={form.invitees}
                    onChange={(invitees) => update({ invitees })}
                    hostEmail={hostEmail}
                    disabled={isLoading}
                  />

                  <fieldset>
                    <legend className={`${labelClass} flex items-center gap-1.5`}>
                      <Bell className="h-3.5 w-3.5 text-[#64748B]" /> Email reminders
                    </legend>
                    <div className="flex flex-wrap gap-2">
                      {REMINDER_OPTIONS.map((option) => {
                        const on = form.reminders.includes(option.minutesBefore)
                        return (
                          <button
                            key={option.minutesBefore}
                            type="button"
                            aria-pressed={on}
                            onClick={() =>
                              update({
                                reminders: on
                                  ? form.reminders.filter((m) => m !== option.minutesBefore)
                                  : [...form.reminders, option.minutesBefore].sort((a, b) => a - b),
                              })
                            }
                            className={`min-h-9 rounded-full border px-3 text-[13px] transition-colors ${
                              on
                                ? "border-[#3B82F6] bg-[#EFF6FF] text-[#1D4ED8] font-medium"
                                : "border-[#E2E8F0] text-[#64748B] hover:border-[#93C5FD]"
                            }`}
                          >
                            {option.label}
                          </button>
                        )
                      })}
                    </div>
                    <p className="mt-1.5 text-xs text-[#64748B]">
                      {form.reminders.length ? "Sent to you and everyone invited." : "No reminders will be sent."}
                    </p>
                  </fieldset>
                </div>
              )}

              <div className="p-4 sm:p-5 rounded-lg bg-white border border-[#E2E8F0] space-y-4">
                <h4 className="font-medium text-[#0F172A] text-sm flex items-center gap-1.5">
                  <Users className="h-4 w-4 text-[#64748B]" /> Meeting Language Configuration
                </h4>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-[13px] font-medium text-[#64748B] mb-1.5">Primary Language</label>
                    <Select value={form.primaryLang} onValueChange={(v) => update({ primaryLang: v })}>
                      <SelectTrigger className="h-11 sm:h-10" disabled={languageLoading || !!languageError}><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {sourceLanguages.map((language) => (
                          <SelectItem key={language.code} value={language.code} disabled={!language.transcriptionSupported}>
                            {language.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div>
                    <label className="block text-[13px] font-medium text-[#64748B] mb-1.5">Secondary Language</label>
                    <Select value={form.secondaryLang} onValueChange={(v) => update({ secondaryLang: v })}>
                      <SelectTrigger className="h-11 sm:h-10" disabled={languageLoading || !!languageError}><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {targetLanguages.map((language) => (
                          <SelectItem key={language.code} value={language.code} disabled={!language.transcriptionSupported || !language.translationSupported}>
                            {language.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                <p className="text-[13px] text-[#64748B]">Each participant can override these with their personal settings.</p>
                {languageLoading && <p role="status" className="text-xs text-[#64748B]">Loading AWS-supported languages…</p>}
              </div>

              <div className="p-4 sm:p-5 rounded-lg bg-white border border-[#E2E8F0] space-y-4">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <h4 className="font-medium text-[#0F172A] text-sm flex items-center gap-1.5">
                      <FileText className="h-4 w-4 text-[#64748B]" /> Transcript &amp; Meeting Minutes
                    </h4>
                    <p className="text-[13px] text-[#64748B] mt-1">
                      Save what everyone says in one language, and get AI-written minutes when the meeting ends.
                      Let participants know the meeting is being transcribed.
                    </p>
                  </div>
                  <Switch
                    aria-label="Record transcript and minutes"
                    checked={form.transcriptEnabled}
                    onCheckedChange={(checked) =>
                      update({ transcriptEnabled: checked, transcriptLang: form.transcriptLang || form.primaryLang })
                    }
                  />
                </div>
                {form.transcriptEnabled && (
                  <div className="sm:max-w-xs">
                    <label className="block text-[13px] font-medium text-[#64748B] mb-1.5">Transcript language</label>
                    <Select value={form.transcriptLang} onValueChange={(v) => update({ transcriptLang: v })}>
                      <SelectTrigger className="h-11 sm:h-10" aria-label="Transcript language" disabled={languageLoading || !!languageError}><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {transcriptLanguages.map((language) => (
                          <SelectItem key={language.code} value={language.code} disabled={!language.translationSupported}>
                            {language.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
              </div>

              <div className="flex flex-col sm:flex-row sm:justify-end gap-3 pt-4">
                <Button
                  variant="ghost"
                  type="button"
                  onClick={() => navigate(isEdit ? "/dashboard/meetings" : "/dashboard")}
                  className="h-11 sm:h-10 w-full sm:w-auto text-[#64748B] hover:text-[#0F172A]"
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  isLoading={isLoading}
                  disabled={languageLoading || !!languageError || !languageOptions}
                  className="h-11 sm:h-10 w-full sm:w-auto bg-[#3B82F6] text-white hover:bg-[#2563EB]"
                >
                  {isEdit ? "Save Changes" : form.type === "scheduled" ? "Schedule Meeting" : "Create Meeting"}
                </Button>
              </div>
            </form>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
