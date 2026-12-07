/**
 * Unit tests — src/lib/echoGuard.ts
 * Speaking while a translation plays must not be thrown away; only our own
 * playback echoing back into the mic is.
 */
import { describe, test, expect } from 'vitest'
import { assessEcho, textOverlap, prunePlaybacks, type Playback } from '@/lib/echoGuard'

const T = 1_000_000 // an arbitrary "now" origin
const play = (text: string, startedAt: number, endedAt: number | null): Playback => ({ text, startedAt, endedAt })
const said = (text: string, startedAt: number, endedAt: number, translation: string | null = null) => ({
  text,
  translation,
  startedAt,
  endedAt,
})

describe('Echo guard (keep my speech, drop our own playback)', () => {
  test('TC-EG-01 with nothing playing, speech is always kept', () => {
    expect(assessEcho(said('hello there', T, T + 2000), [], T + 3000)).toEqual({ echo: false, reason: 'no-playback' })
  })

  test('TC-EG-02 a sentence finished just before playback started is kept (the old rule dropped it)', () => {
    // Spoke 0–2 s; the final arrives at 2.8 s, by which time a translation started at 2.5 s.
    const verdict = assessEcho(said('see you tomorrow', T, T + 2000), [play('کل ملتے ہیں', T + 2500, null)], T + 2800)
    expect(verdict.echo).toBe(false)
  })

  test('TC-EG-03 talking over a translation and carrying on after it is kept', () => {
    const verdict = assessEcho(
      said('wait I have a question about that', T + 1000, T + 6000),
      [play('آپ کیسے ہیں', T, T + 3000)],
      T + 6500
    )
    expect(verdict).toEqual({ echo: false, reason: 'user-speech' })
  })

  test('TC-EG-04 speech that starts before playback and runs into it is kept', () => {
    const verdict = assessEcho(said('so the plan is', T, T + 3000), [play('ٹھیک ہے', T + 1500, T + 4000)], T + 4500)
    expect(verdict.echo).toBe(false)
  })

  test('TC-EG-05 the played sentence coming back in the same language is echo', () => {
    const verdict = assessEcho(
      said('How are you today?', T + 4000, T + 4100),
      [play('how are you today', T, T + 3800)],
      T + 4300
    )
    expect(verdict).toEqual({ echo: true, reason: 'text-match' })
  })

  test("TC-EG-06 echo matched through the recogniser's translation is echo", () => {
    const verdict = assessEcho(
      said('random sounds', T + 500, T + 1500, 'آپ کیسے ہیں'),
      [play('آپ کیسے ہیں دوست', T, T + 3000)],
      T + 3200
    )
    expect(verdict.reason).toBe('text-match')
  })

  test('TC-EG-07 an unmatched result wholly inside playback is treated as echo', () => {
    // A different language played back is recognised as nonsense; timing is the only signal.
    const verdict = assessEcho(said('a pea kay say', T + 500, T + 2500), [play('آپ کیسے ہیں', T, T + 3000)], T + 3200)
    expect(verdict).toEqual({ echo: true, reason: 'inside-playback' })
  })

  test('TC-EG-08 the echo tail after playback ends still counts as playback', () => {
    const verdict = assessEcho(said('mm', T + 2900, T + 3300), [play('ٹھیک ہے', T, T + 3000)], T + 3500)
    expect(verdict.echo).toBe(true)
  })

  test('TC-EG-09 back-to-back playbacks are covered together, without double counting', () => {
    const verdict = assessEcho(
      said('xyz', T + 1000, T + 5000),
      [play('ایک', T, T + 3000), play('دو', T + 3000, T + 6000)],
      T + 6500
    )
    expect(verdict.reason).toBe('inside-playback')
  })

  test('TC-EG-10 word overlap is case, punctuation and order tolerant', () => {
    expect(textOverlap('Hello, World!', 'world hello')).toBe(1)
    expect(textOverlap('one two three four', 'one five')).toBe(0.5)
    expect(textOverlap('', 'anything')).toBe(0)
  })

  test('TC-EG-11 old playbacks are pruned, the current one is kept', () => {
    const list = [play('old', T - 120_000, T - 90_000), play('recent', T - 5000, T - 1000), play('now', T, null)]
    expect(prunePlaybacks(list, T + 1000).map((p) => p.text)).toEqual(['recent', 'now'])
  })
})
