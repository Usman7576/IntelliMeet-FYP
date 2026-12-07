/**
 * Unit tests — AI translation routing, languages, and join preferences.
 */
import { describe, test, expect } from 'vitest'
import {
  parseTranslationTrackName,
  shouldMuteOriginal,
  shouldSubscribeTranslation,
  TRANSLATION_TRACK_PREFIX,
} from '@/lib/routingPolicy'
import { LANGUAGES, getLanguage, languageLabel } from '@/lib/languages'
import { saveJoinPrefs, loadJoinPrefs } from '@/lib/joinPrefs'

describe('Audio routing policy (who hears the translation)', () => {
  test('keeps original audio until a matching translated track is actually available', () => {
    expect(shouldMuteOriginal({ active: true, translationAvailable: false })).toBe(false)
    expect(shouldMuteOriginal({ active: false, translationAvailable: true })).toBe(false)
    expect(shouldMuteOriginal({ active: true, translationAvailable: true })).toBe(true)
  })

  test('TC-FE-40 translation track names parse into speaker and language', () => {
    expect(TRANSLATION_TRACK_PREFIX).toBe('translation:')
    expect(parseTranslationTrackName('translation:user-1:ur')).toEqual({ speaker: 'user-1', lang: 'ur' })
    expect(parseTranslationTrackName('translation:a:b:fr')).toEqual({ speaker: 'a:b', lang: 'fr' })
  })

  test('TC-FE-41 non-translation and malformed track names are rejected', () => {
    for (const bad of [null, undefined, '', 'microphone', 'translation:', 'translation:onlyspeaker', 'translation::ur', 'translation:u:']) {
      expect(parseTranslationTrackName(bad as string)).toBeNull()
    }
  })

  test('TC-FE-42 I subscribe only to translations in my language, never of myself, only with AI on', () => {
    const track = { speaker: 'alice', lang: 'ur' }
    expect(shouldSubscribeTranslation({ track, localIdentity: 'bob', listenerLang: 'ur', active: true })).toBe(true)
    expect(shouldSubscribeTranslation({ track, localIdentity: 'bob', listenerLang: 'fr', active: true })).toBe(false)
    expect(shouldSubscribeTranslation({ track, localIdentity: 'alice', listenerLang: 'ur', active: true })).toBe(false)
    expect(shouldSubscribeTranslation({ track, localIdentity: 'bob', listenerLang: 'ur', active: false })).toBe(false)
  })
})

describe('Languages and join preferences', () => {
  test('TC-FE-52 the same eight languages as the backend, with Urdu/Arabic right-to-left', () => {
    expect(LANGUAGES.map((l) => l.code)).toEqual(['en', 'ur', 'ar', 'fr', 'es', 'de', 'zh', 'hi'])
    expect(LANGUAGES.filter((l) => l.rtl).map((l) => l.code)).toEqual(['ur', 'ar'])
  })

  test('TC-FE-53 unknown or empty codes fall back to English', () => {
    expect(getLanguage('fr').label).toBe('French')
    expect(getLanguage('xx').code).toBe('en')
    expect(getLanguage(null).code).toBe('en')
    expect(getLanguage('zh-Hans').code).toBe('zh')
    expect(languageLabel('zh')).toBe('Chinese')
  })

  test('TC-FE-54 lobby mic/camera choices are remembered per meeting for this tab', () => {
    saveJoinPrefs('abc-defg-hij', { micOn: true, cameraOn: false })
    expect(loadJoinPrefs('abc-defg-hij')).toEqual({ micOn: true, cameraOn: false })
    expect(loadJoinPrefs('other-code')).toEqual({ micOn: false, cameraOn: false })
  })

  test('TC-FE-55 corrupt saved preferences default to mic and camera OFF (privacy)', () => {
    sessionStorage.setItem('intellimeet-join:abc-defg-hij', '{not json')
    expect(loadJoinPrefs('abc-defg-hij')).toEqual({ micOn: false, cameraOn: false })
    sessionStorage.setItem('intellimeet-join:abc-defg-hij', JSON.stringify({ micOn: 'yes' }))
    expect(loadJoinPrefs('abc-defg-hij')).toEqual({ micOn: false, cameraOn: false })
  })
})
