import { render, screen } from '@testing-library/react'
import { describe, expect, test } from 'vitest'
import { AiTranslationPanel } from '@/components/meeting/AiTranslationPanel'
import { LANGUAGES } from '@/lib/languages'

describe('AI translation language controls', () => {
  test('speaking and target selectors show the same mutually supported languages', () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: () => {},
    })
    const languages = LANGUAGES.map((language) => ({
      code: language.code,
      label: language.label,
      rtl: language.rtl,
      transcriptionSupported: Boolean(language.speech),
      speechSynthesisSupported: Boolean(language.voice),
      translationSupported: true,
    }))
    languages.push({
      code: 'pt-PT',
      label: 'Portuguese',
      rtl: false,
      transcriptionSupported: false,
      speechSynthesisSupported: false,
      translationSupported: true,
    })

    render(
      <AiTranslationPanel
        enabled
        voiceEnabled={false}
        sourceLang="en"
        targetLang="en"
        interim={{ text: '', translation: null }}
        lines={[]}
        error={null}
        isSpeaking={false}
        mutedSpeakers={[]}
        available
        unavailableReason={null}
        ready
        sourceSupported
        voiceAvailable
        languages={languages}
        onToggle={() => {}}
        onVoiceToggle={() => {}}
        onSourceChange={() => {}}
        onTargetChange={() => {}}
        onClearError={() => {}}
      />
    )

    const sourceOptions = screen.getByLabelText('I speak') as HTMLSelectElement
    const targetOptions = screen.getByLabelText('Translate to') as HTMLSelectElement
    expect(targetOptions.disabled).toBe(false)
    const expected = languages
      .filter((language) => language.transcriptionSupported && language.translationSupported)
      .map((language) => language.code)
      .sort()
    const sourceCodes = Array.from(sourceOptions.options).map((option) => option.value).sort()
    const targetCodes = Array.from(targetOptions.options).map((option) => option.value).sort()
    expect(sourceCodes).toEqual(expected)
    expect(targetCodes).toEqual(expected)
    expect(targetCodes).not.toContain('ur')
    expect(targetCodes).not.toContain('pt-PT')
  })
})
