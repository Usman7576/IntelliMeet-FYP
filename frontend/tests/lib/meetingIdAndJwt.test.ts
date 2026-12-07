/**
 * Unit tests — src/lib/meetingId.ts and src/lib/jwt.ts
 */
import { describe, test, expect, vi } from 'vitest'
import { normalizeMeetingId, isValidMeetingId, meetingLink, MEETING_ID_PATTERN } from '@/lib/meetingId'
import { decodeJwtPayload, isTokenExpired } from '@/lib/jwt'

/** Build an unsigned JWT-shaped token with the given payload. */
const tokenWith = (payload: object) => {
  const b64 = (o: object) => btoa(JSON.stringify(o)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.signature`
}

describe('Meeting code helpers', () => {
  test('TC-FE-01 a canonical code is returned unchanged', () => {
    expect(normalizeMeetingId('abc-defg-hij')).toBe('abc-defg-hij')
  })

  test('TC-FE-02 uppercase, spaces and missing dashes are normalised', () => {
    expect(normalizeMeetingId('ABC DEFG HIJ')).toBe('abc-defg-hij')
    expect(normalizeMeetingId('abcdefghij')).toBe('abc-defg-hij')
    expect(normalizeMeetingId('  abc-defg-hij  ')).toBe('abc-defg-hij')
  })

  test('TC-FE-03 the code is extracted from a pasted invite link', () => {
    expect(normalizeMeetingId('https://intellimeet.app/meet/abc-defg-hij')).toBe('abc-defg-hij')
    expect(normalizeMeetingId('http://localhost:5173/meet/xyz-abcd-efg?x=1')).toBe('xyz-abcd-efg')
  })

  test('TC-FE-04 empty, too short, too long and digit codes are rejected', () => {
    for (const bad of ['', null, undefined, 'abc', 'abcdefghi', 'abcdefghijk', '123-4567-890', 'random123']) {
      expect(normalizeMeetingId(bad as string)).toBeNull()
    }
  })

  // Regression test: this defect was found by this suite and fixed. A typo
  // must never be trimmed into a different (possibly real) meeting code.
  test('TC-FE-05 a mistyped code with an extra letter is rejected, not trimmed into another code', () => {
    expect(normalizeMeetingId('abc-defg-hijk')).toBeNull()
    expect(normalizeMeetingId('xabc-defg-hij')).toBeNull()
    expect(normalizeMeetingId('https://intellimeet.app/meet/abcdefghij')).toBe('abc-defg-hij')
    expect(normalizeMeetingId('https://intellimeet.app/meet/abc-defg-hijk')).toBeNull()
  })

  test('TC-FE-06 isValidMeetingId only accepts the exact lowercase 3-4-3 form', () => {
    expect(isValidMeetingId('abc-defg-hij')).toBe(true)
    expect(isValidMeetingId('ABC-DEFG-HIJ')).toBe(false)
    expect(isValidMeetingId('abcdefghij')).toBe(false)
    expect(isValidMeetingId(null)).toBe(false)
    expect(MEETING_ID_PATTERN.source).toBe('^[a-z]{3}-[a-z]{4}-[a-z]{3}$')
  })

  test('TC-FE-07 meetingLink builds an absolute /meet/ URL on the current origin', () => {
    expect(meetingLink('abc-defg-hij')).toBe(`${window.location.origin}/meet/abc-defg-hij`)
  })
})

describe('JWT helpers', () => {
  test('TC-FE-08 decodes the payload of a well-formed token', () => {
    expect(decodeJwtPayload(tokenWith({ id: 'u1', exp: 123 }))).toEqual({ id: 'u1', exp: 123 })
  })

  test('TC-FE-09 decodes non-ASCII (UTF-8) payloads correctly', () => {
    const json = JSON.stringify({ name: 'عثمان' })
    const utf8 = String.fromCharCode(...new TextEncoder().encode(json))
    const token = `x.${btoa(utf8).replace(/=+$/, '')}.y`
    expect(decodeJwtPayload(token)).toEqual({ name: 'عثمان' })
  })

  test('TC-FE-10 returns null for malformed tokens instead of throwing', () => {
    for (const bad of ['', 'abc', 'a.b', 'a.!!!.c', 'a.b.c.d', 123 as unknown as string]) {
      expect(decodeJwtPayload(bad)).toBeNull()
    }
  })

  test('TC-FE-11 a missing or undecodable token counts as expired', () => {
    expect(isTokenExpired(null)).toBe(true)
    expect(isTokenExpired(undefined)).toBe(true)
    expect(isTokenExpired('garbage')).toBe(true)
  })

  test('TC-FE-12 expiry respects a 5-second safety margin', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000 * 1000)
    expect(isTokenExpired(tokenWith({ exp: 1_000_100 }))).toBe(false)
    expect(isTokenExpired(tokenWith({ exp: 1_000_004 }))).toBe(true)
    expect(isTokenExpired(tokenWith({ exp: 999_000 }))).toBe(true)
  })

  test('TC-FE-13 a token without exp is treated as not expired', () => {
    expect(isTokenExpired(tokenWith({ id: 'u1' }))).toBe(false)
  })
})
