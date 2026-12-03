/**
 * Demo-call booking on the owner's Google Calendar, with a Google Meet
 * link, straight from a WhatsApp conversation.
 *
 * The model never touches the calendar. When the customer agrees a time
 * it ends its message with `[[BOOK YYYY-MM-DD HH:MM]]` (India time); the
 * server checks that slot against the rules below and the calendar's
 * free/busy, then either creates the event and sends the Meet link, or
 * offers the nearest free slots. Everything here is deterministic.
 *
 * Configured by env (all four required, otherwise booking is off and the
 * conversation is handed to a human as before):
 *   GOOGLE_CALENDAR_CLIENT_ID / GOOGLE_CALENDAR_CLIENT_SECRET
 *   GOOGLE_CALENDAR_REFRESH_TOKEN   (scope calendar.events + calendar.freebusy)
 *   GOOGLE_CALENDAR_ID              (default "primary")
 *   GOOGLE_CALENDAR_PHONE_NUMBER_ID the ONE WhatsApp number whose account may book.
 *     The calendar is a server-wide credential and sign-up is open, so
 *     without this any account's bot could book onto the owner's calendar.
 */

export const BOOK_PATTERN = /\[\[BOOK\s+(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})\]\]/

/** India has no daylight saving: a fixed offset is exact. */
const IST_OFFSET_MIN = 330
export const DEMO_MINUTES = 30
/** Demos may start at 09:00 and must END by 18:00, any day of the week. */
export const DAY_START_HOUR = 9
export const DAY_END_HOUR = 18

export interface BookingRequest {
  date: string // YYYY-MM-DD (IST)
  hour: number
  minute: number
}

export function parseBooking(text: string): BookingRequest | null {
  const m = text.match(BOOK_PATTERN)
  if (!m) return null
  return { date: m[1], hour: Number(m[2]), minute: Number(m[3]) }
}

export function stripBooking(text: string): string {
  return text.replace(BOOK_PATTERN, '').trim()
}

/** IST wall-clock → UTC instant. */
export function istToUtc(date: string, hour: number, minute: number): Date {
  const [y, mo, d] = date.split('-').map(Number)
  return new Date(Date.UTC(y, mo - 1, d, hour, minute) - IST_OFFSET_MIN * 60_000)
}

function istParts(at: Date) {
  const shifted = new Date(at.getTime() + IST_OFFSET_MIN * 60_000)
  return {
    date: shifted.toISOString().slice(0, 10),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    weekday: shifted.getUTCDay(),
  }
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "Thursday 4 Dec, 5:00 pm" in IST. */
export function formatIst(at: Date): string {
  const p = istParts(at)
  const [, mo, d] = p.date.split('-').map(Number)
  const h12 = ((p.hour + 11) % 12) + 1
  const ampm = p.hour < 12 ? 'am' : 'pm'
  return `${WEEKDAYS[p.weekday]} ${d} ${MONTHS[mo - 1]}, ${h12}:${String(p.minute).padStart(2, '0')} ${ampm}`
}

/** A line for the system prompt so "tomorrow 5pm" resolves correctly. */
export function nowLineForPrompt(now: Date = new Date()): string {
  const p = istParts(now)
  return `Current date and time in India: ${WEEKDAYS[p.weekday]} ${p.date} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')} IST.`
}

/** Is a start time inside the booking rules (not past, 9:00–18:00 IST)? */
export function withinRules(start: Date, now: Date = new Date()): boolean {
  if (start.getTime() < now.getTime() + 30 * 60_000) return false // at least 30 min ahead
  const p = istParts(start)
  const startMin = p.hour * 60 + p.minute
  return startMin >= DAY_START_HOUR * 60 && startMin + DEMO_MINUTES <= DAY_END_HOUR * 60
}

export interface Busy {
  start: Date
  end: Date
}

function overlaps(start: Date, busy: Busy[]): boolean {
  const end = start.getTime() + DEMO_MINUTES * 60_000
  return busy.some((b) => start.getTime() < b.end.getTime() && end > b.start.getTime())
}

/** The next `count` free half-hour slots at or after `from`, within the rules. */
export function nextFreeSlots(from: Date, busy: Busy[], count = 3, now: Date = new Date()): Date[] {
  const out: Date[] = []
  // Walk half-hour boundaries for up to 7 days.
  let t = new Date(Math.ceil(from.getTime() / (30 * 60_000)) * 30 * 60_000)
  const limit = from.getTime() + 7 * 24 * 60 * 60_000
  while (out.length < count && t.getTime() < limit) {
    if (withinRules(t, now) && !overlaps(t, busy)) out.push(t)
    t = new Date(t.getTime() + 30 * 60_000)
  }
  return out
}

/**
 * Slots to offer when the asked-for time can't be booked: free slots on
 * the SAME day the customer picked, closest to the time they asked for
 * (someone who asked for "15th, 6 pm" wants 5:30 pm on the 15th, not the
 * next morning). Only when that day has nothing free does it walk forward.
 */
export function suggestSlots(requested: Date, busy: Busy[], count = 3, now: Date = new Date()): Date[] {
  const day = istParts(requested).date
  const dayStart = istToUtc(day, DAY_START_HOUR, 0)
  const sameDay: Date[] = []
  for (let t = dayStart.getTime(); t < dayStart.getTime() + 9 * 60 * 60_000; t += 30 * 60_000) {
    const slot = new Date(t)
    if (withinRules(slot, now) && !overlaps(slot, busy)) sameDay.push(slot)
  }
  if (sameDay.length > 0) {
    return sameDay
      .sort((a, b) => Math.abs(a.getTime() - requested.getTime()) - Math.abs(b.getTime() - requested.getTime()))
      .slice(0, count)
      .sort((a, b) => a.getTime() - b.getTime())
  }
  const from = requested.getTime() > now.getTime() ? requested : now
  return nextFreeSlots(from, busy, count, now)
}

// ── Google Calendar (REST; no SDK so the bundle stays small) ─────────────

interface CalendarEnv {
  clientId: string
  clientSecret: string
  refreshToken: string
  calendarId: string
}

/** Booking is allowed only for the account that owns the configured number. */
export async function bookingEnabledFor(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
  accountId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const owner = env.GOOGLE_CALENDAR_PHONE_NUMBER_ID
  if (!owner || !calendarEnv(env)) return false
  const { data } = await db
    .from('whatsapp_config')
    .select('phone_number_id')
    .eq('account_id', accountId)
    .maybeSingle()
  return data?.phone_number_id === owner
}

export function calendarEnv(env: NodeJS.ProcessEnv = process.env): CalendarEnv | null {
  const { GOOGLE_CALENDAR_CLIENT_ID, GOOGLE_CALENDAR_CLIENT_SECRET, GOOGLE_CALENDAR_REFRESH_TOKEN } = env
  if (!GOOGLE_CALENDAR_CLIENT_ID || !GOOGLE_CALENDAR_CLIENT_SECRET || !GOOGLE_CALENDAR_REFRESH_TOKEN) return null
  return {
    clientId: GOOGLE_CALENDAR_CLIENT_ID,
    clientSecret: GOOGLE_CALENDAR_CLIENT_SECRET,
    refreshToken: GOOGLE_CALENDAR_REFRESH_TOKEN,
    calendarId: env.GOOGLE_CALENDAR_ID || 'primary',
  }
}

async function accessToken(c: CalendarEnv): Promise<string> {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: c.clientId,
      client_secret: c.clientSecret,
      refresh_token: c.refreshToken,
      grant_type: 'refresh_token',
    }),
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`google token ${res.status}`)
  return ((await res.json()) as { access_token: string }).access_token
}

async function busyBetween(c: CalendarEnv, token: string, from: Date, to: Date): Promise<Busy[]> {
  const res = await fetch('https://www.googleapis.com/calendar/v3/freeBusy', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ timeMin: from.toISOString(), timeMax: to.toISOString(), items: [{ id: c.calendarId }] }),
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`google freeBusy ${res.status}`)
  const data = (await res.json()) as { calendars?: Record<string, { busy?: { start: string; end: string }[] }> }
  const busy = data.calendars?.[c.calendarId]?.busy ?? []
  return busy.map((b) => ({ start: new Date(b.start), end: new Date(b.end) }))
}

/**
 * Google sends no invite email to the calendar's OWNER for an event on
 * their own calendar, so a booking used to land silently. Email reminders
 * are the one email Google does send the owner, and the calendar scope
 * already covers them: one set to fire ~2 minutes after booking acts as
 * the "a demo was just booked" email, one an hour before, plus a popup.
 */
export function ownerReminders(start: Date, now: Date): { method: 'email' | 'popup'; minutes: number }[] {
  const untilStart = Math.floor((start.getTime() - now.getTime()) / 60_000)
  const asap = Math.min(Math.max(untilStart - 2, 0), 40_320) // Google caps reminders at 4 weeks
  const out: { method: 'email' | 'popup'; minutes: number }[] = [{ method: 'email', minutes: asap }]
  if (asap > 60) out.push({ method: 'email', minutes: 60 })
  out.push({ method: 'popup', minutes: 10 })
  return out
}

async function createMeetEvent(
  c: CalendarEnv,
  token: string,
  start: Date,
  title: string,
  description: string,
  now: Date,
): Promise<{ meetLink: string | null; htmlLink: string | null }> {
  const end = new Date(start.getTime() + DEMO_MINUTES * 60_000)
  const res = await fetch(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(c.calendarId)}/events?conferenceDataVersion=1`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        summary: title,
        description,
        start: { dateTime: start.toISOString(), timeZone: 'Asia/Kolkata' },
        end: { dateTime: end.toISOString(), timeZone: 'Asia/Kolkata' },
        conferenceData: {
          createRequest: {
            requestId: `fotolama-demo-${start.getTime()}-${Math.random().toString(36).slice(2, 8)}`,
            conferenceSolutionKey: { type: 'hangoutsMeet' },
          },
        },
        reminders: { useDefault: false, overrides: ownerReminders(start, now) },
      }),
      signal: AbortSignal.timeout(15_000),
    },
  )
  if (!res.ok) throw new Error(`google events.insert ${res.status}`)
  const ev = (await res.json()) as {
    hangoutLink?: string
    htmlLink?: string
    conferenceData?: { entryPoints?: { entryPointType: string; uri: string }[] }
  }
  const meet =
    ev.hangoutLink ?? ev.conferenceData?.entryPoints?.find((e) => e.entryPointType === 'video')?.uri ?? null
  return { meetLink: meet, htmlLink: ev.htmlLink ?? null }
}

export type BookingOutcome =
  | { kind: 'booked'; start: Date; meetLink: string | null; message: string }
  | { kind: 'alternatives'; message: string }
  | { kind: 'unavailable' } // calendar not configured or failed — caller hands off

/**
 * Try to book `req` for a customer. Returns the WhatsApp message to send.
 * Never throws: any calendar failure becomes `unavailable`, and the
 * caller falls back to a human handoff.
 */
export async function bookDemo(
  req: BookingRequest,
  who: { name: string | null; phone: string },
  opts: { env?: NodeJS.ProcessEnv; now?: Date } = {},
): Promise<BookingOutcome> {
  const c = calendarEnv(opts.env)
  if (!c) return { kind: 'unavailable' }
  const now = opts.now ?? new Date()
  const start = istToUtc(req.date, req.hour, req.minute)
  try {
    const token = await accessToken(c)
    const horizonEnd = new Date(Math.max(start.getTime(), now.getTime()) + 8 * 24 * 60 * 60_000)
    const busy = await busyBetween(c, token, now, horizonEnd)

    if (withinRules(start, now) && !overlaps(start, busy)) {
      const label = who.name ? `${who.name} (${who.phone})` : who.phone
      const { meetLink } = await createMeetEvent(
        c,
        token,
        start,
        `FotoLama demo: ${label}`,
        `Booked by the FotoLama WhatsApp assistant.\nCustomer: ${label}\nWhatsApp: https://wa.me/${who.phone.replace(/\D/g, '')}`,
        now,
      )
      const when = formatIst(start)
      const message = meetLink
        ? `Done, your demo is booked for ${when} (India time). Here's the Google Meet link: ${meetLink}`
        : `Done, your demo is booked for ${when} (India time). The team will share the call link shortly.`
      return { kind: 'booked', start, meetLink, message }
    }

    const slots = suggestSlots(start, busy, 3, now)
    if (slots.length === 0) return { kind: 'unavailable' }
    const list = slots.map(formatIst).join(', or ')
    const reason = withinRules(start, now)
      ? 'That slot is already taken.'
      : 'Demos run from 9 am, and the last one starts at 5:30 pm India time.'
    return { kind: 'alternatives', message: `${reason} I can do ${list}. Which one works for you?` }
  } catch (err) {
    console.error('[demo booking] calendar error:', err instanceof Error ? err.message : err)
    return { kind: 'unavailable' }
  }
}
