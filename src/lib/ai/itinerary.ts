/**
 * `/itinerary` on WhatsApp: a team member describes a trip, the bot asks for what is
 * missing, and an itinerary PDF comes back in the same chat to check and forward.
 *
 *   /itinerary Rahul, Sri Lanka 5N, from 12 Feb, 2 adults, 85000 pp      (a saved trip)
 *   /itinerary Neha, Bali ... Day 1: ... Day 2: ...                      (all typed)
 *   make day 3 Ella instead                                              (a change)
 *   /trips                                                               (saved trips)
 *
 * Who: contacts carrying the `Team` tag, set by hand in the CRM. Works both when they
 * message the business number and when someone types it on the business phone, in the
 * chat with a Team contact. (Meta refuses a number messaging itself, so the phone's
 * "message yourself" chat cannot work.)
 *
 * The model only SORTS the words into fields. What to ask, and whether a price may be
 * printed, is decided by the code below; the site (mytriplama /api/bot/itinerary) holds
 * the saved trips and draws the PDF. Each turn re-reads the chat from the last /itinerary
 * on. What the last PDF held is kept in memory by its link (`sentBodies`), so a change
 * starts from exactly that; after a restart it starts from the chat alone.
 */
import { supabaseAdmin } from './admin-client'
import { loadAiConfig } from './config'
import { generateRaw } from './generate'
import { logAiUsage } from './usage'
import { TEAM_TAG } from './audience'
import type { AiConfig } from './types'
import { checkRateLimit } from '@/lib/rate-limit'
import { engineSendMedia, engineSendText, engineShowTyping } from '@/lib/flows/meta-send'

/** Common misspellings included: it is typed on a phone. */
const COMMAND = /^\s*\/\s*(?:it[ie]n[a-z]*|trips?)\b/i
const TRIPS_COMMAND = /^\s*\/\s*trips?\b/i
/** A plain message counts as part of the request this long after its last activity. */
export const FOLLOW_UP_MS = 60 * 60_000
const DEBOUNCE_MS = 4_000

export interface SiteTrip {
  id: number
  title: string
  country: string
  nights: number
  draft: boolean
  hotelStyles: string[]
  hotelStyleNames: string[]
  days: { n: number; title: string; stay: string | null; text?: string | null; meals?: string }[]
  inclusions?: string[]
  exclusions?: string[]
}

export interface ThreadLine {
  who: 'team' | 'bot'
  text: string
  /** On the line of a PDF: what it was made from, when still known. */
  sent?: PdfBody
}

interface DayFields { title?: string | null; text?: string | null; meals?: string | null; stay?: string | null }

/** The request the site makes a PDF from. */
export interface PdfBody {
  tripId: number | null
  title: string | null
  destination: string | null
  customerName: string | null
  startDate: string | null
  nights: number | null
  adults: number | null
  children: number | null
  infants: number | null
  tier: string | null
  days: (DayFields & { saved?: number | null })[]
  hotels: { place?: string | null; name: string; nights?: number | null }[]
  price: { amount: number; per: 'person' | 'adult' | 'couple' | 'total' } | null
  inclusions: string[]
  exclusions: string[]
  notes: string | null
}

type Detail = 'date' | 'travellers' | 'price' | 'hotels' | 'name'

/** What the model hands back. Everything is optional: absent means "not said". */
export interface ParsedRequest {
  intent: 'make' | 'answer' | 'none'
  /** The reply to a question about the saved trips (intent "answer"). */
  answer: string | null
  /** TEAM wants the days, stops, meals or lists of a plan changed: `editPlan` does that. */
  planChange: boolean
  skip: boolean
  declined: Detail[]
  questions: string[]
  tripId: number | null
  title: string | null
  destination: string | null
  customerName: string | null
  startDate: string | null
  nights: number | null
  adults: number | null
  children: number | null
  infants: number | null
  tier: string | null
  /** Only the days of a plan TEAM typed. A saved trip leaves this empty. */
  days: (DayFields & { saved?: number | null })[]
  hotels: { place?: string | null; name: string; nights?: number | null }[]
  price: { amount: number; per: 'person' | 'adult' | 'couple' | 'total' } | null
  inclusions: string[]
  exclusions: string[]
  notes: string | null
}

interface SiteResult {
  url: string
  filename: string
  title: string
  nights: number
  days: number
  dates: string | null
  travellers: string | null
  customerName: string | null
  price: string | null
  hotels: string[]
  missing: string[]
  check?: string[]
}

// ---------------------------------------------------------------- site

/** Same account, secret and host as the payment link; only the last path part differs. */
export function itineraryApi(accountId: string, env: NodeJS.ProcessEnv = process.env): { url: string; secret: string } | null {
  if (!env.PAYLINK_ACCOUNT_ID || env.PAYLINK_ACCOUNT_ID !== accountId || !env.PAYLINK_API_SECRET) return null
  const url = env.ITINERARY_API_URL || env.PAYLINK_API_URL?.replace(/payment-link\/?$/, 'itinerary')
  return url && /itinerary\/?$/.test(url) ? { url, secret: env.PAYLINK_API_SECRET } : null
}

/** A refusal the team can act on ("There is no day plan to print."), as opposed to an outage. */
export class SiteRefusal extends Error {}

async function site<T>(api: { url: string; secret: string }, body?: unknown): Promise<T> {
  const res = await fetch(api.url, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${api.secret}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(45_000),
  })
  const j = (await res.json().catch(() => ({}))) as { detail?: string }
  if (res.status === 422 && j.detail) throw new SiteRefusal(j.detail)
  if (!res.ok) throw new Error(`itinerary site ${res.status}: ${j.detail ?? ''}`)
  return j as T
}

// ---------------------------------------------------------------- texts

export const USAGE_TEXT = [
  'Send the trip after the command, in any order.',
  '',
  '*A saved trip:*',
  '/itinerary Rahul, Sri Lanka 5N, from 12 Feb, 2 adults, 85000 pp',
  '',
  '*Your own plan:*',
  '/itinerary Neha, Bali, 12 Feb, 2 adults, 60000 pp',
  'Day 1: Airport pickup, Ubud',
  'Day 2: Rice terraces, swing',
  '',
  'I ask if something is missing. To change the PDF, just type the change.',
  '/trips shows the saved trips.',
].join('\n')

export function tripsText(trips: SiteTrip[]): string {
  const by = new Map<string, SiteTrip[]>()
  for (const t of trips.filter((x) => !/_copy\s*$/i.test(x.title))) by.set(t.country, [...(by.get(t.country) ?? []), t])
  const blocks = [...by].sort(([a], [b]) => a.localeCompare(b)).map(([country, list]) =>
    [`*${country}*`, ...list.map((t) => `${t.nights}N: ${routeOf(t) || shortTitle(t.title)}`)].join('\n'))
  return [...blocks, 'To use one: /itinerary <name>, <place> <nights>N, <start date>, <people>, <price>'].join('\n\n')
}

export function shortTitle(title: string): string {
  return title.replace(/[\s—–-]*\(?\s*\d+\s*N(?:ights?)?\s*[|/\s-]*\d+\s*D.*$/i, '').replace(/\s*\(\s*$/, '').replace(/\s*[—–]\s*/g, ', ').trim() || title
}

/** "Kandy 2N, Bentota 1N", or '' unless every night has a place. */
export function routeOf(t: SiteTrip): string {
  const stays = t.days.slice(0, t.nights).map((d) => d.stay)
  if (stays.length !== t.nights || stays.some((s) => !s)) return ''
  const out: { place: string; n: number }[] = []
  for (const s of stays as string[]) {
    const last = out[out.length - 1]
    if (last?.place === s) last.n++
    else out.push({ place: s, n: 1 })
  }
  return out.map((r) => `${r.place} ${r.n}N`).join(', ')
}

export function doneText(r: SiteResult, changed?: string | null): string {
  const check = r.check ?? []
  const facts = [
    changed && `Changed: ${changed.replace(/\.$/, '')}.`,
    [r.customerName, `${r.title} ${r.nights}N/${r.days}D`].filter(Boolean).join(': '),
    [r.dates, r.travellers].filter(Boolean).join(', '),
    r.price,
    r.hotels.length > 0 && `Hotels: ${r.hotels.join(', ')}`,
    r.missing.length > 0 && `Not in the PDF: ${r.missing.join(', ')}.`,
    check.length > 0 && `Please look: ${check.join('; ')}.`,
  ].filter(Boolean)
  return `${facts.join('\n')}\n\nPlease check it before you forward it. To change anything, just type it here.`
}

// ---------------------------------------------------------------- the model's part

/**
 * `open` is the saved trip TEAM asks about, shown in full. Without it the model sees titles only, which is all a plain request needs.
 */
export function itineraryPrompt(trips: SiteTrip[], today: string, open?: SiteTrip | null): string {
  const list = trips.map((t) =>
    `Trip ${t.id}: ${t.country}, "${t.title}", ${t.nights} nights${t.draft ? ', draft' : ''}, saved hotels: ${t.hotelStyles.join(' / ') || 'none'}\n` +
    t.days.map((d) => `  day ${d.n}: ${d.title}${d.stay ? ` [overnight ${d.stay}]` : ''}`).join('\n')).join('\n')
  return `You turn a travel team's WhatsApp messages into the fields of an itinerary PDF. The PDF goes to their customer. Today is ${today} (India).

You read a chat between TEAM (our staff) and BOT (you, earlier). Return the request as it stands after the LAST message: later messages change earlier ones, and everything not changed stays.

Reply with ONE JSON object and nothing else:
{"intent":"make","answer":null,"planChange":false,"skip":false,"declined":[],"questions":[],"tripId":null,"title":null,"destination":null,"customerName":null,"startDate":null,"nights":null,"adults":null,"children":null,"infants":null,"tier":null,"days":[],"hotels":[],"price":null,"inclusions":[],"exclusions":[],"notes":null}

intent: "answer" when the last message only asks something about the saved trips or their hotels, days or inclusions ("which Bhutan trips do we have?", "what is on day 3?"): put a short, plain answer in "answer", from the saved trips below only. "none" only when the last message does not concern the itinerary at all or asks for nothing (thanks, ok, small talk, a different subject). Otherwise "make".
planChange: true when TEAM wants something in the day plan or the lists other than it stands: a day, place, stop or meal added, removed, moved or replaced, or an inclusion or exclusion changed. Another step makes that change, so only report it here. A new date, price, name, hotel, traveller count or trip length alone is false.
skip: true when TEAM said to go ahead without the missing details ("skip", "make it", "baaki chhod do", "just send").
declined: which of "date","travellers","price","hotels","name" TEAM said to leave out or does not know yet ("no price", "dates not fixed").
questions: only for something unclear that would make the PDF wrong: two or more saved trips (not drafts) fit equally, details contradict each other, or a change could mean two things. One short, plain question each, naming the choices by route and nights, never by trip number. Do NOT ask here for a missing or past date, travellers, price, hotels or name; the system asks for those. Never ask about something already answered or skipped. Usually empty.

tripId: a saved trip, when TEAM names a place and gives no day plan of their own, and one trip matches the place and nights. If the place matches but the nights do not, use the closest trip, set nights to what TEAM asked for, and ask nothing about it. If TEAM typed their own day plan, tripId is null, unless they build on the saved one. Prefer a trip that is not a draft when both fit. If nothing saved matches and no plan was typed, leave tripId null and days empty.
destination: the place as TEAM calls it ("Bali", not "Indonesia"). title: only if TEAM gave one, else null.
startDate: YYYY-MM-DD. With no year, the next such date after today. With a year, exactly that date, even when it is past. "Next month", "Feb end" is not a date: leave null.
nights: as TEAM said ("5N", "6 days" means 5 nights), also when the saved trip has another length; else null.
customerName: as TEAM wrote it, "ji" included.
adults, children, infants: as said. "couple" or "honeymoon couple" is 2 adults. A plain count with no word of children ("3 log", "3 pax", "4 people") is that many adults. "family of 4" with no split: adults null and ask how many are children. Otherwise null.
tier: hotel class TEAM chose: "THREE_STAR" (3 star, comfort), "FOUR_STAR" (4 star, classic), "FIVE_STAR" (5 star, premium), "LUXURY"; else null.
days: only for a plan TEAM typed themselves, day by day, in order. [] for a saved trip, also when it is to be changed, and [] after a PDF of it was sent.
 For a typed plan: title is a short name for the day from their words; text is their words, one item per line starting with "- "; stay is the overnight town ("Ubud"), never a hotel name, if said or plain from the plan; meals like "Breakfast, dinner" if said.
hotels: [{"place":"Ubud","name":"Ubud Village Hotel","nights":2}] only hotels TEAM named.
price: {"amount":85000,"per":"person"}; per is "person" (pp), "adult" (when children pay a different price), "couple" or "total". Convert "85k" and "1.2 lakh" to rupees. If they gave no basis, use "total" when the amount is clearly for everyone, otherwise ask. Never add, multiply or convert prices.
inclusions, exclusions: only for a typed plan, what TEAM listed. [] for a saved trip.
notes: only something TEAM wants the customer to read that fits nowhere else, such as a separate child price. Else null.

After BOT sent a PDF, its line shows the fields it was made from. Copy every one the later messages do not change: name, dates, travellers, price, hotels, notes. If TEAM takes one out, leave it null and name it in declined; children taken out is 0.

Rules:
- Use only what TEAM wrote and the saved trips. Never add a sight, hotel, meal, price or promise of your own.
- Fix spelling and write clear, simple English, also when TEAM writes Hindi or Hinglish. Keep names of people, places and hotels.
- Our cost, margin, vendor names or rates, and remarks meant for the team are internal: put them in no field.
- No emoji and no long dashes.

Saved trips:
${list}${open ? `\n\n${fullTrip(open)}` : ''}`
}

function fullTrip(t: SiteTrip): string {
  const lines = (l?: string[]) => (l ?? []).map((x) => `- ${x}`).join('\n') || '(none)'
  return [
    `Full text of saved trip ${t.id}, the one TEAM asks about:`,
    ...t.days.map((d) => `Day ${d.n}: ${d.title}\nstay: ${d.stay ?? 'none'}; meals: ${d.meals || 'none'}\n${d.text ?? ''}`),
    `Included:\n${lines(t.inclusions)}`,
    `Not included:\n${lines(t.exclusions)}`,
  ].join('\n\n')
}

const DETAILS: Detail[] = ['date', 'travellers', 'price', 'hotels', 'name']

/** The model's JSON, made safe to use. Null when it is not JSON at all. */
export function parseModelRequest(raw: string): ParsedRequest | null {
  const from = raw.indexOf('{')
  const to = raw.lastIndexOf('}')
  if (from < 0 || to <= from) return null
  let j: Record<string, unknown>
  try {
    j = JSON.parse(raw.slice(from, to + 1))
  } catch {
    return null
  }
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const int = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null)
  const list = (v: unknown) => (Array.isArray(v) ? v : [])
  const strings = (v: unknown) => list(v).map(text).filter((x): x is string => Boolean(x))
  const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {})
  const price = obj(j.price)
  return {
    intent: j.intent === 'none' ? 'none' : j.intent === 'answer' && text(j.answer) ? 'answer' : 'make',
    answer: text(j.answer),
    planChange: j.planChange === true,
    skip: j.skip === true,
    declined: strings(j.declined).filter((d): d is Detail => DETAILS.includes(d as Detail)),
    questions: strings(j.questions).slice(0, 4),
    tripId: int(j.tripId) || null,
    title: text(j.title),
    destination: text(j.destination),
    customerName: text(j.customerName),
    startDate: text(j.startDate)?.match(/^\d{4}-\d{2}-\d{2}$/)?.[0] ?? null,
    nights: int(j.nights),
    adults: int(j.adults),
    children: int(j.children),
    infants: int(j.infants),
    tier: ['THREE_STAR', 'FOUR_STAR', 'FIVE_STAR', 'LUXURY'].find((t) => t === j.tier) ?? null,
    days: list(j.days).map(obj).map((d) => ({
      saved: int(d.saved) || null, title: text(d.title), text: text(d.text), meals: text(d.meals), stay: text(d.stay),
    })).filter((d) => d.saved || d.title || d.text),
    hotels: list(j.hotels).map(obj).flatMap((h) => {
      const name = text(h.name)
      return name ? [{ name, place: text(h.place), nights: int(h.nights) || null }] : []
    }),
    price: typeof price.amount === 'number' && price.amount > 0 && ['person', 'adult', 'couple', 'total'].includes(String(price.per))
      ? { amount: price.amount, per: price.per as 'person' | 'adult' | 'couple' | 'total' }
      : null,
    inclusions: strings(j.inclusions),
    exclusions: strings(j.exclusions),
    notes: text(j.notes),
  }
}

/** Every rupee amount written in the text: "85,000", "85k", "1.2 lakh". */
export function amountsIn(text: string): number[] {
  const unit: Record<string, number> = { k: 1e3, thousand: 1e3, hazar: 1e3, hazaar: 1e3, l: 1e5, lac: 1e5, lacs: 1e5, lakh: 1e5, lakhs: 1e5 }
  return [...text.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(k|thousand|hazaa?r|lakhs?|lacs?|l)?(?![a-z])/gi)].map((m) =>
    Math.round(Number(m[1].replace(/,/g, '')) * (m[2] ? unit[m[2].toLowerCase()] : 1)))
}

// ---------------------------------------------------------------- what to ask

/**
 * The questions to put to the team before a PDF is made, and whether "skip" is a valid
 * answer to them. Empty when there is enough.
 */
export function questionsFor(
  p: ParsedRequest,
  trips: SiteTrip[],
  teamText: string,
  today: string,
  /** Hotels and name were asked before, or a PDF is already out: do not nag. */
  asked = false,
): { questions: string[]; canSkip: boolean } {
  const trip = trips.find((t) => t.id === p.tripId) ?? null
  const optional = asked ? 0 : optionalDetails(p, trip).length
  if (!trip && p.days.length === 0) {
    const place = p.destination
    const same = place ? trips.filter((t) => t.country.toLowerCase() === place.toLowerCase()) : []
    return {
      canSkip: false,
      questions: [
        ...(p.questions.length > 0
          ? p.questions
          : [same.length > 0
              ? `Which ${place} trip: ${same.map((t) => `${t.nights}N ${shortTitle(t.title)}`).join(' or ')}? Or type your own day plan.`
              : place
                ? `There is no saved trip for ${place}. Please type the plan day by day (Day 1: ..., Day 2: ...).`
                : 'Which place, and how many nights? For a trip that is not saved, type the plan day by day.']),
        // Hotels depend on the trip, so they are asked once it is known.
        ...missingDetails(same.length > 0 ? { ...p, declined: [...p.declined, 'hotels'] } : p, null, asked),
      ],
    }
  }

  const which = trip && !asked && !p.skip ? whichTrip(p, trip, trips, teamText) : null
  if (which) {
    return { questions: [which, ...missingDetails({ ...p, tier: p.tier ?? 'any', declined: [...p.declined, 'hotels'] }, null, asked)], canSkip: false }
  }
  const q = p.skip ? [] : [...p.questions]
  const dayCount = p.days.length || trip?.days.length || 0
  const nights = p.nights ?? (p.days.length === 0 ? trip?.nights : undefined)
  if (nights !== undefined && nights !== null && dayCount !== nights + 1) {
    q.push(trip && p.days.length === 0 && p.nights !== null
      ? lengthQuestion(trip, nights, trips)
      : `The plan has ${dayCount} days, but ${nights} nights needs ${nights + 1} days. ${dayCount > nights + 1 ? 'Which is right?' : 'What happens on the other days?'}`)
  }
  // A length nobody was asked about is never settled by a "skip": 6N must not go out as 5N.
  if (p.skip) return { questions: asked ? [] : q, canSkip: true }
  if (p.startDate && p.startDate < today) {
    const said = new Date(`${p.startDate}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
    q.push(`${said} has already passed. What is the right start date?`)
  }
  if (p.price && !amountsIn(teamText).includes(p.price.amount)) q.push('What price should I print, and is it per person or total?')
  const details = missingDetails(p, trip, asked)
  // Hotels and name alone are not worth holding the PDF for; they ride along.
  const holds = q.length > 0 || details.length > optional
  return { questions: holds ? [...q, ...details] : [], canSkip: true }
}

/**
 * "sri lanka" with no nights, when saved trips there differ in length: ask, never pick. A
 * word of the trip's own name or a stop on it ("bhutan highlights") is choice enough.
 */
function whichTrip(p: ParsedRequest, trip: SiteTrip, trips: SiteTrip[], teamText: string): string | null {
  if (p.days.length > 0 || /\d\s*(?:n(?![a-z])|d(?![a-z])|nights?|days?|raat|din)/i.test(teamText)) return null
  const there = trips.filter((t) => t.country === trip.country && !/_copy\s*$/i.test(t.title))
  if (new Set(there.map((t) => t.nights)).size < 2) return null
  const said = teamText.toLowerCase()
  const own = [...shortTitle(trip.title).split(/[^A-Za-z]+/), ...trip.days.map((d) => d.stay ?? '')]
    .map((w) => w.toLowerCase()).filter((w) => w.length > 3 && !trip.country.toLowerCase().includes(w))
  if (own.some((w) => said.includes(w))) return null
  return `Which ${trip.country} trip: ${there.map((t) => `${t.nights}N (${routeOf(t) || shortTitle(t.title)})`).join(' or ')}?`
}

function lengthQuestion(trip: SiteTrip, nights: number, trips: SiteTrip[]): string {
  const saved = [...new Set(trips.filter((t) => t.country === trip.country).map((t) => t.nights))].sort((a, b) => a - b)
  const gap = Math.abs(nights - trip.nights)
  const what = nights > trip.nights
    ? gap === 1 ? 'What should the extra day be, and after which day?' : `What should the ${gap} extra days be?`
    : gap === 1 ? 'Which day should go?' : `Which ${gap} days should go?`
  return `You asked for ${nights}N, and the saved ${trip.country} ${saved.length > 1 ? 'trips are' : 'trip is'} ${saved.map((n) => `${n}N`).join(' and ')}. ` +
    `Starting from the ${trip.nights}N one: ${what} Or say ${saved.map((n) => `"keep ${n}N"`).join(' or ')}.`
}

function optionalDetails(p: ParsedRequest, trip: SiteTrip | null): string[] {
  const out: string[] = []
  if (p.hotels.length === 0 && (trip?.hotelStyles.length ?? 0) === 0 && !p.declined.includes('hotels')) out.push('Hotel names, if you want them in the PDF?')
  if (!p.customerName && !p.declined.includes('name')) out.push("Customer's name?")
  return out
}

function missingDetails(p: ParsedRequest, trip: SiteTrip | null, asked: boolean): string[] {
  const no = (d: Detail) => p.declined.includes(d)
  const out: string[] = []
  if (!p.startDate && !no('date')) out.push('Start date?')
  if (!p.adults && !no('travellers') && !p.questions.some((x) => /child|adult|people|travell?er/i.test(x))) out.push('How many adults and children?')
  if (!p.price && !no('price') && !p.questions.some((x) => /price|per person|total/i.test(x))) out.push('Price, per person or total?')
  if (p.hotels.length === 0 && !p.tier && (trip?.hotelStyles.length ?? 0) > 1 && !no('hotels')) out.push(`Which hotels: ${trip!.hotelStyleNames.join(' or ')}?`)
  return asked ? out : [...out, ...optionalDetails(p, trip)]
}

export function questionText(q: { questions: string[]; canSkip: boolean }): string {
  const many = q.questions.length > 1
  const lines = many ? q.questions.map((x, i) => `${i + 1}. ${x}`) : q.questions
  return [
    many ? 'Before I make the PDF, please tell me:' : 'One question before I make the PDF:',
    ...lines,
    ...(q.canSkip ? ['', many ? 'Reply in one message, or say "skip" to leave these out.' : 'Or say "skip" to go ahead without it.'] : []),
  ].join('\n')
}

// ---------------------------------------------------------------- one turn

/** How a PDF we sent looks in the transcript. */
export const PDF_SENT = '[sent the itinerary PDF]'

export type TurnResult =
  | { kind: 'none' }
  | { kind: 'text'; text: string }
  | { kind: 'pdf'; result: SiteResult; sent: PdfBody; changed: string | null }

export interface TurnDeps {
  ask: (systemPrompt: string, transcript: string) => Promise<string>
  trips: () => Promise<SiteTrip[]>
  make: (body: PdfBody) => Promise<SiteResult>
  now?: Date
}

type PlanDay = PdfBody['days'][number]

/** The plan as it stands now: the last PDF's, else the saved trip's. `shown` has every text filled in. */
interface Plan { raw: PlanDay[]; shown: DayFields[]; inclusions: string[]; exclusions: string[]; sent: boolean }

function planOf(trip: SiteTrip | null, base: PdfBody | null): Plan {
  const raw: PlanDay[] = base?.days.length ? base.days : (trip?.days ?? []).map((d) => ({ saved: d.n }))
  const shown = raw.map((d) => {
    const from = d.saved ? trip?.days.find((t) => t.n === d.saved) : undefined
    return { title: d.title ?? from?.title, text: d.text ?? from?.text, meals: d.meals ?? from?.meals, stay: d.stay ?? from?.stay }
  })
  return {
    raw, shown, sent: base !== null,
    inclusions: base?.inclusions.length ? base.inclusions : trip?.inclusions ?? [],
    exclusions: base?.exclusions.length ? base.exclusions : trip?.exclusions ?? [],
  }
}

/** The second, narrow call: it sees the whole plan in full and names only the days it touches. */
function editPrompt(plan: Plan): string {
  const lines = (l: string[]) => l.map((x) => `- ${x}`).join('\n') || '(none)'
  return `You edit the day plan of a customer's itinerary for a travel team. Below is the plan as it stands, then you read the chat between TEAM and BOT.
${plan.sent
    ? 'The chat has two parts. EARLIER is already in the plan and is only there to explain what is meant. NEW is what to do now: make every change to the plan that it asks for. "Swap back" or "undo" in NEW means reversing what EARLIER did.'
    : 'The plan is a saved trip, not changed yet. Make every change to it that TEAM asked for in the chat.'}

Reply with ONE JSON object and nothing else:
{"edit":[{"day":3,"title":"...","text":"...","meals":"Breakfast, dinner","stay":"Kandy"}],"add":[{"after":4,"title":"...","text":"...","meals":null,"stay":"..."}],"remove":[],"swap":[],"order":null,"inclusions":null,"exclusions":null,"changed":"day 3 without the boat ride, a free day added after day 4","question":null}

All day numbers are those of THE PLAN below, as it stands now. Days you do not name stay exactly as they are.
edit: the days with changes, each with its title, full text, meals and stay.
add: new days, each after a day of THE PLAN (0 for the start). Two after the same day go in the order you list them.
remove: day numbers, only when TEAM wants a whole day gone.
swap: pairs of days that change places, [[2,5]]. To swap back, name the same pair again.
order: only for another reshuffle: every day number of THE PLAN once, in the new order.
In a changed day, keep every line TEAM did not speak of, word for word, and take out everything about a stop that is removed, its description too. A new item is one line starting with "- ". An added meal goes in meals; keep the meals already there.
When a day's place is replaced, edit that day: write it from TEAM's words. Of the old text keep only the meals, the drive and the hotel check-in; every sight and stop goes, also those on the way. Then correct every other day that still names the old place as where the group starts or stays ("Nuwara Eliya to Bentota" becomes "Ella to Bentota"), and drop stops there that are in or near the old place.
inclusions, exclusions: the whole final list as an array of strings when TEAM changes it, else null. If something moves from one list to the other, correct both ("Visa & other charges" becomes "Other charges").
changed: what you changed here, under 20 words, else null.
question: one short question, only when TEAM clearly wants the plan changed and you cannot tell what to change. If one reading is plainly the likely one, make that change and say it in "changed". Else null.
Price, dates, names, traveller counts and hotels are handled elsewhere: if TEAM changes only those, leave every list empty and the rest null.
Never add a sight, hotel, meal, price or promise TEAM did not write. Simple English, no emoji, no long dashes. Our costs, margins and vendors are internal: leave them out.

THE PLAN
${plan.shown.map((d, i) => `Day ${i + 1}: ${d.title ?? ''}\nstay: ${d.stay || 'none'}; meals: ${d.meals || 'none'}\n${d.text ?? ''}`).join('\n\n')}

Included:
${lines(plan.inclusions)}

Not included:
${lines(plan.exclusions)}`
}

interface PlanEdit { days: PlanDay[] | null; inclusions: string[] | null; exclusions: string[] | null; changed: string | null; question: string | null }

/** Null when the reply cannot be used, so it is asked for again. */
export function parsePlanEdit(reply: string, plan: Pick<Plan, 'raw' | 'shown'>): PlanEdit | null {
  let j: Record<string, unknown>
  try {
    j = JSON.parse(reply.slice(reply.indexOf('{'), reply.lastIndexOf('}') + 1))
  } catch {
    return null
  }
  const text = (v: unknown) => (typeof v === 'string' && v.trim() && !/^(none|null)$/i.test(v.trim()) ? v.trim() : null)
  // Lists also come back as one text with a line per item.
  const list = (v: unknown) => (Array.isArray(v) ? v : typeof v === 'string' ? v.split('\n') : [])
    .map((x) => text(x)?.replace(/^[-•*]\s*/, '') ?? null).filter((x): x is string => Boolean(x))
  const items = (v: unknown) => (Array.isArray(v) ? v : []) as unknown[]
  const count = plan.raw.length
  const isDay = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= count
  const fieldsOf = (d: Record<string, unknown>) => ({ title: text(d.title), text: text(d.text), meals: text(d.meals), stay: text(d.stay) })

  const now = [...plan.raw]
  for (const item of items(j.edit)) {
    const d = (item ?? {}) as Record<string, unknown>
    if (!isDay(d.day)) return null
    const [old, raw, f] = [plan.shown[d.day - 1], plan.raw[d.day - 1], fieldsOf(d)]
    const next = { title: f.title ?? old.title, text: f.text ?? old.text, meals: f.meals ?? old.meals, stay: f.stay ?? old.stay }
    const same = (['title', 'text', 'meals', 'stay'] as const).every((k) => (next[k] ?? '') === (old[k] ?? ''))
    if (!same) now[d.day - 1] = { saved: raw.saved ?? null, ...next }
  }
  let order = plan.raw.map((_, i) => i + 1)
  if (Array.isArray(j.order) && j.order.length > 0) {
    // Every day once, or it is not an order: a day must never be lost by being left out.
    if (j.order.length !== count || !j.order.every(isDay) || new Set(j.order).size !== count) return null
    order = j.order
  }
  for (const pair of items(j.swap)) {
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(isDay)) return null
    order = order.map((n) => (n === pair[0] ? pair[1] : n === pair[1] ? pair[0] : n))
  }
  const removed = items(j.remove)
  if (!removed.every(isDay)) return null
  const added = new Map<number, PlanDay[]>()
  for (const item of items(j.add)) {
    const d = (item ?? {}) as Record<string, unknown>
    const f = fieldsOf(d)
    if (!(d.after === 0 || isDay(d.after)) || (!f.title && !f.text)) return null
    added.set(d.after, [...(added.get(d.after) ?? []), { saved: null, ...f }])
  }
  const all = [...(added.get(0) ?? []), ...order.flatMap((n) => [...(removed.includes(n) ? [] : [now[n - 1]]), ...(added.get(n) ?? [])])]
  const days = all.length === count && all.every((d, i) => d === plan.raw[i]) ? null : all
  const [inc, exc] = [list(j.inclusions), list(j.exclusions)]
  return { days, inclusions: inc.length ? inc : null, exclusions: exc.length ? exc : null, changed: text(j.changed), question: text(j.question) }
}

/** What differs from the last PDF, read off the two requests, so it can never claim more than was done. */
export function changesBetween(a: PdfBody, b: PdfBody, planNote: string | null): string[] {
  const differs = (...keys: (keyof PdfBody)[]) => keys.some((k) => JSON.stringify(a[k] ?? null) !== JSON.stringify(b[k] ?? null))
  const count = (n: number | null, one: string, many: string) => (n ? `${n} ${n === 1 ? one : many}` : null)
  const out: string[] = []
  if (differs('days', 'inclusions', 'exclusions')) out.push(planNote?.replace(/\.$/, '') || 'the day plan')
  if (differs('startDate')) {
    out.push(b.startDate
      ? `start date ${new Date(`${b.startDate}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })}`
      : 'travel dates removed')
  }
  if (differs('adults', 'children', 'infants')) {
    out.push([count(b.adults, 'adult', 'adults'), count(b.children, 'child', 'children'), count(b.infants, 'infant', 'infants')].filter(Boolean).join(', ') || 'travellers removed')
  }
  if (differs('price')) out.push(b.price ? `price ₹${b.price.amount.toLocaleString('en-IN')} ${b.price.per === 'total' ? 'total' : `per ${b.price.per}`}` : 'price removed')
  if (differs('customerName')) out.push(b.customerName ? `name ${b.customerName}` : 'name removed')
  if (differs('hotels', 'tier')) out.push(b.hotels.length ? `hotels ${b.hotels.map((x) => x.name).join(', ')}` : 'hotels')
  if (differs('title')) out.push('title')
  if (differs('notes')) out.push(b.notes ? 'the remark for the customer' : 'remark removed')
  return out
}

/** "9 jun" means the next one. A past year is kept (and asked about) only if TEAM typed it. */
export function nextSuchDate(date: string | null, teamText: string, today: string): string | null {
  if (!date || date >= today) return date
  const [y, rest] = [Number(date.slice(0, 4)), date.slice(4)]
  if (teamText.includes(String(y)) || new RegExp(`[/.-]${String(y).slice(2)}\\b`).test(teamText)) return date
  const next = `${today.slice(0, 4)}${rest}`
  return next >= today ? next : `${Number(today.slice(0, 4)) + 1}${rest}`
}

/** Reads the chat and decides: nothing to do, a question, or a PDF. No WhatsApp in here. */
export async function itineraryTurn(thread: ThreadLine[], deps: TurnDeps): Promise<TurnResult> {
  const today = (deps.now ?? new Date()).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  const trips = await deps.trips()
  const weekday = new Date(`${today}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' })
  const line = (l: ThreadLine) => `${l.who === 'team' ? 'TEAM' : 'BOT'}: ${l.text}`
  const transcript = thread.map((l) => `${line(l)}${l.sent ? ` made from ${JSON.stringify(l.sent, (_k, v) => v ?? undefined)}` : ''}`).join('\n\n')

  const json = async (system: string, user: string): Promise<string> => {
    const raw = await deps.ask(system, user)
    return parseModelRequest(raw) ? raw : deps.ask(system, `${user}\n\n(Reply with the JSON object only.)`)
  }
  const read = async (open?: SiteTrip): Promise<ParsedRequest> => {
    const p = parseModelRequest(await json(itineraryPrompt(trips, `${weekday} ${today}`, open), transcript))
    if (!p) throw new Error('the model returned no JSON')
    return p
  }
  const editPlan = async (trip: SiteTrip | null, base: PdfBody | null, nudge = ''): Promise<PlanEdit> => {
    const plan = planOf(trip, base)
    const cut = base ? thread.findLastIndex((l) => l.text === PDF_SENT) : -1
    // The line right after a PDF is our own summary of it: it belongs to the earlier part.
    const from = cut < 0 ? 0 : cut + 1 + (thread[cut + 1]?.who === 'bot' ? 1 : 0)
    const text = (l: ThreadLine[]) => l.map(line).join('\n\n')
    const chat = (cut < 0 ? text(thread) : `EARLIER\n${text(thread.slice(0, from))}\n\nNEW\n${text(thread.slice(from))}`) + nudge
    const e = parsePlanEdit(await deps.ask(editPrompt(plan), chat), plan)
      ?? parsePlanEdit(await deps.ask(editPrompt(plan), `${chat}\n\n(Reply with the JSON object only, days numbered 1 to ${plan.raw.length}, order null or with every day once.)`), plan)
    if (!e) throw new Error('the model returned no usable plan edit')
    return e
  }
  const tripById = (id: number | null) => trips.find((t) => t.id === id) ?? null
  const last = [...thread].reverse().find((l) => l.sent)?.sent ?? null
  // After a PDF any message may touch the plan, so both readings run at once: no added wait.
  const early = last ? editPlan(tripById(last.tripId), last).catch((err: unknown) => ({ err })) : null
  let parsed = await read()
  if (parsed.intent === 'answer') {
    // About one trip: read again with its full text in view.
    const about = trips.find((t) => t.id === parsed.tripId)
    if (about) {
      const again = await read(about)
      if (again.intent === 'answer') parsed = again
    }
    return { kind: 'text', text: parsed.answer! }
  }
  if (parsed.intent === 'none') return { kind: 'none' }

  const base = last && (parsed.tripId === null || parsed.tripId === last.tripId) ? last : null
  if (base) parsed.tripId = base.tripId
  const saved = tripById(parsed.tripId)
  // Days for a saved trip are a change to it, whatever the first reading made of them.
  if (saved && parsed.days.length > 0) parsed.planChange = true
  let edit: PlanEdit | null = null
  if (base) {
    const e = await early!
    if ('err' in e) throw e.err
    edit = e
    if ((parsed.planChange || e.changed) && !e.days && !e.inclusions && !e.exclusions && !e.question) {
      edit = await editPlan(saved, base, '\n\n(NEW does ask for a change to THE PLAN as it stands now. Make it, or ask your question.)')
    }
    parsed.days = edit.days ?? base.days
    parsed.inclusions = edit.inclusions ?? base.inclusions
    parsed.exclusions = edit.exclusions ?? base.exclusions
    if (edit.days && edit.days.length !== planOf(saved, base).raw.length) parsed.nights = edit.days.length - 1
    // Left out by the reading but not taken out by the team: it stays.
    const kept = (d: Detail) => !parsed.declined.includes(d)
    if (kept('date')) parsed.startDate ??= base.startDate
    if (kept('price')) parsed.price ??= base.price
    if (kept('name')) parsed.customerName ??= base.customerName
    if (kept('travellers')) {
      parsed.adults ??= base.adults
      parsed.children ??= base.children
      parsed.infants ??= base.infants
    }
    if (kept('hotels') && parsed.hotels.length === 0) parsed.hotels = base.hotels
    parsed.tier ??= base.tier
    parsed.title ??= base.title
    parsed.destination = base.destination
  } else if (saved && parsed.planChange) {
    edit = await editPlan(saved, null)
    parsed.days = edit.days ?? []
    parsed.inclusions = edit.inclusions ?? []
    parsed.exclusions = edit.exclusions ?? []
    if (edit.question && !edit.days) parsed.questions = [edit.question]
  }

  const teamText = thread.filter((l) => l.who === 'team').map((l) => l.text).join('\n')
  if (parsed.nights === null && parsed.days.length === 0 && !base) {
    const said = new Set([...teamText.matchAll(/\b(\d{1,2})\s*(?:nights?\b|n(?![a-z]))/gi)].map((m) => Number(m[1])))
    if (said.size === 1) parsed.nights = [...said][0]
  }
  // "keep 8N" is the answer our own length question offers: taken literally, never re-read.
  const keep = Number(/\bkeep\s+(?:the\s+)?(\d{1,2})\s*n/i.exec(thread[thread.length - 1].text)?.[1])
  if (keep && !base) {
    const now = tripById(parsed.tripId)
    const fits = now?.nights === keep ? now : trips.find((t) => t.nights === keep && t.country === now?.country)
    if (fits) Object.assign(parsed, { tripId: fits.id, nights: keep, days: [], questions: [] })
  }
  parsed.startDate = nextSuchDate(parsed.startDate, teamText, today)
  // A PDF is out: what it lacks was skipped or named under it. A change is not the time to ask again.
  if (thread.some((l) => l.text === PDF_SENT)) parsed.declined = DETAILS
  const asked = thread.some((l) => l.who === 'bot' && (l.text.startsWith(PDF_SENT) || /Hotel names|Customer's name/.test(l.text)))
  const q = questionsFor(parsed, trips, teamText, today, asked)
  if (q.questions.length > 0) return { kind: 'text', text: questionText(q) }

  const trip = trips.find((t) => t.id === parsed.tripId) ?? null
  const dayCount = parsed.days.length || trip?.days.length || 0
  const priceTyped = parsed.price && amountsIn(teamText).includes(parsed.price.amount)
  try {
    const body: PdfBody = {
      tripId: trip?.id ?? null,
      title: parsed.title, destination: parsed.destination ?? trip?.country ?? null, customerName: parsed.customerName,
      startDate: parsed.startDate && parsed.startDate >= today ? parsed.startDate : null,
      // After a "skip" the days win over a nights figure that does not fit them.
      nights: dayCount > 0 ? dayCount - 1 : null,
      adults: parsed.adults, children: parsed.children, infants: parsed.infants, tier: parsed.tier,
      days: parsed.days, hotels: parsed.hotels, price: priceTyped ? parsed.price : null,
      inclusions: parsed.inclusions, exclusions: parsed.exclusions, notes: parsed.notes,
    }
    const changes = base ? changesBetween(base, body, edit?.changed ?? null) : []
    if (base && changes.length === 0) {
      return { kind: 'text', text: edit?.question ?? 'I did not find anything to change in the PDF. Please say it with the day, for example: "day 3: remove the boat ride".' }
    }
    const result = await deps.make(body)
    return { kind: 'pdf', result, sent: body, changed: changes.join('; ') || null }
  } catch (err) {
    if (err instanceof SiteRefusal) return { kind: 'text', text: `I could not make the PDF: ${err.message}` }
    throw err
  }
}

// ---------------------------------------------------------------- WhatsApp

/** What each PDF was made from, by link. In memory only: one process, and a restart is harmless. */
const sentBodies = new Map<string, PdfBody>()
const MAX_SENT = 200

function remember(url: string, body: PdfBody): void {
  sentBodies.set(url, body)
  if (sentBodies.size > MAX_SENT) sentBodies.delete(sentBodies.keys().next().value!)
}

interface Row {
  message_id: string | null
  sender_type: string
  content_type: string
  content_text: string | null
  media_url: string | null
  created_at: string
}

/** The chat from the last /itinerary on, oldest first. Null when none is recent. `rows` is newest first. */
export function threadFrom(rows: Row[], now: Date): ThreadLine[] | null {
  const at = rows.findIndex((r) => r.sender_type !== 'bot' && COMMAND.test(r.content_text ?? '') && !TRIPS_COMMAND.test(r.content_text ?? ''))
  if (at < 0) return null
  const lines = rows.slice(0, at + 1)
  // Newest first, and [0] is the message being handled: the one before it says how fresh this is.
  const previous = lines[1] ?? lines[0]
  if (now.getTime() - Date.parse(previous.created_at) > FOLLOW_UP_MS) return null
  return lines.reverse().flatMap((r): ThreadLine[] => {
    if (r.sender_type === 'bot') {
      return r.content_type === 'document'
        ? [{ who: 'bot', text: PDF_SENT, sent: sentBodies.get(r.media_url ?? '') }]
        : [{ who: 'bot', text: r.content_text ?? '' }]
    }
    return r.content_type === 'text' && r.content_text ? [{ who: 'team', text: r.content_text }] : []
  })
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function isTeam(db: any, accountId: string, contactId: string): Promise<boolean> {
  const { data: tag } = await db.from('tags').select('id').eq('account_id', accountId).eq('name', TEAM_TAG).maybeSingle()
  if (!tag) return false
  const { data } = await db.from('contact_tags').select('tag_id').eq('contact_id', contactId).eq('tag_id', tag.id).limit(1)
  return Array.isArray(data) && data.length > 0
}

export interface TeamMessage {
  accountId: string
  configOwnerUserId: string
  contactId: string
  conversationId: string
  messageId: string
  text: string
  /** True when it came TO the business number (so it can show "typing"). */
  inbound?: boolean
  /** Test seam. */
  debounceMs?: number
}

export function askModel(config: AiConfig, onUsage?: (r: Awaited<ReturnType<typeof generateRaw>>) => void): TurnDeps['ask'] {
  return async (systemPrompt, transcript) => {
    const r = await generateRaw({
      config, systemPrompt, messages: [{ role: 'user', content: transcript }], maxTokens: 12_000, timeoutMs: 90_000,
    })
    onUsage?.(r)
    return r.text
  }
}

/** Returns true when the message was a team itinerary message and is dealt with. Never throws. */
export async function handleTeamItinerary(m: TeamMessage): Promise<boolean> {
  const api = itineraryApi(m.accountId)
  if (!api) return false
  const command = COMMAND.test(m.text)
  let ours = command
  const say = (text: string) => engineSendText({
    accountId: m.accountId, userId: m.configOwnerUserId, conversationId: m.conversationId, contactId: m.contactId, text, aiGenerated: true,
  })
  try {
    const db = supabaseAdmin()
    if (!(await isTeam(db, m.accountId, m.contactId))) return false
    if (TRIPS_COMMAND.test(m.text)) {
      await say(tripsText((await site<{ trips: SiteTrip[] }>(api)).trips))
      return true
    }
    if (command && !m.text.replace(COMMAND, '').trim()) {
      await say(USAGE_TEXT)
      return true
    }

    const load = async (): Promise<Row[]> => {
      const { data, error } = await db
        .from('messages')
        .select('message_id, sender_type, content_type, content_text, media_url, created_at')
        .eq('conversation_id', m.conversationId)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(60)
      if (error) throw new Error(`could not read the chat: ${error.message}`)
      return (data ?? []) as Row[]
    }
    if (!command && !threadFrom(await load(), new Date())) return false

    // People send the command and the day plan as two messages: the last one answers both.
    await new Promise((r) => setTimeout(r, m.debounceMs ?? DEBOUNCE_MS))
    const rows = await load()
    const newest = rows.find((r) => r.sender_type !== 'bot' && r.content_type === 'text')
    if (newest && newest.message_id !== m.messageId) return true
    const thread = threadFrom(rows, new Date())
    if (!thread) return false
    ours = true

    if (!checkRateLimit(`itinerary:${m.conversationId}`, { limit: 10, windowMs: 60_000 }).success) return true
    const config = await loadAiConfig(db, m.accountId)
    if (!config) {
      await say('The AI is switched off in the CRM settings, so I cannot read this.')
      return true
    }
    if (m.inbound) void engineShowTyping({ accountId: m.accountId, messageId: m.messageId })

    const turn = await itineraryTurn(thread, {
      ask: askModel(config, (r) => void logAiUsage(db, {
        accountId: m.accountId, conversationId: m.conversationId, mode: 'draft', provider: r.provider, model: r.model, usage: r.usage,
      })),
      trips: async () => (await site<{ trips: SiteTrip[] }>(api)).trips,
      make: (body) => site<SiteResult>(api, body),
    })
    if (turn.kind === 'none') {
      if (command) await say(USAGE_TEXT)
      return command
    }
    if (turn.kind === 'text') {
      await say(turn.text)
      return true
    }
    remember(turn.result.url, turn.sent)
    // No caption: it would travel to the customer when the PDF is forwarded.
    await engineSendMedia({
      accountId: m.accountId, userId: m.configOwnerUserId, conversationId: m.conversationId, contactId: m.contactId,
      kind: 'document', link: turn.result.url, filename: turn.result.filename,
    })
    await say(doneText(turn.result, turn.changed))
    return true
  } catch (err) {
    console.error('[itinerary] failed:', err)
    if (!ours) return false
    await say('Sorry, I could not make the PDF just now. Please send your last message again in a minute.').catch(() => {})
    return true
  }
}
