import { FileText } from "lucide-react"

/**
 * Shown in the meeting header while the meeting is being transcribed, so
 * everyone knows that what they say is being saved as text.
 */
export function TranscriptBadge({ enabled }: { enabled: boolean | undefined }) {
  if (!enabled) return null
  return (
    <span
      role="status"
      title="This meeting is being transcribed. The transcript and AI-written minutes are saved for the host and attendees."
      className="flex shrink-0 items-center gap-1 rounded-full bg-[#DC2626]/15 px-1.5 py-0.5 text-[11px] font-semibold text-[#FCA5A5] sm:px-2"
    >
      <FileText className="h-3 w-3" />
      <span className="hidden sm:inline">Transcribing</span>
      <span className="sr-only sm:hidden">This meeting is being transcribed</span>
    </span>
  )
}
