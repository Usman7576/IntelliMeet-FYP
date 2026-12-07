import { useEffect, useRef } from "react"
import { Languages, Volume2, VolumeX, AlertTriangle, Loader2 } from "lucide-react"
import { getLanguage, sharedMeetingLanguages } from "@/lib/languages"
import type { AiConfig } from "@/lib/api"
import type { TranscriptLine } from "@/hooks/useAiTranslation"

/**
 * The "AI Translation" sidebar tab.
 *
 * Presentation only — every decision lives in useAiTranslation. Styling reuses
 * the meeting room's existing CSS variables and control sizes so this reads as
 * part of the room rather than a bolted-on panel.
 */

interface Props {
  enabled: boolean
  voiceEnabled: boolean
  sourceLang: string
  targetLang: string
  interim: { text: string; translation: string | null }
  lines: TranscriptLine[]
  error: string | null
  isSpeaking: boolean
  /** Speakers whose original voice this listener is no longer receiving. */
  mutedSpeakers: string[]
  available: boolean
  unavailableReason: string | null
  ready: boolean
  sourceSupported: boolean
  voiceAvailable: boolean
  languages: AiConfig["languages"]
  onToggle: () => void
  onVoiceToggle: (on: boolean) => void
  onSourceChange: (code: string) => void
  onTargetChange: (code: string) => void
  onClearError: () => void
}

const selectClass =
  "w-full rounded-lg border border-[var(--color-border-default)] bg-[var(--color-surface-light)] " +
  "px-2.5 py-2 text-[13px] text-[var(--color-text-primary)] outline-none " +
  "focus:border-[var(--color-brand-blue)] disabled:opacity-50"

export function AiTranslationPanel({
  enabled, voiceEnabled, sourceLang, targetLang, interim, lines, error,
  isSpeaking, mutedSpeakers, available, unavailableReason, ready, sourceSupported, voiceAvailable,
  languages, onToggle, onVoiceToggle, onSourceChange, onTargetChange, onClearError,
}: Props) {
  const endRef = useRef<HTMLDivElement | null>(null)
  const sourceLanguages = sharedMeetingLanguages(languages)
  const targetLanguages = sourceLanguages
  const targetRtl = languages.find((language) => language.code === targetLang)?.rtl ?? getLanguage(targetLang).rtl

  // Keep the newest line in view, matching the chat panel's behaviour.
  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" })
  }, [lines.length, interim.text])

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* ── Controls ── */}
      <div className="space-y-3 border-b border-[var(--color-border-default)] p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Languages className="h-4 w-4 shrink-0 text-[var(--color-brand-blue)]" />
            <span className="truncate text-[13px] font-semibold text-[var(--color-text-primary)]">
              AI Translation
            </span>
          </div>
          <ToggleSwitch
            checked={enabled}
            onChange={onToggle}
            disabled={!available || (!enabled && !sourceSupported)}
            label="AI translation"
          />
        </div>

        {!ready ? (
          <p className="text-[12px] text-[var(--color-text-secondary)]">Checking availability…</p>
        ) : unavailableReason ? (
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" />
            <p className="text-[12px] leading-relaxed text-amber-200">{unavailableReason}</p>
          </div>
        ) : null}

        <div className="grid grid-cols-2 gap-2">
          <label className="block">
            <span className="mb-1 block text-[11px] font-medium uppercase tracking-wide text-[var(--color-text-secondary)]">
              I speak
            </span>
            <select
              value={sourceLang}
              onChange={(e) => onSourceChange(e.target.value)}
              disabled={!available}
              className={selectClass}
            >
              {sourceLanguages.map((l) => (
                <option key={l.code} value={l.code} disabled={!l.transcriptionSupported}>{l.label}</option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className="mb-1 block text-[11px] font-medium uppercase tracking-wide text-[var(--color-text-secondary)]">
              Translate to
            </span>
            <select
              value={targetLang}
              onChange={(e) => onTargetChange(e.target.value)}
              disabled={!available}
              className={selectClass}
            >
              {targetLanguages.map((l) => (
                <option key={l.code} value={l.code} disabled={!l.translationSupported}>{l.label}</option>
              ))}
            </select>
          </label>
        </div>

        <div
          className={`flex w-full items-center justify-between gap-2 rounded-lg border border-[var(--color-border-default)] bg-[var(--color-surface-light)] px-3 py-2.5 ${
            available ? "" : "opacity-40"
          }`}
        >
          <span className="flex min-w-0 items-center gap-2 text-[13px] text-[var(--color-text-primary)]">
            {voiceEnabled ? (
              <Volume2 className={`h-4 w-4 shrink-0 ${isSpeaking ? "animate-pulse text-[var(--color-brand-blue)]" : ""}`} />
            ) : (
              <VolumeX className="h-4 w-4 shrink-0 text-[var(--color-text-secondary)]" />
            )}
            <span className="truncate">Voice translation</span>
          </span>
          <ToggleSwitch
            checked={voiceEnabled}
            onChange={() => onVoiceToggle(!voiceEnabled)}
            disabled={!available || !voiceAvailable}
            label="Voice translation"
            size="sm"
          />
        </div>
        {!voiceAvailable ? (
          <p className="text-[11px] leading-relaxed text-[var(--color-text-secondary)]">
            AWS Polly does not support voice synthesis for the selected language. Text translation remains available.
          </p>
        ) : null}

        {/* Makes the routing visible: the listener should know WHY a voice
            sounds synthetic, and that others still hear the original. */}
        {enabled && mutedSpeakers.length > 0 ? (
          <p className="text-[11px] leading-relaxed text-[var(--color-text-secondary)]">
            Hearing the translated voice for {mutedSpeakers.length}
            {mutedSpeakers.length === 1 ? ' speaker' : ' speakers'}. Others still hear the
            original.
          </p>
        ) : null}

        {enabled ? (
          <p className="text-[11px] leading-relaxed text-[var(--color-text-secondary)]">
            Tip: use headphones. Without them, what you say while a translation is playing may not be translated.
          </p>
        ) : null}

        {error ? (
          <button
            onClick={onClearError}
            className="flex w-full items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 p-2.5 text-left"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-400" />
            <span className="text-[12px] leading-relaxed text-red-200">{error} (tap to dismiss)</span>
          </button>
        ) : null}
      </div>

      {/* ── Transcript ── */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {!enabled ? (
          <p className="mt-8 text-center text-[13px] text-[var(--color-text-secondary)]">
            Turn on AI translation to see live transcripts and hear translated speech.
          </p>
        ) : lines.length === 0 && !interim.text ? (
          <p className="mt-8 text-center text-[13px] text-[var(--color-text-secondary)]">
            Listening… start speaking and your words will appear here.
          </p>
        ) : (
          lines.map((line) => {
            const source = getLanguage(line.sourceLang)
            return (
              <div
                key={line.id}
                className={`rounded-lg border bg-[var(--color-surface-light)] p-2.5 ${line.status === "draft" ? "border-dashed border-[var(--color-border-default)] opacity-80" : "border-[var(--color-border-default)]"}`}
              >
                <div className="mb-1 flex items-center justify-between gap-2">
                  <span className="truncate text-[12px] font-semibold text-[var(--color-text-primary)]">
                    {line.speaker}
                  </span>
                  <span className="shrink-0 text-[11px] text-[var(--color-text-secondary)]">
                    {source.label}
                  </span>
                </div>

                <p
                  dir={source.rtl ? "rtl" : "ltr"}
                  className="text-[13px] leading-relaxed text-[var(--color-text-secondary)]"
                >
                  {line.original}
                </p>

                {line.status === "pending" ? (
                  <p className="mt-1.5 flex items-center gap-1.5 text-[12px] text-[var(--color-text-secondary)]">
                    <Loader2 className="h-3 w-3 animate-spin" /> Translating…
                  </p>
                ) : line.status === "failed" ? (
                  <p className="mt-1.5 text-[12px] text-amber-300">
                    Translation temporarily unavailable.
                  </p>
                ) : line.translated ? (
                  <TranslatedText text={line.translated} langCode={targetLangOf(line)} rtl={targetRtl} />
                ) : null}
              </div>
            )
          })
        )}

        {/* My own speech as it forms. Dashed border marks it as not yet
            final — it is replaced the moment the final result lands. */}
        {interim.text ? (
          <div className="rounded-lg border border-dashed border-[var(--color-border-default)] p-2.5">
            <p className="text-[13px] italic leading-relaxed text-[var(--color-text-secondary)]">
              {interim.text}…
            </p>
            {interim.translation ? (
              <p
                dir={targetRtl ? "rtl" : "ltr"}
                className="mt-1.5 text-[14px] italic leading-relaxed text-[var(--color-text-primary)]/70"
              >
                {interim.translation}…
              </p>
            ) : null}
          </div>
        ) : null}

        <div ref={endRef} />
      </div>
    </div>
  )
}

/**
 * An accessible on/off switch. The knob is anchored to the left edge and
 * travels exactly the track width minus its own, so it can never render
 * outside the track (the old one overflowed the sidebar).
 */
function ToggleSwitch({
  checked, onChange, disabled, label, size = "md",
}: {
  checked: boolean
  onChange: () => void
  disabled?: boolean
  label: string
  size?: "sm" | "md"
}) {
  const track = size === "sm" ? "h-5 w-9" : "h-6 w-11"
  const knob = size === "sm" ? "h-4 w-4" : "h-5 w-5"
  const travel = size === "sm" ? "translate-x-4" : "translate-x-5"
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={onChange}
      disabled={disabled}
      className={`relative inline-flex shrink-0 items-center rounded-full p-0.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-brand-blue)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--color-bg-primary)] disabled:cursor-not-allowed ${track} ${
        checked ? "bg-[var(--color-brand-blue)]" : "bg-[#334155]"
      }`}
    >
      <span
        className={`block rounded-full bg-white shadow transition-transform duration-200 ${knob} ${checked ? travel : "translate-x-0"}`}
      />
    </button>
  )
}

/**
 * The translated line is rendered in the LISTENER's language, so its direction
 * comes from that language, not the speaker's.
 */
function TranslatedText({ text, langCode, rtl }: { text: string; langCode: string; rtl: boolean }) {
  return (
    <p
      dir={rtl ? "rtl" : "ltr"}
      lang={langCode}
      className="mt-1.5 text-[14px] font-medium leading-relaxed text-[var(--color-text-primary)]"
    >
      {text}
    </p>
  )
}

/** Translated lines are always in the local user's chosen target language. */
function targetLangOf(line: TranscriptLine): string {
  return line.targetLang
}
