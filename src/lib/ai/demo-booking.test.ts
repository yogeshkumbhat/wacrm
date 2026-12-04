import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  bookDemo,
  cancelDemo,
  demoStatusLine,
  findUpcomingDemo,
  formatIstRelative,
  parseCancel,
  subtractBusy,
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
    const insert = (fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls.find(([u]) => u.includes('conferenceDataVersion'))!
    expect(JSON.parse(String(insert[1].body)).reminders.overrides[0].method).toBe('email')
  })

  it('offers alternatives when the slot is busy, without creating an event', async () => {
    const calls = stubGoogle([{ start: '2026-12-04T11:30:00Z', end: '2026-12-04T12:00:00Z' }])
    const r = await bookDemo({ date: '2026-12-04', hour: 17, minute: 0 }, { name: null, phone: '91' }, { env: ENV, now: NOW })
    expect(r.kind).toBe('alternatives')
    expect(r.kind === 'alternatives' && r.message).toContain('already taken')
    expect(calls.some((u) => u.includes('conferenceDataVersion'))).toBe(false)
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

// ── Cancelling and moving a demo ─────────────────────────────────────────
// 2026-12-04: a customer wrote "cancel the demo" and the bot replied "I've
// cancelled the demo for you" with nothing behind it: the Meet event stayed
// on the calendar. That morning it had also called the same-day demo
// "tomorrow". The model now sees what is booked and asks the server to act.

describe('cancel marker and relative day', () => {
  it('parses [[CANCEL]] and never lets it reach the customer', () => {
    expect(parseCancel('Sure, cancelling it. [[CANCEL]]')).toBe(true)
    expect(parseCancel('cancel the demo')).toBe(false)
    expect(stripBooking('Sure. [[CANCEL]]')).toBe('Sure.')
  })
  it('labels today and tomorrow in India time', () => {
    const morning = new Date('2026-12-04T05:44:00Z') // 11:14 IST Friday
    expect(formatIstRelative(istToUtc('2026-12-04', 16, 30), morning)).toBe('Friday 4 Dec, 4:30 pm (today)')
    expect(formatIstRelative(istToUtc('2026-12-05', 10, 0), morning)).toBe('Saturday 5 Dec, 10:00 am (tomorrow)')
    expect(formatIstRelative(istToUtc('2026-12-07', 10, 0), morning)).toBe('Monday 7 Dec, 10:00 am')
  })
  it('tells the model what is booked, and that it must not claim actions itself', () => {
    const morning = new Date('2026-12-04T05:44:00Z')
    const line = demoStatusLine({ id: 'e', start: istToUtc('2026-12-04', 16, 30), end: istToUtc('2026-12-04', 17, 0), meetLink: null }, morning)
    expect(line).toContain('Friday 4 Dec, 4:30 pm (today)')
    expect(line).toContain('[[CANCEL]]')
    expect(line).toContain('Never say a demo is cancelled')
    expect(demoStatusLine(null)).toBe('This customer has no demo booked right now.')
  })
  it('carves the customer\'s own slot out of busy time', () => {
    const busy = [{ start: istToUtc('2026-12-04', 16, 0), end: istToUtc('2026-12-04', 17, 30) }]
    const own = [{ start: istToUtc('2026-12-04', 16, 30), end: istToUtc('2026-12-04', 17, 0) }]
    expect(subtractBusy(busy, own).map((b) => [formatIst(b.start), formatIst(b.end)])).toEqual([
      ['Friday 4 Dec, 4:00 pm', 'Friday 4 Dec, 4:30 pm'],
      ['Friday 4 Dec, 5:00 pm', 'Friday 4 Dec, 5:30 pm'],
    ])
  })
})

describe('cancel and reschedule against Google Calendar', () => {
  afterEach(() => vi.unstubAllGlobals())
  const PHONE = '919876543210'
  const event = (id: string, start: string, end: string, phone = PHONE, summary = 'FotoLama demo: Asha') => ({
    id,
    summary,
    description: `Booked by the FotoLama WhatsApp assistant.\nWhatsApp: https://wa.me/${phone}`,
    hangoutLink: `https://meet.google.com/${id}`,
    start: { dateTime: start },
    end: { dateTime: end },
  })

  function stubCalendar(items: ReturnType<typeof event>[], busy: { start: string; end: string }[] = []) {
    const log: { method: string; url: string }[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      log.push({ method, url })
      if (url.includes('oauth2')) return new Response(JSON.stringify({ access_token: 't' }))
      if (url.includes('freeBusy')) return new Response(JSON.stringify({ calendars: { primary: { busy } } }))
      if (method === 'DELETE') return new Response(null, { status: 204 })
      if (method === 'GET') return new Response(JSON.stringify({ items }))
      return new Response(JSON.stringify({ hangoutLink: 'https://meet.google.com/new-link' }))
    }))
    return log
  }
  const deletes = (log: { method: string; url: string }[]) =>
    log.filter((l) => l.method === 'DELETE').map((l) => l.url.split('/').pop())

  it('cancels the booked demo on the calendar, and says when it was', async () => {
    const log = stubCalendar([event('ev1', '2026-12-04T11:00:00Z', '2026-12-04T11:30:00Z')])
    const r = await cancelDemo(PHONE, { env: ENV, now: new Date('2026-12-04T05:44:00Z') })
    expect(r.kind).toBe('cancelled')
    expect(r.kind === 'cancelled' && r.message).toContain('Friday 4 Dec, 4:30 pm (today)')
    expect(deletes(log)).toEqual(['ev1'])
  })

  it('never touches another customer\'s demo or a non-demo event', async () => {
    const log = stubCalendar([
      event('other', '2026-12-04T11:00:00Z', '2026-12-04T11:30:00Z', '9198765432109'), // longer number, same prefix
      event('mine-not-demo', '2026-12-04T11:00:00Z', '2026-12-04T11:30:00Z', PHONE, 'Lunch'),
    ])
    const r = await cancelDemo(PHONE, { env: ENV, now: NOW })
    expect(r.kind).toBe('none')
    expect(r.kind === 'none' && r.message).toContain("can't see a demo")
    expect(deletes(log)).toEqual([])
  })

  it('is unavailable (caller hands off) when Google fails, rather than claiming success', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })))
    expect((await cancelDemo(PHONE, { env: ENV, now: NOW })).kind).toBe('unavailable')
    expect(await findUpcomingDemo(PHONE, { env: ENV, now: NOW })).toBe('unavailable')
    expect((await cancelDemo(PHONE, { env: {} as NodeJS.ProcessEnv, now: NOW })).kind).toBe('unavailable')
  })

  it('finds the upcoming demo for the prompt', async () => {
    stubCalendar([event('ev1', '2026-12-04T11:00:00Z', '2026-12-04T11:30:00Z')])
    const d = await findUpcomingDemo(PHONE, { env: ENV, now: NOW })
    expect(d !== 'unavailable' && d?.id).toBe('ev1')
  })

  it('moves a demo: the new slot may overlap the old one, and the old event is deleted', async () => {
    // Booked 16:30–17:00; asks for 16:45. Its own slot must not count as taken.
    const log = stubCalendar(
      [event('old', '2026-12-04T11:00:00Z', '2026-12-04T11:30:00Z')],
      [{ start: '2026-12-04T11:00:00Z', end: '2026-12-04T11:30:00Z' }],
    )
    const r = await bookDemo({ date: '2026-12-04', hour: 16, minute: 45 }, { name: 'Asha', phone: PHONE }, { env: ENV, now: NOW })
    expect(r.kind).toBe('booked')
    expect(r.kind === 'booked' && r.message).toContain('moved to Friday 4 Dec, 4:45 pm')
    expect(deletes(log)).toEqual(['old'])
  })

  it('asking for the slot already booked re-sends it instead of double-booking', async () => {
    const log = stubCalendar([event('old', '2026-12-04T11:00:00Z', '2026-12-04T11:30:00Z')])
    const r = await bookDemo({ date: '2026-12-04', hour: 16, minute: 30 }, { name: 'Asha', phone: PHONE }, { env: ENV, now: NOW })
    expect(r.kind === 'booked' && r.message).toContain("already booked for Friday 4 Dec, 4:30 pm")
    expect(r.kind === 'booked' && r.message).toContain('https://meet.google.com/old')
    expect(log.some((l) => l.method === 'POST' && l.url.includes('/events'))).toBe(false)
    expect(deletes(log)).toEqual([])
  })
})
