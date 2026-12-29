/**
 * Payment links from the auto-reply bot.
 *
 * When a customer agrees to book, the model ends its reply with
 *   [[PAYLINK {"name":"...","email":"...","start":"2026-12-25","nights":8,
 *              "adults":2,"children":0,"infants":1,"style":"comfort",
 *              "title":"Sri Lanka 8N/9D","total":180000}]]
 * and the server asks the business's own site to open a booking and a Razorpay
 * link for the advance. The site prices the trip from its own table: the model's
 * `total` is only a hint, so a customer cannot talk the bot into a lower price (MyTripLama: POST /api/bot/payment-link), then sends it.
 *
 * Only one account is wired today, by env:
 *   PAYLINK_ACCOUNT_ID   the wacrm account allowed to use it
 *   PAYLINK_API_URL      e.g. https://stagetrois.mytriplama.com/api/bot/payment-link
 *   PAYLINK_API_SECRET   shared with that site's BOT_API_SECRET
 * Any other account's model emitting the marker gets it stripped, never acted on.
 */

import { routeIn, routeText } from './plan-days'

const PAYLINK_PATTERN = /\[\[PAYLINK\s+(\{[\s\S]*?\})\s*\]\]/

export interface PayLinkRequest {
  name: string
  email: string
  start: string
  nights: number
  adults: number
  children: number
  infants: number
  style: 'comfort' | 'classic' | 'premium'
  title: string
  /** What the bot quoted. The site prices the trip itself and ignores this for money. */
  total: number
  /** The route as agreed in the chat, changes included, for the team. */
  plan: string
}

export interface PayLinkResult {
  bookingCode: string
  amountInr: number
  totalInr: number
  url: string
  reused: boolean
}

export function payLinkEnabledFor(accountId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.PAYLINK_ACCOUNT_ID &&
      env.PAYLINK_API_URL &&
      env.PAYLINK_API_SECRET &&
      env.PAYLINK_ACCOUNT_ID === accountId,
  )
}

/** Parse the marker; null when absent or not a usable request. */
export function parsePayLink(text: string): PayLinkRequest | null {
  const m = text.match(PAYLINK_PATTERN)
  if (!m) return null
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(m[1])
  } catch {
    return null
  }
  const num = (v: unknown, d = 0) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : d)
  const style = typeof raw.style === 'string' ? raw.style.toLowerCase() : undefined
  const req: PayLinkRequest = {
    name: String(raw.name ?? '').trim(),
    email: String(raw.email ?? '').trim(),
    start: String(raw.start ?? '').trim(),
    nights: num(raw.nights),
    adults: num(raw.adults),
    children: num(raw.children),
    infants: num(raw.infants),
    style: (style === 'comfort' || style === 'classic' || style === 'premium' ? style : '') as PayLinkRequest['style'],
    title: String(raw.title ?? '').trim(),
    total: num(raw.total),
    // The nights line says it all; day numbers were carried over from an older route.
    plan: String(raw.plan ?? '').replace(/\bdays?\s*\d+(?:\s*(?:-|to|and)\s*\d+)?\s*:?\s*/gi, '').trim().slice(0, 1500),
  }
  const ok =
    req.name.length >= 2 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(req.email) &&
    /^\d{4}-\d{2}-\d{2}$/.test(req.start) &&
    Number.isInteger(req.nights) && req.nights >= 1 &&
    Number.isInteger(req.adults) && req.adults >= 1 &&
    Number.isInteger(req.children) && req.children >= 0 &&
    Number.isInteger(req.infants) && req.infants >= 0 &&
    Boolean(req.style) &&
    req.title.length >= 3
  return ok ? req : null
}

/**
 * Has this trip length been in the chat? A link must never be the first the customer hears
 * of a longer, dearer trip. `said` are the messages before the reply that holds the marker.
 */
export function lengthWasTold(said: string[], nights: number): boolean {
  const told = new RegExp(`\\b(?:${nights}\\s*-?\\s*(?:n(?![a-z])|nights?|raat\\w*|रात)|${nights + 1}\\s*-?\\s*(?:d(?![a-z])|days?|din|दिन))`, 'i')
  return said.some((m) => told.test(m))
}

const indiaToday = (now: Date) => now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })

/** "25 dec" said on 29 December is next year's: worked out here, the model gets it wrong. */
export function tripYearLine(now = new Date()): string {
  const today = indiaToday(now)
  const year = Number(today.slice(0, 4))
  const day = new Date(`${today}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' })
  return `A travel date said without a year: a day and month after ${day} means ${year}, every other day and month means ${year + 1}. Never plan, price or book a date before today.`
}

/** The start moved to the next such date, when the marker holds one that has passed. */
export function withFutureStart(r: PayLinkRequest, now = new Date()): PayLinkRequest {
  const today = indiaToday(now)
  if (r.start > today) return r
  const next = `${today.slice(0, 4)}${r.start.slice(4)}`
  return { ...r, start: next > today ? next : `${Number(today.slice(0, 4)) + 1}${r.start.slice(4)}` }
}

/** Sent in place of the link when the length or the year is new to them. Their "yes" then brings the link. */
export function confirmTripText(r: PayLinkRequest, daysLeft?: number): string {
  const start = new Date(`${r.start}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
  return [
    'Before we send the payment link, please check the trip once:',
    [`- ${r.nights} nights / ${r.nights + 1} days, starting ${start}`, ...(routeIn(r.plan).length ? [`- ${routeText(routeIn(r.plan))}`] : []), ...(r.total > 0 ? [`- Total: approx Rs ${inr(r.total)}`] : [])].join('\n'),
    daysLeft !== undefined && [
      `Your trip starts in ${daysLeft} ${daysLeft === 1 ? 'day' : 'days'}, so please note:`,
      '- Visa: an approved Sri Lanka ETA is needed before you fly. We advise applying at least 7 days ahead, so please get it first and pay after that',
      '- Refund: once paid, nothing can be refunded this close to the trip, also if the visa does not come in time',
    ].join('\n'),
    daysLeft !== undefined ? 'Do all travellers have their ETA already, and shall we go ahead?' : 'Shall we go ahead with this?',
  ].filter(Boolean).join('\n\n')
}

/** What to ask instead of sending the link, when the length or the year is new to the customer. */
const FLIGHT_QUESTION = /what time is your flight home\?/i

/** What only a person can price or sort out: no link is made. */
export function needsPerson(r: PayLinkRequest): string | null {
  // Prices are per person in a shared room: one or three adults need a price from a person.
  if (r.adults % 2) return `odd number of adults (${r.adults})`
  // Hotels for fewer nights than are paid for.
  const route = routeIn(r.plan)
  if (route.length && route.reduce((a, x) => a + x.nights, 0) !== r.nights) return `the route ${routeText(route)} is not ${r.nights} nights`
  return null
}

export function confirmBeforeLink(r: PayLinkRequest, chat: { role: string; content: string }[], now = new Date()): string | null {
  const real = withFutureStart(r, now)
  const route = routeIn(r.plan)
  if (needsPerson(r)) return null
  const days = (Date.parse(real.start) - Date.parse(indiaToday(now))) / 86_400_000
  // So close to the trip nothing is refunded and the visa may not come in time: they must
  // have read that from us before they can pay.
  const warned = chat.some((m) => m.role === 'assistant' && /visa|ETA|वीज़?ा/i.test(m.content) && /refund|रिफंड/i.test(m.content))
  // "visa approved today for both": asked again, it reads as if nobody listened. The refund terms go with the link.
  const hasVisa = chat.some((m) => m.role === 'user' && /\b(?:visas?|ETAs?)\b[^.?\n]{0,25}\b(?:approved|aa ga\w*|mil ga\w*|ho ga\w*|received|done|ready)\b|\b(?:got|have|received)\b[^.?\n]{0,15}\b(?:visas?|ETAs?)\b/i.test(m.content)
    && !/\b(?:not|nahi+n?|when|if|kab|after|agar|will|baad)\b/i.test(m.content))
  const soon = days <= 14 && !warned && !hasVisa
  // They said yes to the last plan they saw: another route in the link is shown and asked first.
  const seen = chat.filter((m) => m.role === 'assistant').map((m) => routeIn(m.content)).filter((x) => x.length).pop()
  const same = !route.length || !seen || routeText(route).toLowerCase() === routeText(seen).toLowerCase()
  // The last night away from the airport works only for a late flight, and they never said when they fly.
  const last = route[route.length - 1]
  const flightTold = chat.some((m) => (m.role === 'user' && /\b\d{1,2}(?:[:.]\d\d)?\s*(?:am|pm|baje|hrs?)\b[^.\n]*|\b(?:evening|night|late|raat|shaam|morning|subah)\b[^.\n]{0,15}\bflight\b|\bflight\b[^.\n]{0,25}\b(?:evening|night|raat|shaam|morning|subah|\d{1,2})\b/i.test(m.content))
    || (m.role === 'assistant' && FLIGHT_QUESTION.test(m.content)))
  if (!soon && last && !flightTold && !/bentota|colombo|negombo|katunayake|kalutara|beruwala|wadduwa/i.test(last.place)) {
    return `Before we send the payment link, one question: what time is your flight home? The last night is in ${last.place}, a long drive from the airport, so it fits only a flight in the evening or at night. For an earlier flight we move the last night near the airport, at the same price.`
  }
  if (!soon && same && real === r && lengthWasTold(chat.map((m) => m.content), r.nights)) return null
  return confirmTripText(real, soon ? days : undefined)
}

export function stripPayLink(text: string): string {
  return text.replace(new RegExp(PAYLINK_PATTERN.source, 'g'), '').trim()
}

/** Ask the business's site for the link. Throws on any failure. */
export async function requestPayLink(
  req: PayLinkRequest,
  ctx: { phone: string; conversationId: string },
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<PayLinkResult> {
  const res = await fetchImpl(env.PAYLINK_API_URL!, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.PAYLINK_API_SECRET}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      customerName: req.name,
      customerEmail: req.email,
      customerPhone: ctx.phone,
      tripTitle: req.title,
      hotelStyle: req.style,
      travelStartDate: req.start,
      nights: req.nights,
      numAdults: req.adults,
      numChildren: req.children,
      numInfants: req.infants,
      totalInr: req.total > 0 ? req.total : undefined,
      itinerarySummary: req.plan || undefined,
      conversationRef: ctx.conversationId,
    }),
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) throw new Error(`payment link request failed: ${res.status} ${(await res.text()).slice(0, 200)}`)
  const j = (await res.json()) as PayLinkResult
  if (!j.url || !j.amountInr) throw new Error('payment link response missing url/amount')
  return j
}

function inr(n: number): string {
  return Math.round(n).toLocaleString('en-IN')
}

const dayName = (t: number) => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })

/** The line appended to the bot's message with the link. */
export function payLinkMessage(r: PayLinkResult, start?: string, now = new Date()): string {
  const days = start ? (Date.parse(start) - Date.parse(indiaToday(now))) / 86_400_000 : NaN
  // Under 45 days money is at risk the moment they pay: said with the link, whatever the chat covered.
  const terms = !(days < 45)
    ? Number.isNaN(days) ? 'is due before travel.' : `is due by ${dayName(Math.max(Date.parse(start!) - 45 * 86_400_000, Date.parse(indiaToday(now)) + 3 * 86_400_000))}.`
    : `is due within 3 days of booking.\n\nPlease note before you pay: your trip starts in ${days} ${days === 1 ? 'day' : 'days'}, so ${days <= 30 ? 'nothing can be refunded if you cancel' : 'if you cancel, 25% of the full trip price is deducted, and from 30 days before the trip nothing is refunded'}, also when a passport or visa is late. Pay only when every traveller has a passport valid for at least 6 months.`
  return (
    `To confirm your booking (${r.bookingCode}), please pay the booking amount of Rs ${inr(r.amountInr)} here:\n${r.url}\n` +
    `The balance of Rs ${inr(r.totalInr - r.amountInr)} ${terms}`
  )
}

/** Sent instead of the model's reply when the site cannot make the link; a person takes over. */
export const PAYLINK_FALLBACK_TEXT =
  'Thank you so much! Our travel expert will confirm the final details and share your secure payment link here shortly.'

/** Prompt lines teaching the model the marker. Only for an enabled account. */
export const PAYLINK_PROMPT =
  'Payment links are automatic. When the customer agrees to book and you know their full name and email (ask for both in one message if missing), and the destination, start date, nights, travellers, hotel style and trip total from this chat, end your message with ' +
  '[[PAYLINK {"name":"Full Name","email":"name@example.com","start":"YYYY-MM-DD","nights":8,"adults":2,"children":0,"infants":1,"style":"comfort","title":"Sri Lanka 8N/9D, Comfort","total":180000,"plan":"Kandy 2N, Yala 1N, Mirissa 2N, Bentota 3N; by train to Ella"}]] ' +
  'using the trip total you quoted (a plain number of rupees) and, in plan, the route night by night as finally agreed with any changes they asked for, without day numbers. The system creates the booking and adds the secure payment link for the advance to your message itself, so do not write any link, amount to pay or bank details yourself; just say you are sharing the payment link to confirm the booking. If the start date or year is unclear, ask first. When the nights, the dates or the price changed since they last said yes, first send the new nights and total and ask; the marker comes only after they agree to those. Never use the marker before you have shown them the route, night by night.'
