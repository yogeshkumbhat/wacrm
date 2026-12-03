import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  bookDemo,
  bookingEnabledFor,
  formatIst,
  istToUtc,
  nextFreeSlots,
  nowLineForPrompt,
  ownerReminders,
  suggestSlots,
  parseBooking,
  stripBooking,
  withinRules,
} from './demo-booking'

const NOW = new Date('2026-12-03T08:00:00Z') // 13:30 IST, Thursday
const ENV = {
  GOOGLE_CALENDAR_CLIENT_ID: 'id',
  GOOGLE_CALENDAR_CLIENT_SECRET: 'secret',
  GOOGLE_CALENDAR_REFRESH_TOKEN: 'refresh',
} as unknown as NodeJS.ProcessEnv

describe('booking marker', () => {
  it('parses and strips [[BOOK date time]]', () => {
    const t = 'Perfect, tomorrow at 5 then. [[BOOK 2026-12-04 17:00]]'
    expect(parseBooking(t)).toEqual({ date: '2026-12-04', hour: 17, minute: 0 })
    expect(stripBooking(t)).toBe('Perfect, tomorrow at 5 then.')
  })
})

describe('rules: 9 am to 6 pm IST, any day, 30 minutes', () => {
  it('converts IST to UTC exactly', () => {
    expect(istToUtc('2026-12-04', 17, 0).toISOString()).toBe('2026-12-04T11:30:00.000Z')
    expect(formatIst(istToUtc('2026-12-04', 17, 0))).toBe('Friday 4 Dec, 5:00 pm')
  })
  it('accepts 9:00 and 17:30, rejects 8:30, 17:45 and the past', () => {
    expect(withinRules(istToUtc('2026-12-06', 9, 0), NOW)).toBe(true) // Sunday is fine
    expect(withinRules(istToUtc('2026-12-04', 17, 30), NOW)).toBe(true)
    expect(withinRules(istToUtc('2026-12-04', 8, 30), NOW)).toBe(false)
    expect(withinRules(istToUtc('2026-12-04', 17, 45), NOW)).toBe(false)
    expect(withinRules(istToUtc('2026-12-03', 10, 0), NOW)).toBe(false)
  })
  it('skips busy and out-of-hours slots when offering alternatives', () => {
    const busy = [{ start: istToUtc('2026-12-03', 14, 0), end: istToUtc('2026-12-03', 15, 0) }]
    const slots = nextFreeSlots(istToUtc('2026-12-03', 14, 0), busy, 3, NOW).map(formatIst)
    expect(slots).toEqual(['Thursday 3 Dec, 3:00 pm', 'Thursday 3 Dec, 3:30 pm', 'Thursday 3 Dec, 4:00 pm'])
  })
  it('offers the same day, nearest the asked time, when 6 pm is asked for', () => {
    // "15th dec, 6pm" used to be answered with the next MORNING.
    const slots = suggestSlots(istToUtc('2026-12-15', 18, 0), [], 3, NOW).map(formatIst)
    expect(slots).toEqual(['Tuesday 15 Dec, 4:30 pm', 'Tuesday 15 Dec, 5:00 pm', 'Tuesday 15 Dec, 5:30 pm'])
  })
  it('walks to the next day only when the asked day is full or past', () => {
    const busy = [{ start: istToUtc('2026-12-15', 9, 0), end: istToUtc('2026-12-15', 18, 0) }]
    const slots = suggestSlots(istToUtc('2026-12-15', 18, 0), busy, 1, NOW).map(formatIst)
    expect(slots).toEqual(['Wednesday 16 Dec, 9:00 am'])
  })
  it('gives the model the date in India', () => {
    expect(nowLineForPrompt(NOW)).toBe('Current date and time in India: Thursday 2026-12-03 13:30 IST.')
  })
})

describe('the owner hears about a booking', () => {
  it('emails ~2 min after booking, an hour before, and pops up at 10 min', () => {
    const start = istToUtc('2026-12-04', 17, 0) // 27.5 h after NOW
    expect(ownerReminders(start, NOW)).toEqual([
      { method: 'email', minutes: 1648 },
      { method: 'email', minutes: 60 },
      { method: 'popup', minutes: 10 },
    ])
  })
  it('a demo 40 minutes away gets one immediate email, no duplicate', () => {
    const start = new Date(NOW.getTime() + 40 * 60_000)
    expect(ownerReminders(start, NOW)).toEqual([
      { method: 'email', minutes: 38 },
      { method: 'popup', minutes: 10 },
    ])
  })
  it('clamps to Google 4-week reminder cap', () => {
    const start = new Date(NOW.getTime() + 60 * 24 * 60 * 60_000)
    expect(ownerReminders(start, NOW)[0].minutes).toBe(40_320)
  })
})

describe('bookDemo against Google Calendar', () => {
  afterEach(() => vi.unstubAllGlobals())

  function stubGoogle(busy: { start: string; end: string }[]) {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(url)
      if (url.includes('oauth2')) return new Response(JSON.stringify({ access_token: 't' }))
      if (url.includes('freeBusy')) return new Response(JSON.stringify({ calendars: { primary: { busy } } }))
      return new Response(JSON.stringify({ hangoutLink: 'https://meet.google.com/abc-defg-hij' }))
    }))
    return calls
  }

  it('books a free slot and returns the Meet link', async () => {
    const calls = stubGoogle([])
    const r = await bookDemo({ date: '2026-12-04', hour: 17, minute: 0 }, { name: 'Asha', phone: '919876543210' }, { env: ENV, now: NOW })
    expect(r.kind).toBe('booked')
    expect(r.kind === 'booked' && r.message).toContain('https://meet.google.com/abc-defg-hij')
    expect(r.kind === 'booked' && r.message).toContain('Friday 4 Dec, 5:00 pm')
    expect(calls.some((u) => u.includes('conferenceDataVersion=1'))).toBe(true)
    const insert = (fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls.find(([u]) => u.includes('/events'))!
    expect(JSON.parse(String(insert[1].body)).reminders.overrides[0].method).toBe('email')
  })

  it('offers alternatives when the slot is busy, without creating an event', async () => {
    const calls = stubGoogle([{ start: '2026-12-04T11:30:00Z', end: '2026-12-04T12:00:00Z' }])
    const r = await bookDemo({ date: '2026-12-04', hour: 17, minute: 0 }, { name: null, phone: '91' }, { env: ENV, now: NOW })
    expect(r.kind).toBe('alternatives')
    expect(r.kind === 'alternatives' && r.message).toContain('already taken')
    expect(calls.some((u) => u.includes('/events'))).toBe(false)
  })

  it('explains the hours when asked for 8 pm', async () => {
    stubGoogle([])
    const r = await bookDemo({ date: '2026-12-04', hour: 20, minute: 0 }, { name: null, phone: '91' }, { env: ENV, now: NOW })
    expect(r.kind === 'alternatives' && r.message).toContain('last one starts at 5:30 pm')
  })

  it('books only for the account that owns the configured number', async () => {
    const db = (pn: string) => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { phone_number_id: pn } }) }) }) }) })
    const env = { ...ENV, GOOGLE_CALENDAR_PHONE_NUMBER_ID: '125' } as unknown as NodeJS.ProcessEnv
    expect(await bookingEnabledFor(db('125'), 'acc', env)).toBe(true)
    expect(await bookingEnabledFor(db('999'), 'stranger', env)).toBe(false)
    expect(await bookingEnabledFor(db('125'), 'acc', ENV)).toBe(false) // owner not set → off
  })

  it('is unavailable (caller hands off) when the calendar is not configured', async () => {
    const r = await bookDemo({ date: '2026-12-04', hour: 17, minute: 0 }, { name: null, phone: '91' }, { env: {} as NodeJS.ProcessEnv, now: NOW })
    expect(r.kind).toBe('unavailable')
  })
})
