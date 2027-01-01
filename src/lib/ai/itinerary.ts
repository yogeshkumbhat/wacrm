/**
 * `/itinerary` on WhatsApp: a team member describes a trip, the bot shows a draft in the
 * chat, takes changes, and on "ok" sends the itinerary PDF to forward to the customer.
 *
 *   /itinerary Rahul, Sri Lanka 6N, from 12 Feb, 2 adults, 85000 pp      (planned from our knowledge base)
 *   /itinerary saved Sri Lanka 5N ...                                    (a trip saved on the site)
 *   /itinerary Neha, Bali ... Day 1: ... Day 2: ...                      (all typed)
 *   make day 3 Ella instead / ok                                         (a change / the PDF)
 *   /trips                                                               (saved trips)
 *
 * Who: contacts carrying the `Team` tag, set by hand in the CRM. Works both when they
 * message the business number and when someone types it on the business phone, in the
 * chat with a Team contact. (Meta refuses a number messaging itself, so the phone's
 * "message yourself" chat cannot work.)
 *
 * The model sorts the words into fields and, where we have a knowledge base for the place,
 * writes the days from it (./itinerary-plan.ts). What to ask, the hotels and the printed
 * price are decided by code; the site (mytriplama /api/bot/itinerary) holds the saved trips
 * and draws the PDF. Each turn re-reads the chat from the last /itinerary on. What the last
 * draft or PDF held is kept in memory (`sentBodies`), so "ok" prints exactly what was shown;
 * after a restart a new draft is shown first, never an unseen PDF.
 *
 * Where we have cost rates (./itinerary-cost.ts) TEAM types only their margin, or nothing: the
 * cost is worked out here. Elsewhere, or with the word "cost", the amount TEAM types is our cost.
 * ITINERARY_MARGIN_PP (server .env) is the usual margin per person. "final price" is printed as
 * typed. Cost and margin are only ever in the note to TEAM.
 */
import { costRates, costTier, estimateCost, starsOf, TIERS, type CostRates, type Tier } from './itinerary-cost'
import { extrasPrompt, namesHeads, notOnRequest, onlyThatExtra, parseExtras, speaksOf, withoutTwins, wordsShared, type Extra, type KidsPrice } from './itinerary-extras'
import { supabaseAdmin } from './admin-client'
import { loadAiConfig } from './config'
import { generateRaw } from './generate'
import { logAiUsage } from './usage'
import { TEAM_TAG } from './audience'
import type { AiConfig } from './types'
import {
  hotelNames, hotelsIn, knowledgeFor, loadPlaceKnowledge, parsePlan, pickHotels, planningText, planPrompt, repeatedSights, samePlace, stopsOf, withMargin, withoutTeamRemarks,
  type Knowledge, type Price, type TripPlan, keepDescriptions, keyWords, noLongerExtra } from './itinerary-plan'
import { hearVoice, voiceAllowed } from './voice-note'
import { billOf, grandTotal, inIndia, onlyTaxes, taxSaid, type Bill, type TaxState } from './itinerary-bill'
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
  /** On the line of a PDF or a draft: what it was made from, when still known. */
  sent?: Work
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
  /** The whole group's price and the taxes on it. Only on what goes to the site. */
  bill?: Bill | null
}

/** What the client wants to pay, or null when TEAM only asks how to make it cheaper. */
interface Budget { amount: number | null; per: 'person' | 'couple' | 'total' }

/**
 * A PDF in the making. `hotels` are only those TEAM named (ours are looked up when it is
 * shown), and `price` is the amount TEAM typed, before the margin.
 */
export interface Work extends PdfBody {
  finalPrice?: boolean
  /** `price` (and a child's) is our own estimate, worked out again whenever the trip changes. */
  estimated?: boolean
  /** TEAM wants no price in the PDF. */
  noPrice?: boolean
  /** TEAM said the price holds this tax, or that it is not charged. */
  gst?: TaxState
  tcs?: TaxState
  /** What one child costs, when TEAM gave it apart. The margin is added to it too. 0 is free. */
  childPrice?: number | null
  /** Taken off the price in the PDF, in the price's own basis when `per` is null. */
  discount?: Discount | null
  /** Adults who travel but pay nothing, such as a group leader. */
  freeKids?: number | null
  /** Children with different prices. Then `childPrice` is null. */
  kids?: KidsPrice[] | null
  extras?: Extra[] | null
  free?: number | null
  /** Margin per person TEAM typed for this trip, instead of the usual one. */
  margin?: number | null
  /** What is wrong with the day plan as TEAM wanted it. Said again until the days change. */
  warning?: string | null
  /** TEAM wants no hotels in the PDF. */
  noHotels?: boolean
  /** How the price is to be printed, when not in the basis it was typed in. */
  showPer?: ShowPer | null
}

type ShowPer = 'person' | 'couple' | 'total'

/** `one`: for one of the travellers only. */
/** `percent`: TEAM gave a percent, and `amount` is what that comes to on the price shown. */
/** `child`: the children's price goes down by it too. */
interface Discount { percent?: number; child?: boolean; /** Of the children's price alone. */ childOnly?: boolean; /** "bachcho ko 1000 1000": once for each child. */ times?: number; amount: number; per: 'person' | 'couple' | 'total' | 'one' | null }

type Detail = 'date' | 'travellers' | 'price' | 'hotels' | 'name'

/** What the model hands back. Everything is optional: absent means "not said". */
export interface ParsedRequest {
  intent: 'make' | 'answer' | 'none'
  /** The reply to a question about the saved trips (intent "answer"). */
  answer: string | null
  /** TEAM wants the days, stops, meals or lists of a plan changed: `editPlan` does that. */
  planChange: boolean
  /** TEAM wants another plan altogether, not an edit. */
  replan: boolean
  /** TEAM wants the PDF made now. */
  approve: boolean
  /** TEAM asks for the trip saved on the site. */
  saved: boolean
  finalPrice: boolean
  childPrice: number | null
  /** TEAM took an earlier discount back. */
  noDiscount?: boolean
  free: number | null
  freeKids?: number | null
  extras?: Extra[] | null
  margin: number | null
  /** The margin is for the whole group, not per person. */
  marginTotal?: boolean
  budget?: Budget | null
  discount: Discount | null
  showPer: ShowPer | null
  /** Wishes of the last message that fit no field and are not about the plan. */
  unhandled: string | null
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
  '*I plan it (places we have a knowledge base for):*',
  '/itinerary Rahul, Sri Lanka 6N, from 12 Feb, 2 adults, 4 star, margin 6000 pp',
  '',
  '*A saved trip:*',
  '/itinerary saved Sri Lanka 5N, Rahul, 12 Feb, 2 adults, 4 star, margin 6000 pp',
  '',
  '*Your own plan:*',
  '/itinerary Neha, Bali, 12 Feb, 2 adults, 60000 pp',
  'Day 1: Airport pickup, Ubud',
  'Day 2: Rice terraces, swing',
  '',
  'You get a draft first. Type any change ("swap day 2 and 3", "add Ella"), or *ok* for the PDF.',
  '*Price:* for Sri Lanka I work out the cost, you type only your margin ("margin 6000 pp"). Nothing typed: the usual margin.',
  'If you have the real cost, type "cost 61000 pp" and I add the margin. To print an amount as it is, say "final price 90000".',
  'Client has a budget? Type "client is asking for 50000 pp, what can be done?"',
  '/trips shows the saved trips.',
].join('\n')

export function tripsText(trips: SiteTrip[]): string {
  const by = new Map<string, SiteTrip[]>()
  for (const t of trips.filter((x) => !/_copy\s*$/i.test(x.title))) by.set(t.country, [...(by.get(t.country) ?? []), t])
  const blocks = [...by].sort(([a], [b]) => a.localeCompare(b)).map(([country, list]) =>
    [`*${country}*`, ...list.map((t) => `${t.nights}N: ${routeOf(t) || shortTitle(t.title)}`)].join('\n'))
  return [...blocks, 'To use one: /itinerary saved <place> <nights>N, <name>, <start date>, <people>, <price>'].join('\n\n')
}

export function shortTitle(title: string): string {
  return title.replace(/[\s\u2014\u2013-]*\(?\s*\d+\s*N(?:ights?)?\s*[|/\s-]*\d+\s*D.*$/i, '').replace(/\s*\(\s*$/, '').replace(/\s*[\u2014\u2013]\s*/g, ', ').replace(/[\s,]+$/, '').trim() || title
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

export function doneText(r: SiteResult, changed?: string | null, childPrice?: string | null, look: string[] = []): string {
  const check = [...(r.check ?? []), ...look]
  const facts = [
    changed && `Changed: ${changed.replace(/\.$/, '')}.`,
    [r.customerName, `${r.title} ${r.nights}N/${r.days}D`].filter(Boolean).join(': '),
    [r.dates, r.travellers].filter(Boolean).join(', '),
    r.price,
    childPrice,
    r.hotels.length > 0 && `Hotels: ${r.hotels.join(', ')}`,
    r.missing.length > 0 && `Not in the PDF: ${r.missing.join(', ')}.`,
    check.length > 0 && `Please look: ${check.join('; ')}.`,
  ].filter(Boolean)
  return `${facts.join('\n')}\n\nThe PDF is ready to forward. To change anything, just type it here.`
}

// ---------------------------------------------------------------- the model's part

/**
 * `open` is the full text of what TEAM asks about. Without it the model sees titles only,
 * which is all a plain request needs. `planned` are the places we plan ourselves.
 */
export function itineraryPrompt(trips: SiteTrip[], today: string, open = '', planned: string[] = []): string {
  const list = trips.map((t) =>
    `Trip ${t.id}: ${t.country}, "${t.title}", ${t.nights} nights${t.draft ? ', draft' : ''}, saved hotels: ${t.hotelStyles.join(' / ') || 'none'}\n` +
    t.days.map((d) => `  day ${d.n}: ${d.title}${d.stay ? ` [overnight ${d.stay}]` : ''}`).join('\n')).join('\n')
  return `You turn a travel team's WhatsApp messages into the fields of an itinerary PDF. The PDF goes to their customer. Today is ${today} (India).

You read a chat between TEAM (our staff) and BOT (you, earlier). Return the request as it stands after the LAST message: later messages change earlier ones, and everything not changed stays.

Reply with ONE JSON object and nothing else:
{"intent":"make","answer":null,"planChange":false,"replan":false,"approve":false,"saved":false,"finalPrice":false,"childPrice":null,"free":null,"freeKids":null,"extras":null,"margin":null,"marginPer":"person","budget":null,"discount":null,"showPer":null,"unhandled":null,"skip":false,"declined":[],"questions":[],"tripId":null,"title":null,"destination":null,"customerName":null,"startDate":null,"nights":null,"adults":null,"children":null,"infants":null,"tier":null,"days":[],"hotels":[],"price":null,"inclusions":[],"exclusions":[],"notes":null}

intent: "answer" when the last message only asks something about the saved trips or their hotels, days or inclusions, or about the places, drives and facts of a trip ("which Bhutan trips do we have?", "what is on day 3?", "which hotels do we use in Ella?", "how long is Kandy to Sigiriya, can it be done in a day?"): put a short, plain answer in "answer", from what is given below or the draft in the chat only; if it is not there, say you do not have it. "[sent the itinerary PDF]" in the chat means that PDF went out. When TEAM asks what became of something they wanted and it was not done ("discount ka kya hua?"), that is "make": do it now. "none" only when the last message does not concern the itinerary at all or asks for nothing (thanks, ok, small talk, a different subject). Otherwise "make".
planChange: true when TEAM wants something in the day plan or the lists other than it stands: a day, place, stop or meal added, removed, moved or replaced, or an inclusion or exclusion changed. Another step makes that change, so only report it here. A new date, price, name, hotel, hotel class, traveller count or trip length alone is false.
replan: true only when BOT already showed a draft and TEAM wants a different plan altogether ("another option", "start again", "other route").
approve: true when BOT already showed a draft and TEAM wants the PDF now ("ok", "make the pdf", "final hai, bhej do"), also together with a change ("price 90k, then send pdf").
saved: true when TEAM asks for the saved, ready or website trip, or names one by its title.
skip: true when TEAM said to go ahead without the missing details ("skip", "make it", "baaki chhod do", "just send").
declined: which of "date","travellers","price","hotels","name" TEAM said to leave out or does not know yet ("no price", "dates not fixed").
questions: only for something unclear that would make the PDF wrong: two or more saved trips (not drafts) fit equally, details contradict each other, or a change could mean two things. One short, plain question each, naming the choices by route and nights, never by trip number. Do NOT ask here for a missing or past date, travellers, price, hotels, hotel class or name; the system asks for those. Days and nights that do not fit each other ("6 days 7 nights") are a contradiction: ask which. Never ask about something already answered or skipped, and once BOT sent a draft never about a change of days or stops: another step makes it. Usually empty.

tripId: a saved trip, when TEAM names a place and gives no day plan of their own, and one trip matches the place and nights. If the place matches but the nights do not, use the closest trip, set nights to what TEAM asked for, and ask nothing about it. If TEAM typed their own day plan, tripId is null, unless they build on the saved one. Prefer a trip that is not a draft when both fit. If nothing saved matches and no plan was typed, leave tripId null and days empty.
${planned.length ? `For ${planned.join(', ')} we plan the days ourselves for any length: when TEAM asks for a trip there without a plan of their own and without asking for a saved one, tripId is null, days is [], and you ask nothing about the length or which trip. This also holds for a trip to one of its towns. Set destination to that country.\n` : ''}destination: the place as TEAM calls it ("Bali", not "Indonesia"). title: only if TEAM gave one, else null.
startDate: YYYY-MM-DD. With no year, the next such date after today. With a year, exactly that date, even when it is past. "Next month", "Feb end" is not a date: leave null.
nights: as TEAM said ("5N", "6 days" means 5 nights), also when the saved trip has another length; else null.
customerName: as TEAM wrote it, "ji" included.
adults, children, infants: as said. "couple" or "honeymoon couple" is 2 adults. A plain count with no word of children ("3 log", "3 pax", "4 people") is that many adults. A traveller named besides the count ("2 adults 2 kids, dadi 71 yrs"): keep the count as typed and ask nothing, the system asks. A name "and friends" with a count ("Nikhil n friends 5 boys") is that count in all. "family of 4" with no split: adults null and ask how many are children. Otherwise null.
tier: hotel class TEAM chose: "THREE_STAR" (3 star, comfort), "FOUR_STAR" (4 star, classic), "FIVE_STAR" (5 star, premium), "LUXURY"; else null.
days: only for a plan TEAM typed themselves, day by day, in order. [] for a saved trip, also when it is to be changed, and [] after a PDF of it was sent.
 For a typed plan: title is a short name for the day from their words; text is their words, one item per line starting with "- "; stay is the overnight town ("Ubud"), never a hotel name, if said or plain from the plan; meals like "Breakfast, dinner" if said; "breakfast only" or "daily breakfast" for the trip is "Breakfast" on every day from day 2. stay is null on the day they fly home.
hotels: [{"place":"Ubud","name":"Ubud Village Hotel","nights":2}] only hotels TEAM named.
price: {"amount":85000,"per":"person"}; per is "person" (pp), "adult" (when children pay a different price), "couple" or "total". Convert "85k", "1.2 lakh" and "1 lakh 20" (120000) to rupees. If they gave no basis, use "total" when the amount is clearly for everyone, otherwise ask. Never add, multiply or convert prices. It is the amount TEAM typed, cost or price. When they give both a cost and a price for the customer, take the price for the customer.
finalPrice: true only when TEAM says the amount is what the customer pays or is to be printed as it is ("final price", "selling price", "print 72000", "margin included", "no margin"). A plain "85000 pp" or "cost 85000" is false.
childPrice: rupees for one child, when TEAM gives children their own amount ("kid 20000", "child 45k"); price is then the adults' amount, per "couple" or "adult". A cost or a price like the main one: never ask which it is. 0 only when TEAM says every child is free or pays nothing ("child free kar do"). Else null.
free: how many ADULTS travel but pay nothing ("1 ko free karo, baki 3 pay karenge" is 1, "group leader free", "1 guide free" or "tour manager free" is 1, "10 log, 9 ka paisa" is 1). adults stays the full count and price stays as typed. 0 when TEAM takes that back. Never for a child, that is childPrice 0. Else null.
freeKids: how many of SEVERAL children go free while the others pay ("2 me se chhota free, bada wahi" is 1); childPrice then stays. Else null.
extras: rupees TEAM adds on top of the price, one for each thing: "nurse ka alag room 18000 cost add karo" is [{"amount":18000,"per":"total"}], "visa 2500 per person jodo" is [{"amount":2500,"per":"person"}], also those of earlier messages. price stays as it was typed, never add it up. [] when TEAM takes them back. Else null.
discount: {"amount":2000,"per":null}, when TEAM wants rupees taken off the price ("2000 discount de do", "1000 off per head"). per is "person", "couple" or "total" only if they said so, and add "child":true when the children get it too ("bachche ka bhi 1000 kam", then keep the adults' discount as it was); per is "one" when it is for one of the travellers only ("mother ke liye 5000 discount", "5000 off for the senior"), else null. price stays the amount before it: never subtract. A discount in percent, also when they ask whether it can be given ("customer 5% maang raha hai, de sakte hai kya?"), is {"percent":5,"per":null}: never work out the rupees, never ask. {"amount":0,"per":null} when TEAM cancels an earlier discount or wants the same price for all again. Else null.
showPer: "person", "couple" or "total", only when TEAM wants the price SHOWN that way and types no new amount for it ("show it per couple", "per couple price dikhao", or "yes" to that question of BOT), and "total" when the children's price is not to stand apart ("bachche ka alag mat likho", "child price hatao, sirf total"). price stays as it was typed. Else null.
unhandled: go through the last message wish by wish. Name here, under 15 words, a wish that fits none of these fields and is not about the day plan. Never plan changes, never something you put in a field, never a remark that something must stay private, and for a detail of a wish ("for 4 people only") name just that detail. Usually null.
margin: rupees, only when TEAM names their own margin or profit in rupees for this trip ("margin 6000", "6000 margin rakho", "mera 8000 pp"); else null. It is never also the price. marginPer: "total" when that margin is for the whole group, else "person".
budget: what the CLIENT wants to pay or can spend, when TEAM tells you ("client is asking for 50000 pp", "customer 1 lakh total bol raha hai, kya ho sakta hai?", "budget 45k each", "can we do it in 48000?"): {"amount":50000,"per":"person"}; per is "person", "couple" or "total", "person" when they do not say. {"amount":null,"per":"person"} when TEAM only asks how to bring the price down or what cheaper options there are. intent is then "make", the amount is in no other field, and you ask nothing about it. A price that is settled ("done at 50000", "final 50000", "print 50000") is not a budget. Else null.
inclusions, exclusions: only for a typed plan: what TEAM listed, and in inclusions also what they said is part of the trip anywhere in the message, one line each (hotel, breakfast, airport transfers, a tour, a ticket they call included). Never add one they did not write. [] for a saved trip.
notes: only something TEAM wants the customer to read that fits nowhere else, such as "passports must be valid for 6 months" or "the group leader travels free" (when TEAM says one of them pays nothing). Never flight or landing times, ages, health, or what kind of client it is: those are for us. Never what TEAM wants in the plan (places, stops, pace: those are for the plan), and never a price. Else null.

After BOT sent a draft or a PDF, its line shows the fields it was made from. Copy every one the later messages do not change: name, dates, travellers, price, childPrice, free, discount, showPer, hotels, notes. If TEAM takes one out, leave it null and name it in declined; children taken out is 0. Where the line says "estimated":true, its price and childPrice are our own estimate: leave both null unless TEAM types a new amount.

Rules:
- Use only what TEAM wrote and the saved trips. Never add a sight, hotel, meal, price or promise of your own.
- Fix spelling and write clear, simple English, also when TEAM writes Hindi or Hinglish. Keep names of people, places and hotels.
- Our cost, margin, vendor names or rates, and remarks meant for the team are internal: put them in no field but price, finalPrice, margin, budget and discount.
- No emoji and no long dashes.

Saved trips:
${list}${open && `\n\n${open}`}`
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
    replan: j.replan === true,
    approve: j.approve === true,
    saved: j.saved === true,
    finalPrice: j.finalPrice === true,
    childPrice: int(j.childPrice),
    noDiscount: obj(j.discount).amount === 0 && !obj(j.discount).percent,
    free: int(j.free),
    freeKids: int(j.freeKids),
    extras: Array.isArray(j.extras) ? j.extras.flatMap((x): Extra[] => {
      const amount = int(typeof x === 'object' ? obj(x).amount : x)
      return amount ? [{ amount, per: obj(x).per === 'person' ? 'person' : 'total' }] : []
    }) : null,
    margin: int(j.margin),
    marginTotal: j.marginPer === 'total',
    budget: j.budget && typeof j.budget === 'object' ? { amount: int(obj(j.budget).amount) || null, per: (['person', 'couple', 'total'] as const).find((x) => x === obj(j.budget).per) ?? 'person' } : null,
    discount: Number(obj(j.discount).percent) > 0 && Number(obj(j.discount).percent) < 50
      ? { percent: Number(obj(j.discount).percent), amount: 0, per: obj(j.discount).per === 'one' ? 'one' : null }
      : int(obj(j.discount).amount)
      ? { amount: int(obj(j.discount).amount)!, per: (['person', 'couple', 'total', 'one'] as const).find((x) => x === obj(j.discount).per) ?? null, ...(obj(j.discount).child === true ? { child: true } : {}) }
      : null,
    showPer: (['person', 'couple', 'total'] as const).find((x) => x === j.showPer) ?? null,
    unhandled: text(j.unhandled),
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
    notes: customerNotes(text(j.notes)),
  }
}

/** A landing time or an age is for planning, not for the customer to read. */
function customerNotes(notes: string | null): string | null {
  const ours = /\bland(s|ed|ing)?\b|\bflight (lands|arrives|at)\b|\b(aged?|years? old|yrs?)\b|\bknee\b|\b(repeat|difficult) client\b/i
  return notes?.split(/\n|(?<=[.!?])\s+/).filter((x) => x.trim() && !ours.test(x)).join('\n') || null
}

/** "sadhe 42 hazar" is 42.5 hazar, "dedh lakh" 1.5 lakh: written as figures, for the model too. */
export function plainAmounts(text: string): string {
  const unit = '(?=\\s*(?:k|hazaa?r|thousand|lakhs?|lacs?|l)(?![a-z]))'
  const swap = (word: string, f: (n: number) => number) => (t: string) => t.replace(new RegExp(`\\b${word}\\s+(\\d{1,3})${unit}`, 'gi'), (_m, n) => String(f(Number(n))))
  return [
    swap('sa+dh?[ei]', (n) => n + 0.5), swap('(?:sawa|sava)', (n) => n + 0.25), swap('p(?:au|o)ne', (n) => n - 0.25),
    // "kids 8 n 12" is two ages, no 8 nights.
    (t: string) => t.replace(/(\d)\s+n\s+(\d+)(?!\s*(?:d|days?|din)\b)/gi, '$1 and $2'),
    (t: string) => t.replace(new RegExp(`\\bded?h${unit}`, 'gi'), '1.5'), (t: string) => t.replace(new RegExp(`\\b(?:dhai|adhai|dhaai)${unit}`, 'gi'), '2.5'),
  ].reduce((t, f) => f(t), text)
}

/** Every rupee amount written in the text: "85,000", "85k", "1.2 lakh". */
export function amountsIn(text: string): number[] {
  const unit: Record<string, number> = { k: 1e3, thousand: 1e3, hazar: 1e3, hazaar: 1e3, l: 1e5, lac: 1e5, lacs: 1e5, lakh: 1e5, lakhs: 1e5 }
  // "33000pp" and "85kpp" are written without a space too.
  // "1 lakh 20" is 1,20,000.
  const both = /\b(\d{1,2})\s*(?:lakhs?|lacs?|l)\s*(\d{1,2})(?!\d)/gi
  const spoken = [...text.matchAll(both)].map((m) => Number(m[1]) * 1e5 + Number(m[2]) * 1e3)
  text = text.replace(both, ' ')
  return [...text.matchAll(/(\d[\d,]*(?:\.\d+)?)(?!\d)(?:\s*(k|thousand|hazaa?r|lakhs?|lacs?|l)(?=pp|per|each|[^a-z]|$))?/gi)].map((m) =>
    Math.round(Number(m[1].replace(/,/g, '')) * (m[2] ? unit[m[2].toLowerCase()] : 1))).concat(spoken)
}

/** The parts of a message, one wish each. A comma inside 1,04,000 parts nothing. */
const clausesOf = (text: string) => text.split(/,(?!\d)|[;\n]|\.(?!\d)|\baur\b|\band\b/i).map((x) => x.trim()).filter(Boolean)

const swapOf = (clause: string): { old: string; now: string } | null => {
  const m = /^(.*?)\b(?:ki|ke) (?:jagah|badle)\b(.*)$/i.exec(clause)
  if (m) return { old: m[1], now: m[2] }
  const e = /^(.*?)\binstead of\b(.*)$/i.exec(clause)
  if (e) return { old: e[2], now: e[1] }
  const r = /\breplace\b(.*?)\b(?:with|by)\b(.*)$/i.exec(clause)
  return r ? { old: r[1], now: r[2] } : null
}

/** The words that name a thing in a clause: "ek private innova 15000 total" is "innova". */
const namesIn = (clause: string) => (clause.toLowerCase().match(/[a-z]{3,}/g) ?? []).filter((w) => !/^(?:per|person|each|head|total|extras?|jod\w*|add|included?|inclusive|package|group|liye|cost|customer|alag|waise|wala|wali|wale|same|likho|kar\w*|private|the|for|and|aur|with|day|din|bhi|dono|hai|hain|sab|sabke|nahi+n?|hata\w*|remove|cancel\w*|nikal\w*|drop|line|card|charges?|lakhs?|thousand|hazaa?r|jan|feb|mar|march|apr|april|may|jun|june|jul|july|aug|sep|sept|oct|nov|dec|log|logo|only|sirf|ghante|baje|rahega|lagega|wahi)$/.test(w))

/** What an extra is for, in TEAM's own words. */
function nameOf(amount: number, text: string): string | undefined {
  const all = clausesOf(text)
  const at = all.findIndex((x) => amountsIn(x).includes(amount) && !/\b(?:kids?|child\w*|bachch\w*|adults?|costs?|price|discount|margin)\b/i.test(x))
  if (at < 0) return undefined
  const names = namesIn(swapOf(all[at])?.now ?? all[at])
  // "whale watching sirf 3 log ka lagega, 16500 total": the name stands just before.
  const own = names.length || at === 0 ? names : namesIn(all[at - 1])
  return own.slice(0, 3).join(' ') || undefined
}

/** What changed in the extras, in words: nothing on the price moves in silence. */
function extrasMoved(old: Extra[], now: Extra[]): string[] {
  const text = (x: Extra) => `${rupees(x.amount)}${x.per === 'person' ? ' per person' : ''}${x.heads ? ` for ${x.heads}` : ''}`
  const twin = (x: Extra, list: Extra[]) => list.find((y) => x.what && y.what?.toLowerCase() === x.what.toLowerCase()) ?? list.find((y) => y.what && speaksOf(y.what, x)) ?? list.find((y) => y.amount === x.amount && y.per === x.per)
  return old.flatMap((x) => {
    const y = twin(x, now)
    if (!y) return [`${rupees(x.amount)}${x.what ? ` (${x.what})` : ''} is out of the price`]
    return text(x) === text(y) ? [] : [`${y.what ?? 'extra'} is now ${text(y)} (was ${text(x)})`]
  })
}

const extraSum = (x: Extra, people: number) => x.amount * (x.per === 'person' ? (x.heads && x.heads < people ? x.heads : people) : 1)

/** The earlier extras this message takes out, by name or by amount. Unclear: something is replaced, and none of them fits. */
export function extrasOut(said: string, old: Extra[], fresh: Extra[], people = 0): { out: Extra[]; unclear: boolean } {
  const out = new Set<Extra>()
  let unclear = false
  // "whale watching 16500 total", and whale watching is in at another amount: corrected, not a second one.
  for (const x of fresh) {
    const name = nameOf(x.amount, said)?.split(' ').filter((w) => w.length > 3) ?? []
    if (!name.length || /\b(?:another|one more|ek aur|second)\b/i.test(said)) continue
    for (const o of old) {
      const was = o.what?.split(' ').filter((w) => w.length > 3) ?? []
      if (was.length && (was.every((w) => name.includes(w)) || name.every((w) => was.includes(w)))) out.add(o)
    }
  }
  const meant = (part: string) => old.filter((x) => amountsIn(part).includes(x.amount) || (people > 1 && amountsIn(part).includes(extraSum(x, people))) || namesIn(part).some((w) => x.what?.split(' ').includes(w)))
  for (const c of clausesOf(said)) {
    const swap = swapOf(c)
    if (swap) {
      if (!fresh.some((x) => amountsIn(c).includes(x.amount))) continue
      const hit = meant(swap.old)
      hit.forEach((x) => out.add(x))
      if (!hit.length && old.length) unclear = true
      continue
    }
    if (!/\b(?:hata\w*|remove|cancel\w*|without|nikal\w*|drop|nahi+n? (?:ja\w*|chahiye|lena|rakh\w*)|not needed)\b|^\W*[\d,]+\s*(?:nahi+n?|not)\W*$/i.test(c) || /\b(?:discount|line|list|not included)\b/i.test(c)) continue
    const hit = meant(c)
    hit.forEach((x) => out.add(x))
    if (!hit.length && old.length === 1 && /\bextra(?: (?:amount|charge|paisa|price|cost))?\s+(?:hata\w*|remove|cancel|nikal\w*)|\bremove (?:the )?extra\s*$/i.test(c)) out.add(old[0])
  }
  return { out: [...out], unclear }
}

/** "guide 4000 total, jeep 3500 per person, dono jodo": what is to be added, each with its own amount. */
export function extrasIn(text: string): Extra[] {
  if (!/\b(?:jod\w*|add|included?|(?:total|package) me)\b/i.test(text) && !clausesOf(text).some(swapOf)) return []
  return clausesOf(text).flatMap((whole): Extra[] => {
    const c = swapOf(whole)?.now ?? whole
    const [amount, ...more] = amountsIn(c).filter((n) => n >= 100 && !(n >= 2020 && n <= 2099))
    if (!amount || more.length || amount >= 1e5) return []
    if (/\b(?:costs?|rates?|price|net|discount|off|kam|less|final|own|khud|optional|direct|not|nahi+n?|budget|child\w*|kids?|bachch\w*|adults?|margin|hata\w*|remove|pay|dega|denge|train|flight|no)\b/i.test(c)) return []
    if (!/[a-z]{3,}/i.test(c.replace(/\b(?:per|person|each|head|total|extra|jod\w*|add|included?|group|ke|liye|for|the|kar\w*|lakhs?|hazaa?r|thousand)\b/gi, ''))) return []
    return [{ amount, per: /\bper (?:person|head)\b|\d\s*pp\b|\beach\b/i.test(c) ? 'person' : 'total' }]
  })
}

/** Sri Lanka's south and west coast from May to September: rain and rough sea, while the east is at its best. */
function roughCoast(stays: (string | null | undefined)[], place: string, startDate: string | null, teamText: string): string | null {
  const month = Number(startDate?.slice(5, 7))
  if (!/sri lanka/i.test(place) || !(month >= 5 && month <= 9)) return null
  const at = stays.find((x) => /bentota|mirissa|hikkaduwa|unawatuna|weligama|galle|beruwala|kalutara|tangalle/i.test(x ?? ''))
  if (!at || new RegExp(`\\b${at.split(' ')[0]}`, 'i').test(teamText)) return null
  return `${at} has rain and rough sea from May to September, and the east coast (Trincomalee, Pasikudah) is good then`
}

/** One or two items TEAM named stand beside the usual list; three or more are a list of their own. */
const withUsual = (typed: string[], usual: string[]) => (typed.length > 2 ? typed
  : [...usual, ...typed.filter((x) => !usual.some((u) => u.toLowerCase().includes(x.toLowerCase())))])

/** A child price TEAM really gave: the amount is in their words, or they said it is free. */
function childPriceSaid(n: number | null, teamText: string): boolean {
  return n === 0 ? /\b(free|muft|zero|0|no charge|complimentary|nothing)\b/i.test(teamText) : n !== null && amountsIn(teamText).includes(n)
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
  /** Asked before, or a draft is already out: do not nag. */
  asked = false,
  /** We plan or have hotels for this place, so hotel names are not needed, only a class. */
  known = false,
): { questions: string[]; canSkip: boolean } {
  const trip = trips.find((t) => t.id === p.tripId) ?? null
  const optional = asked ? 0 : optionalDetails(p, trip, known).length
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
        ...missingDetails(same.length > 0 ? { ...p, declined: [...p.declined, 'hotels'] } : p, null, asked, known),
      ],
    }
  }

  const which = trip && !asked && !p.skip ? whichTrip(p, trip, trips, teamText) : null
  if (which) {
    return { questions: [which, ...missingDetails({ ...p, tier: p.tier ?? 'any', declined: [...p.declined, 'hotels'] }, null, asked, known)], canSkip: false }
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
    q.push(pastDate(p.startDate))
  }
  if (p.price && !amountsIn(teamText).includes(p.price.amount)) q.push('What price should I print, and is it per person or total?')
  const details = missingDetails(p, trip, asked, known)
  // Hotels alone are not worth holding the draft for; they ride along.
  const holds = q.length > 0 || details.length > optional
  return { questions: holds ? [...q, ...details] : [], canSkip: true }
}

function pastDate(date: string): string {
  const said = new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
  return `${said} has already passed. What is the right start date?`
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

function optionalDetails(p: ParsedRequest, trip: SiteTrip | null, known: boolean): string[] {
  if (p.hotels.length > 0 || p.declined.includes('hotels') || (trip?.hotelStyles.length ?? 0) > 0) return []
  if (known) return p.tier ? [] : ['Hotel class: 3, 4 or 5 star?']
  return ['Hotel names, if you want them in the PDF?']
}

function missingDetails(p: ParsedRequest, trip: SiteTrip | null, asked: boolean, known: boolean): string[] {
  const no = (d: Detail) => p.declined.includes(d)
  const out: string[] = []
  if (!p.customerName && !no('name')) out.push("Customer's name?")
  if (!p.startDate && !no('date')) out.push('Start date?')
  if (!p.adults && !no('travellers') && !p.questions.some((x) => /child|adult|people|travell?er/i.test(x))) out.push('How many adults and children?')
  if (!p.price && !no('price') && !p.questions.some((x) => /price|cost|per person|total/i.test(x))) out.push('Our cost, per person or total? I add the margin.')
  if (p.hotels.length === 0 && !p.tier && (trip?.hotelStyles.length ?? 0) > 1 && !no('hotels')) out.push(`Which hotels: ${trip!.hotelStyleNames.join(' or ')}?`)
  return asked ? out : [...out, ...optionalDetails(p, trip, known)]
}

export function questionText(q: { questions: string[]; canSkip: boolean }): string {
  const many = q.questions.length > 1
  const lines = many ? q.questions.map((x, i) => `${i + 1}. ${x}`) : q.questions
  return [
    many ? 'Before I make the draft, please tell me:' : 'One question before I make the draft:',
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
  /** `text` can be shown to anyone, `note` (cost, margin, warnings) is for TEAM. */
  | { kind: 'draft'; text: string; note: string; sent: Work }
  | { kind: 'pdf'; result: SiteResult; sent: Work; changed: string | null; childPrice: string | null; look?: string[] }

export interface TurnDeps {
  ask: (systemPrompt: string, transcript: string) => Promise<string>
  trips: () => Promise<SiteTrip[]>
  make: (body: PdfBody) => Promise<SiteResult>
  knowledge?: () => Promise<Knowledge[]>
  /** Added to the cost, per person. */
  margin?: number
  /** Our cost rates for a place, when we have them. */
  rates?: (place: string | null | undefined) => CostRates | null
  now?: Date
  /** Told before the slow step, so TEAM is not left waiting in silence. */
  planning?: (text: string) => Promise<unknown>
}

type PlanDay = PdfBody['days'][number]

/** The plan as it stands now: the last PDF's, else the saved trip's. `shown` has every text filled in. */
interface Plan { title: string | null; raw: PlanDay[]; shown: DayFields[]; inclusions: string[]; exclusions: string[]; sent: boolean }

function planOf(trip: SiteTrip | null, base: PdfBody | null): Plan {
  const raw: PlanDay[] = base?.days.length ? base.days : (trip?.days ?? []).map((d) => ({ saved: d.n }))
  const shown = raw.map((d) => {
    const from = d.saved ? trip?.days.find((t) => t.n === d.saved) : undefined
    return { title: d.title ?? from?.title, text: d.text ?? from?.text, meals: d.meals ?? from?.meals, stay: d.stay ?? from?.stay }
  })
  return {
    title: base?.title ?? trip?.title ?? null, raw, shown, sent: base !== null,
    inclusions: base?.inclusions.length ? base.inclusions : trip?.inclusions ?? [],
    exclusions: base?.exclusions.length ? base.exclusions : trip?.exclusions ?? [],
  }
}

/** The second, narrow call: it sees the whole plan in full and names only the days it touches. */
function editPrompt(plan: Plan, k: Knowledge | null): string {
  const lines = (l: string[]) => l.map((x) => `- ${x}`).join('\n') || '(none)'
  return `You edit the day plan of a customer's itinerary for a travel team. Below is the plan as it stands, then you read the chat between TEAM and BOT.
${plan.sent
    ? 'The chat has two parts. EARLIER is already in the plan and is only there to explain what is meant. NEW is what to do now: make every change to the plan that it asks for. "Swap back" or "undo" in NEW means reversing what EARLIER did.'
    : 'The plan is a saved trip, not changed yet. Make every change to it that TEAM asked for in the chat.'}

Reply with ONE JSON object and nothing else:
{"edit":[{"day":3,"title":"...","text":"...","meals":"Breakfast, dinner","stay":"Kandy"}],"add":[{"after":4,"title":"...","text":"...","meals":null,"stay":"..."}],"remove":[],"swap":[],"order":null,"inclusions":null,"exclusions":null,"tripTitle":null,"changed":"day 3 without the boat ride, a free day added after day 4","undone":null,"question":null${k ? ',"warning":null' : ''}}

All day numbers are those of THE PLAN below, as it stands now. Days you do not name stay exactly as they are.
The lines of a day follow the route: a stop on the way comes before the arrival. When a day starts before 7 am, leave out breakfast at the hotel before it; if TEAM wants breakfast that day, it is "Packed breakfast".
A wish that others must first arrange (a wheelchair, a special dinner, a cake, a room wish), or that TEAM wants "if possible" or as a note: write it as asked for, "Wheelchair on request", never as arranged or included ("Halal food on request"), and say in "changed" that TEAM has to arrange it. For someone in a wheelchair that line goes on arrival at the airport, at each hotel check-in and at the departure airport, never on a walk or a climb. When TEAM names a place for the wheelchair, it goes there only, and if that place is not possible with one, say so in "warning" at once.
A lunch stop is a stop in the text, not a meal of ours: "meals" changes only when TEAM says that meal is included. When the customer pays for it, the stop stays.
A cake, a decoration or a dinner for an anniversary, a birthday or Christmas belongs to its date: when days are swapped or moved it stays on the day with that date.
One stop, one day: a stop stands in the plan once. When TEAM moves a stop, or asks for one on a day while it already stands on another, put it on the new day and edit the old day too, without it (text and title).
edit: the days with changes, each with its title, full text, meals and stay.
add: new days, each after a day of THE PLAN (0 for the start). Two after the same day go in the order you list them.
remove: day numbers, only when TEAM wants a whole day gone.
swap: pairs of days that change places, [[2,5]]. When TEAM names two days to swap, always do it, never ask. To swap back, name the same pair again.
order: only for another reshuffle: every day number of THE PLAN once, in the new order.
In a changed day, keep every line TEAM did not speak of, word for word, and take out everything about a stop that is removed, its description too. Then set right what hung on that stop: an arrival or start time, "after" or "on the way back" (without the stop they arrive earlier; if you cannot work the time out, leave it out). A new item is one line starting with "- ". A place TEAM adds always gets its own line in the text saying what they do there, never only a mention in the title. An added meal goes in meals; keep the meals already there. When TEAM takes a meal out, meals is what is left, and "none" when nothing is left (null leaves the old meals standing); then also give the inclusions without it ("Daily breakfast and dinner" becomes "Daily breakfast"). "No dinner, only breakfast" for the trip means that on every day that has a dinner. A meal, dinner or event that moves to another day leaves its old day, out of the text and out of meals. A day TEAM wants free holds nothing but leisure: every sight and boat ride of it goes, or moves where TEAM says. When the last day changes, it still ends with the transfer to the airport.
When a day's place is replaced, edit that day: write it from TEAM's words. Of the old text keep only the meals, the drive and the hotel check-in; every sight and stop goes, also those on the way. Then correct every other day that still names the old place as where the group starts or stays ("Nuwara Eliya to Bentota" becomes "Ella to Bentota"), and drop stops there that are in or near the old place.
inclusions, exclusions: the whole final list as an array of strings when TEAM changes it, or when a line no longer fits the changed days (a boat ride or a town that is gone, "hotel in Colombo" when they now also sleep in Kandy), else null. A room or service TEAM charges extra for ("single room", "a separate room for the nurse") is one more line in inclusions, without its price and without the word "extra" in brackets. If something moves from one list to the other, correct both ("Visa & other charges" becomes "Other charges").
tripTitle: a new short title for the trip, only when THE PLAN's title names a place, sight or length that is no longer right after your change; else null.
changed: what you changed here, under 20 words, naming each day as it is AFTER the change ("day 2 is Hoi An again"), and every sight that fell out with it, else null.
undone: NEW often holds several wishes. Go through them one by one. Name here, under 20 words, any wish for the plan you did not carry out, and why. Else null.
question: one short question, only when TEAM clearly wants the plan changed and you cannot tell what to change. If one reading is plainly the likely one, make that change and say it in "changed". Never hand a question of TEAM back to them: "is the boat ride fine for mummy? if not, put the hatchery" is yours to decide from the plan and KNOWLEDGE, do it and give the reason in "changed". When you do ask, still make every other change of the message. Else null.
Price and how it is shown, dates, names, traveller counts, who pays, hotel names, hotel class and a note or remark for the customer are handled elsewhere (name none of them in undone): if TEAM changes only those, leave every list empty and the rest null. One message often holds both kinds ("4 star, and add Hikkaduwa"): do the plan part, never skip it in silence, and say nothing about the hotels or that others handle them.
Titles, texts and lists are read by the customer: write only what they will do that day. Never mention the team, what is to be confirmed, what was moved, added or left out, or why, and never a hotel by name.${k ? ` These are hotels, never sights or shows, whatever they sound like: ${hotelNames(k).join('; ')}.` : ''}
${k
    ? `KNOWLEDGE at the end is ours. When TEAM asks for a place, a day or a different length without giving the text, write it from KNOWLEDGE, and take facts only from there. A stay is a town from KNOWLEDGE. When a stay changes or days are swapped, correct the drives of the days around it. Give the start time where KNOWLEDGE has an early one, so each day starts where the last one ended. Add no sight, hotel, meal, price or promise that neither TEAM nor KNOWLEDGE has. A place TEAM asks for that KNOWLEDGE does not have: still put it in, as one plain line such as "Stop at Hikkaduwa on the way", on the day whose route it fits, and say in warning that we have no details on it.
When TEAM asks about rain or the sea on their dates, answer from the months KNOWLEDGE gives for that coast, and when they say "if it rains, change to X", decide by those months and do it.
warning: do what TEAM asked, and if they ask for something KNOWLEDGE says is closed or not running (say what runs instead), or it puts a sight or boat ride after a drive of 5 hours or more, or makes the group drive back over the same road, drive more than about 6 hours in a day, or puts more than about 4 stops on a day that also has a drive of 2 hours or more (name what to leave out), visit a place when it is closed, arrive after dark, have more than one stop on the day they fly home, or sleep far from the airport on the last night, say so here in one or two short sentences with the drive time and the better way. Else null.`
    : 'Never add a sight, hotel, meal, price or promise TEAM did not write.'} Simple English, no emoji, no long dashes. Our costs, margins and vendors are internal: leave them out.

THE PLAN${plan.title ? `, titled "${plan.title}"` : ''}
${plan.shown.map((d, i) => `Day ${i + 1}: ${d.title ?? ''}\nstay: ${d.stay || 'none'}; meals: ${d.meals || 'none'}\n${d.text ?? ''}`).join('\n\n')}

Included:
${lines(plan.inclusions)}

Not included:
${lines(plan.exclusions)}${k ? `\n\nKNOWLEDGE\n${planningText(k)}` : ''}`
}

interface PlanEdit { title?: string | null; warning?: string | null; days: PlanDay[] | null; inclusions: string[] | null; exclusions: string[] | null; changed: string | null; undone: string | null; question: string | null }

/** Null when the reply cannot be used, so it is asked for again. */
export function parsePlanEdit(reply: string, plan: Pick<Plan, 'raw' | 'shown'>): PlanEdit | null {
  let j: Record<string, unknown>
  try {
    j = JSON.parse(reply.slice(reply.indexOf('{'), reply.lastIndexOf('}') + 1))
  } catch {
    return null
  }
  const text = (v: unknown) => (typeof v === 'string' && v.trim() && !/^(none|null)$/i.test(v.trim()) ? v.trim().replace(/(\d)\s*[\u2013\u2014]\s*(?=\d)/g, '$1 to ').replace(/[^\S\n]*[\u2013\u2014][^\S\n]*/g, ', ') : null)
  // Lists also come back as one text with a line per item.
  const list = (v: unknown) => (Array.isArray(v) ? v : typeof v === 'string' ? v.split('\n') : [])
    .map((x) => text(x)?.replace(/^[-•*]\s*/, '') ?? null).filter((x): x is string => Boolean(x))
  const items = (v: unknown) => (Array.isArray(v) ? v : []) as unknown[]
  const count = plan.raw.length
  const isDay = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= count
  const fieldsOf = (d: Record<string, unknown>) => ({ title: text(d.title), text: withoutTeamRemarks(text(d.text)), meals: text(d.meals), stay: text(d.stay) })

  const now = [...plan.raw]
  for (const item of items(j.edit)) {
    const d = (item ?? {}) as Record<string, unknown>
    if (!isDay(d.day)) return null
    const [old, raw, f] = [plan.shown[d.day - 1], plan.raw[d.day - 1], fieldsOf(d)]
    const noMeals = typeof d.meals === 'string' && /^\s*(?:none|no meals?)\s*$/i.test(d.meals)
    const next = { title: f.title ?? old.title, text: keepDescriptions(old.text, f.text) ?? old.text, meals: noMeals ? null : f.meals ?? old.meals, stay: f.stay ?? old.stay }
    const same = (['title', 'text', 'meals', 'stay'] as const).every((k) => (next[k] ?? '') === (old[k] ?? ''))
    // Without its saved day the site cannot fill the old meals back in.
    if (!same) now[d.day - 1] = { saved: noMeals && old.meals ? null : raw.saved ?? null, ...next }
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
  // They fly home on the last day: no night there, whatever that day held before.
  const end = days && days[days.length - 1]
  const was = end?.saved ? plan.shown[plan.raw.findIndex((d) => d.saved === end.saved)] : undefined
  if (days && end && days.length > 1 && ((end.stay ?? was?.stay) || /dinner/i.test(end.meals ?? ''))) {
    const text = (end.text ?? was?.text ?? '').split('\n').filter((l) => !/^[-*•\s]*(overnight|dinner)\b.{0,60}$/i.test(l)).join('\n')
    days[days.length - 1] = {
      saved: null, title: end.title ?? was?.title, stay: null,
      text: /\b(airport|fly|flight)\b/i.test(text) ? text : `${text}\n- Transfer to the airport for your flight home`.trim(),
      meals: (end.meals ?? was?.meals ?? '').split(/,\s*/).filter((m) => !/dinner/i.test(m)).join(', ') || null,
    }
  }
  const [inc, exc] = [list(j.inclusions), list(j.exclusions)]
  return { days, inclusions: inc.length ? inc : null, exclusions: exc.length ? exc : null, changed: text(j.changed), undone: text(j.undone), question: text(j.question), warning: text(j.warning), title: text(j.tripTitle) }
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
  if (a.price && 'discount' in a && (a as Work).discount && !(b as Work).discount) out.push('discount removed')
  if (differs('price')) out.push(b.price ? `price ₹${b.price.amount.toLocaleString('en-IN')} ${b.price.per === 'total' ? 'total' : `per ${b.price.per}`}${a.price ? ` (was ₹${a.price.amount.toLocaleString('en-IN')} ${a.price.per === 'total' ? 'total' : `per ${a.price.per}`})` : ''}` : 'price removed')
  if (differs('customerName')) out.push(b.customerName ? `name ${b.customerName}` : 'name removed')
  if (differs('hotels', 'tier')) {
    const star = differs('tier') && b.tier ? b.tier.toLowerCase().replace('_', ' ') : null
    const named = b.hotels.length ? b.hotels.map((x) => x.name).join(', ') : null
    out.push(named || star ? `hotels ${[star, named].filter(Boolean).join(', ')}` : 'hotels')
  }
  if (differs('title')) out.push('title')
  if (differs('notes') && !(a.price && !b.price && !b.notes)) out.push(b.notes?.startsWith('child price') ? 'child price' : b.notes ? 'the remark for the customer' : 'remark removed')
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

/** "ok", "yes send it", "haan bhej do": nothing but consent. Anything more is read by the model. */
export function isApproval(text: string): boolean {
  const t = text.toLowerCase().replace(/[.,!\s👍🙏✅]+/gu, ' ').trim()
  if (!t) return /[👍✅]/u.test(text)
  return t.length < 60 && t.replace(
    /\b(?:ok(?:ay)?|yes|ya|yep|haa?n?|ji|done|perfect|looks? good|all good|approved?|confirm(?:ed)?|final|go ahead|skip|please|pls|now|theek hai|thik hai|sahi hai|(?:send|make|create|generate|share|give)(?: me)?(?: it| the| final)?(?: pdf)?|pdf|bana ?do|bhej ?do|kar ?do|de ?do)\b/g, '').trim() === ''
}

const rupees = (n: number) => `₹${n.toLocaleString('en-IN')}`
const perText = (p: Price) => (p.per === 'total' ? 'total' : `per ${p.per}`)
const dayMonth = (d: Date, year = false) =>
  d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC', ...(year ? { year: 'numeric' } : {}) })
const dayAt = (start: string, i: number) => new Date(Date.parse(`${start}T00:00:00Z`) + i * 86_400_000)

interface Shown { added: (line: string) => boolean; lists: { inclusions: string[]; exclusions: string[] }; body: PdfBody; days: DayFields[]; price: string | null; notes: string[] }

/** What the customer will get, with the total for everyone and the taxes under the price. */
function show(w: Work, trip: SiteTrip | null, k: Knowledge | null, usualMargin: number): Shown {
  const s = showPriced(w, trip, k, usualMargin)
  const all = s.body.price && (s.body.price.per === 'total' ? s.body.price : showPriced({ ...w, showPer: 'total' }, trip, k, usualMargin).body.price)
  if (!all || all.per !== 'total') return s
  const place = [trip?.country, w.destination].filter(Boolean).join(' ') || [w.title, ...s.days.map((d) => d.stay)].join(' ')
  const bill = billOf(all.amount, !k && inIndia(place), w.gst, w.tcs)
  const rest = (l: string[]) => l.filter((x) => !onlyTaxes(x))
  return { ...s, lists: { ...s.lists, exclusions: rest(s.lists.exclusions) }, body: { ...s.body, bill, exclusions: rest(s.body.exclusions) } }
}

/** Our hotels looked up for the stops as they are now, the margin added. */
function showPriced(w: Work, trip: SiteTrip | null, k: Knowledge | null, usualMargin: number): Shown {
  const { finalPrice, childPrice: typedChild, margin: ownMargin, discount: typedOff, free, freeKids, kids: typedKids, extras, noHotels, warning, showPer, estimated, noPrice, gst, tcs, ...fields } = w
  const kids = typedKids?.length && w.price && w.price.per !== 'total' ? typedKids : null
  // A typed total is for everyone: a child price beside it would be read as something to pay on top.
  const childPrice = w.price?.per === 'total' && typedChild ? null : typedChild
  void [warning, noPrice, gst, tcs] // for TEAM, never for the site
  const costWord = estimated ? 'estimated cost' : 'cost'
  const notes: string[] = []
  const days = planOf(trip, w).shown
  const stays = days.slice(0, -1).map((d) => d.stay).filter((s): s is string => Boolean(s))
  const siteHas = (trip?.hotelStyles.length ?? 0) > 0 && w.days.length === 0
  const picked = k && !noHotels && !siteHas && stays.length > 0 ? pickHotels(stays, w.tier, k, w.hotels) : null

  const margin = finalPrice ? 0 : ownMargin ?? usualMargin
  const guests = free && w.adults && free < w.adults ? free : 0
  const paying = (w.adults ?? 0) - guests
  const kidsFree = childPrice !== 0 && freeKids && w.children && freeKids < w.children ? freeKids : 0
  const kidsPaying = childPrice === 0 || kids ? 0 : (w.children ?? 0) - kidsFree
  const people = paying + kidsPaying
  if (typedChild && childPrice === null) notes.push(`the total is for everyone, children included: the child price of ${rupees(typedChild)} is not added and not in the PDF`)
  // A percent for everyone comes off the children's price too.
  const childOff = childPrice && typedOff?.percent && typedOff.per !== 'one' ? Math.round(((childPrice + margin) * typedOff.percent) / 100)
    : childPrice && typedOff?.child && typedOff.per !== 'one' && typedOff.amount < childPrice ? typedOff.amount : 0
  const childPrinted = childPrice ? childPrice + margin - childOff : childPrice ?? null
  const childTotal = (childPrinted ?? 0) * kidsPaying
  // A typed total was for everyone, so a free traveller changes neither it nor its margin.
  let price = w.price && withMargin(w.price, margin, (w.price.per === 'total' ? people + guests + kidsFree : people) || null)
  const added = price && w.price ? price.amount - w.price.amount : 0
  let off = 0
  // A percent is taken off the price the customer sees, margin included.
  const discount = typedOff?.childOnly && typedOff.percent && w.price ? { ...typedOff, amount: Math.round((((childPrice ?? w.price.amount) + margin) * typedOff.percent) / 100) }
    : typedOff?.percent && price ? { ...typedOff, amount: Math.round((price.amount * typedOff.percent) / 100) } : typedOff
  let whole = ''
  if (free && !guests) notes.push(`${free} free is not taken off: tell me how many adults travel in all, or the final total`)
  if ((guests || kidsFree) && price && w.price?.per === 'total') notes.push(`${guests ? `${guests} of ${w.adults}` : `${kidsFree} of ${w.children} children`} travels free, and the total you typed stays: type a new total if it should be less`)
  else if ((guests || kidsFree) && price) {
    // Not the same for everyone, so it is printed as what the others pay together.
    const groups = { person: childPrice != null ? paying : people, adult: paying, couple: paying / 2, total: 1 }[price.per]
    if (Number.isInteger(price.amount * groups)) {
      whole = ` x ${groups}${childTotal ? ` + ${rupees(childTotal)} child` : ''}${guests ? `, ${guests} of ${w.adults} adults free` : ''}${kidsFree ? `, ${kidsFree} of ${w.children} children free` : ''}`
      price = { amount: price.amount * groups + childTotal, per: 'total' }
      notes.push(`${guests || kidsFree} travels free, so the price is one total for those who pay. The cost of the free place is not in it.${guests ? ` If the free one comes on top of the ${w.adults}, type "${w.adults! + guests} adults, ${guests} free"` : ''}`)
    }
  }
  if (discount?.per === 'one' && price) {
    // Not the same for everyone any more, so it is printed as one total.
    const groups = { person: childPrice != null ? paying : people, adult: paying, couple: paying / 2, total: 1 }[price.per]
    const total = price.amount * groups + (price.per === 'total' ? 0 : childTotal)
    const sum = discount.amount * (discount.times ?? 1)
    if (groups > 0 && Number.isInteger(total) && sum < total) {
      whole += price.per === 'total' ? '' : `, ${rupees(total)} for all`
      off = sum
      price = { amount: total - off, per: 'total' }
      notes.push(`the ${rupees(off)} discount is ${discount.times ? `${discount.percent ? `${discount.percent}%, ` : ''}${discount.times === 1 ? 'for the child only' : `${rupees(discount.amount)} for each of ${discount.times} children`}` : 'for one person'}, so the price is one total for everyone`)
    } else notes.push(`the discount of ${rupees(discount.amount)} for one person is not taken off: tell me how many people travel, or the final total`)
  } else if (discount && price) {
    // Children with a price of their own keep it: an amount off for everyone comes off the adults'.
    const everyone = (childPrice != null || price.per === 'adult' ? paying : people) || null
    const heads = (per: string | null) => ({ person: 1, adult: 1, couple: 2, total: w.price!.per === 'total' ? people + guests || null : everyone })[per as 'person'] ?? null
    const [of, by] = [heads(price.per), heads(discount.per ?? w.price!.per)]
    off = (discount.per ?? w.price!.per) === price.per ? discount.amount : of && by ? Math.round((discount.amount * of) / by) : 0
    if (off <= 0 || off >= price.amount) {
      off = 0
      notes.push(`the discount of ${rupees(discount.amount)} is not taken off: tell me the final price instead`)
    } else {
      price = { ...price, amount: price.amount - off }
      if (margin > 0 && off > added) notes.push('the discount is more than our margin')
    }
  }
  // A room for one, a nurse: not the same for everyone, so it is one total from here on.
  // One more traveller on an agreed total: our margin comes with them.
  const onExtras = (extras ?? []).filter((x) => x.withMargin).length * (ownMargin ?? usualMargin)
  const extra = (extras ?? []).reduce((a, x) => a + extraSum(x, (w.adults ?? 0) + (w.children ?? 0)), 0) + onExtras
  const oneKid = (g: KidsPrice) => { const full = g.amount + margin; return full - (g.percentOff ? Math.round((full * g.percentOff) / 100) : g.off ?? 0) }
  const forKids = (kids ?? []).reduce((a, g) => a + g.count * oneKid(g), 0)
  let extraIn = false
  if ((extra || forKids) && price) {
    const groups = { person: childPrice != null ? paying : people, adult: paying, couple: paying / 2, total: 1 }[price.per]
    const total = price.amount * groups + (price.per === 'total' ? 0 : childTotal)
    if (groups > 0 && Number.isInteger(total)) {
      extraIn = extra > 0
      whole += price.per === 'total' ? '' : `, ${rupees(total)} for all`
      price = { amount: total + extra + forKids, per: 'total' }
      if (kids) notes.push('the children do not all pay the same, so the price is one total for everyone')
      if (extra) notes.push(onExtras ? `${rupees(extra)} extra is in the total: ${rupees(extra - onExtras)} as you typed it and ${rupees(onExtras)} margin for the added traveller` : `${rupees(extra)} extra is in the total as you typed it, with no margin on it`)
    } else notes.push(`${kids ? 'the price of the children' : `the extra ${rupees(extra)}`} is not added: tell me how many people travel, or the final total`)
  }
  // Hotels TEAM typed have to cover every night.
  if (!picked && !noHotels && w.hotels.length > 0 && w.hotels.every((h) => h.place)) {
    const bare = [...new Set(stays)].filter((t) => !w.hotels.some((h) => samePlace(h.place!, t) || h.place!.toLowerCase().includes(t.toLowerCase()) || t.toLowerCase().includes(h.place!.toLowerCase())))
    if (bare.length) notes.push(`no hotel for the night in ${bare.join(' and ')}: type its name`)
  }
  let line: string | null = null
  if (w.price && !price) line = 'Price: tell me how many people travel, so I can add the margin to the total.'
  else if (w.price && price) {
    const heads = added / (margin || 1)
    const less = off ? ` - ${rupees(off)}${discount?.percent ? `, ${discount.percent}%` : ''} discount` : ''
    line = `Price in the PDF: ${rupees(price.amount)} ${perText(price)} ` + (margin === 0
      ? off || estimated ? `(${rupees(w.price.amount)}${estimated ? ' estimated cost' : ''}${whole}${less}, no margin added).` : '(as you typed it, no margin added).'
      : `(${rupees(w.price.amount)} ${costWord} + ${rupees(margin)} margin${heads > 1 ? ` x ${heads} people` : ''}${whole}${less}).`)
    if (forKids) line += ` Children: ${kids!.map((g) => `${g.count} x ${rupees(oneKid(g))}`).join(' + ')}, margin included.`
    if (extraIn) line += ` ${rupees(extra)} extra is in it.`
    const inAll = { total: 1, couple: w.adults && w.adults % 2 === 0 ? w.adults / 2 : null, person: (childPrice != null ? w.adults : people) || null, adult: w.adults }
    if ((guests || kidsFree) && showPer && showPer !== price.per) notes.push(`the price is not shown per ${showPer}, because not everyone pays`)
    else if (showPer && showPer !== price.per && !(showPer === 'person' && price.per === 'adult')) {
      const from = inAll[price.per]
      const to = inAll[showPer]
      // A total that holds children has no price per couple.
      if (from && to && !(price.per === 'total' && showPer === 'couple' && w.children)) {
        const total = price.amount * from + (showPer === 'total' ? childTotal : 0)
        price = { amount: Math.round(total / to), per: showPer }
        line += ` Shown as ${rupees(price.amount)} ${perText(price)}.`
      } else notes.push(`the price is not shown ${showPer === 'total' ? 'as a total' : `per ${showPer}`}: it does not divide that way, please type that amount`)
    }
    if (childPrice) line += ` Child: ${rupees(childPrice + margin - childOff)}${margin || childOff ? ` (${rupees(childPrice)}${margin ? ` + ${rupees(margin)}` : ''}${childOff ? ` - ${rupees(childOff)}` : ''})` : ''}.`
    if (childPrice === 0) {
      line += ' Child: free.'
      if (w.children) notes.push(`${w.children === 1 ? 'the child goes' : 'the children go'} free: what that costs you is not in the price`)
    }
  }
  // "Bhutan Together, October 2026" is the name of one departure, not of this customer's trip.
  const name = w.title ?? trip?.title ?? null
  const dated = /[\s,(|:-]*\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?,?\s+20\d\d\b\)?/i
  const title = name && dated.test(name) ? shortTitle(name.replace(dated, '')) : w.title && shortTitle(w.title)
  const mixed = picked?.notes.some((n) => n.includes('(used a')) || w.hotels.length > 0
  const noClass = (l: string[]) => (mixed ? l.map((x) => x.replace(/\s*\bin [345][- ]?star hotels?\b/gi, '').replace(/\b[345][- ]?star /gi, '')) : l)
  // Our own plans abroad: the taxes on top are always named.
  const taxed = [...w.inclusions, ...w.exclusions].some((x) => /\bgst\b|\btcs\b/i.test(x))
  // What the site prints for a saved trip whose lists nobody touched, so the draft can show it.
  const sameRoute = !trip || w.days.length === 0 || (days.length === trip.days.length && days.every((d, i) => (d.stay ?? '') === (trip.days[i].stay ?? '')))
  const savedInc = (trip?.inclusions ?? []).filter((x) => sameRoute || !/\bnights?\b/i.test(x))
  const dinners = (l: { meals?: string | null }[]) => l.filter((d) => /dinner/i.test(d.meals ?? '')).length
  const dinnerGone = trip && w.days.length > 0 && dinners(days) < dinners(trip.days)
  const typedInc = !dinnerGone ? w.inclusions : (w.inclusions.length ? w.inclusions : savedInc).flatMap((x) =>
    (!/dinner|half board/i.test(x) || /gala|on request/i.test(x) ? [x] : /breakfast/i.test(x) ? ['Daily breakfast'] : []))
  const lists = mealLists(days, noClass(typedInc), k && w.exclusions.length > 0 && !taxed ? [...w.exclusions, '5% GST and 2% TCS'] : w.exclusions)
  // In a total for everyone the child is in it; free is still worth saying.
  const childLine = childPrice !== 0 && kidsFree ? `${kidsFree} of the ${w.children} children travels free.` : childPrinted === null || !w.price ? null : childPrinted === 0 ? 'Child price: free.' : price?.per === 'total' && w.price.per !== 'total' ? null : `Child price: ${rupees(childPrinted)} per child.`
  // Every line TEAM's changes put into a saved day is in the PDF, so the draft shows it.
  const old = new Set((trip?.days ?? []).flatMap((d) => (d.text ?? '').split('\n').map((l) => l.trim())))
  return {
    added: (l) => trip !== null && !old.has(l),
    lists: { inclusions: lists.inclusions.length ? lists.inclusions : savedInc, exclusions: lists.exclusions.length ? lists.exclusions : trip?.exclusions ?? [] },
    days, price: line, notes: [...notes, ...(picked?.notes ?? []), ...(k ? repeatedSights(days, k) : [])],
    body: {
      ...fields, price, title, ...lists,
      // The class is a heading of the PDF: not over hotels of another class.
      tier: picked && mixed ? null : w.tier,
      hotels: noHotels ? [] : picked?.hotels ?? w.hotels,
      notes: [childLine, w.notes, picked && 'Hotels are as listed or similar, subject to availability.'].filter(Boolean).join('\n') || null,
    },
  }
}

/** "6 day 7 night" is no trip: ask which, never pick. */
function daysAgainstNights(text: string): string | null {
  const one = (re: RegExp) => { const all = new Set([...text.matchAll(re)].map((m) => Number(m[1]))); return all.size === 1 ? [...all][0] : null }
  const nights = one(/\b(\d{1,2})\s*-?\s*(?:nights?\b|raat\b|n(?![a-z]))/gi)
  const days = one(/(?:\b|n)(\d{1,2})\s*-?\s*(?:days?\b|din\b|d(?![a-z]))/gi)
  if (nights === null || days === null || days === nights + 1) return null
  return `You wrote ${days} days and ${nights} nights. Is it ${days - 1} nights / ${days} days or ${nights} nights / ${nights + 1} days?`
}

/** Dinners on the days must not stand under "not included", nor be missing from the list. */
export function mealLists(days: DayFields[], inclusions: string[], exclusions: string[]): { inclusions: string[]; exclusions: string[] } {
  const on = days.flatMap((d, i) => (/dinner/i.test((d.meals ?? '').replace(/[^,]*\bon request\b[^,]*/gi, '')) ? [i + 1] : []))
  if (on.length === 0 || inclusions.length === 0) return { inclusions, exclusions }
  const named = inclusions.some((x) => /dinner|half board|full board|all meals/i.test(x) && !/gala/i.test(x))
  const line = on.length >= days.length - 1 ? 'Dinner every night' : `Dinner on day ${on.join(', ').replace(/, (\d+)$/, ' and $1')}`
  const at = inclusions.findIndex((x) => /breakfast/i.test(x)) + 1
  return {
    inclusions: named ? inclusions : [...inclusions.slice(0, at), line, ...inclusions.slice(at)],
    exclusions: [...new Set(exclusions.map((x) => (/\b(dinners?|meals?)\b/i.test(x) && !/gala/i.test(x) ? 'Meals not listed as included' : x)))],
  }
}

const CHILD_PRICE = /^Child price: .*$/m
const childPriceIn = (notes: string | null): string | null => CHILD_PRICE.exec(notes ?? '')?.[0] ?? null

/** "Total ₹1,28,000 + 5% GST ₹6,400 + 2% TCS ₹2,560 = *₹1,36,960 to pay*" */
function billText(b: Bill, named: boolean): string {
  const taxes = [b.gst !== null && `5% GST ${rupees(b.gst)}`, b.tcs !== null && `2% TCS ${rupees(b.tcs)}`].filter(Boolean)
  const inside = b.included.length ? ` (${b.included.join(' and ')} included)` : ''
  if (!taxes.length) return named && !inside ? '' : `Total ${rupees(b.total)}${inside}`
  return `Total ${rupees(b.total)}${inside} + ${taxes.join(' + ')} = *${rupees(grandTotal(b))} to pay*`
}

/** The draft as TEAM reads it on the phone. Safe to forward: no cost, no margin, no remarks. */
export function draftText(s: Pick<Shown, 'body' | 'days' | 'lists' | 'added'>, place: string): string {
  const b = s.body
  const nights = s.days.length - 1
  const people = [[b.adults, 'adult', 'adults'], [b.children, 'child', 'children'], [b.infants, 'infant', 'infants']] as const
  const head = [
    `*Draft: ${place}, ${nights} nights / ${nights + 1} days*`,
    b.title && b.title.toLowerCase() !== place.toLowerCase() && shortTitle(b.title),
    [b.customerName, b.startDate && `${dayMonth(dayAt(b.startDate, 0))} to ${dayMonth(dayAt(b.startDate, nights), true)}`,
      people.filter(([n]) => n).map(([n, one, many]) => `${n} ${n === 1 ? one : many}`).join(', ')].filter(Boolean).join(' | '),
    b.price && [`${rupees(b.price.amount)} ${perText(b.price)}`, childPriceIn(b.notes)?.replace(/\.$/, '')].filter(Boolean).join(' | '),
    b.price && b.bill && billText(b.bill, b.price.per === 'total'),
  ].filter(Boolean).join('\n')
  const hotels = b.hotels.map((h) => `- ${h.place ? `${h.place}${h.nights ? ` ${h.nights}N` : ''}: ` : ''}${h.name}`).join('\n')
  const body = s.days.map((d, i) => [
    `*Day ${i + 1}${b.startDate ? ` (${dayMonth(dayAt(b.startDate, i))})` : ''}: ${stopsOf(d.title)[0] ?? d.title ?? ''}*`,
    ...stopsOf(d.text, s.added).map((x) => `- ${x}`),
    ...(d.meals ? [`Meals: ${d.meals}`] : []),
    ...(d.stay ? [`Night: ${d.stay}`] : []),
  ].join('\n')).join('\n\n')
  const notes = b.notes?.split('\n').filter((n) => !n.startsWith('Hotels are as listed') && !(b.price && CHILD_PRICE.test(n))).join('\n')
  // In the draft too: a wrong line here would first be seen by the customer.
  const list = (name: string, lines: string[]) => lines.length > 0 && `*${name}*\n${lines.map((x) => `- ${x}`).join('\n')}`
  return [head, body, notes, hotels && `*Hotels (or similar)*\n${hotels}`, list('Included', s.lists.inclusions), list('Not included', s.lists.exclusions)].filter(Boolean).join('\n\n')
}

/** WhatsApp refuses a text over 4096 characters: a long draft goes out in parts, whole days each. */
export function draftParts(text: string): string[] {
  const parts: string[] = []
  for (const block of text.split('\n\n').map((b) => b.slice(0, 3900))) {
    const last = parts.length - 1
    if (last >= 0 && parts[last].length + block.length + 2 < 3900) parts[last] += `\n\n${block}`
    else parts.push(block)
  }
  return parts
}

/** "undo", "undo karo": the draft before the last one, exactly, with no model in between. */
export function isUndo(text: string): boolean {
  if (/^\s*(?:nahi+n?\s+)?(?:yaar\s+)?(?:wapas\s+)?(?:pehle|pahle)\s+(?:jaisa|wala)\s+(?:hi\s+)?(?:kar|rakh)\s*(?:do|de|dena|o)?[\s.!]*$/i.test(text)) return true
  return /^\s*(?:please\s+)?(?:undo|revert)(?:\s+(?:karo|kar ?do|kardo|it|that|this|the|last|change|please|pls))*[\s.!]*$/i.test(text)
}

/** The drafts and PDFs TEAM can go back through, newest last. An undo takes the newest off. */
function history(thread: ThreadLine[]): Work[] {
  const out: Work[] = []
  let undoing = false
  for (const l of thread) {
    if (l.who === 'team') undoing = isUndo(l.text)
    if (!l.sent) continue
    if (undoing) out.pop()
    else if (JSON.stringify(out[out.length - 1]) !== JSON.stringify(l.sent)) out.push(l.sent)
    undoing = false
  }
  return out
}

/** Towns they leave and come back to, for a trip we have no drive times for. */
function returnsTo(days: DayFields[]): string[] {
  const stops = days.map((d) => d.stay).filter((s, i, all): s is string => Boolean(s) && s !== all[i - 1])
  return [...new Set(stops.filter((s, i) => stops.indexOf(s) < i))]
}

/** "day 2 names Krabi, but they sleep in Phuket before and after it". */
function farFromBed(days: DayFields[]): string[] {
  const towns = [...new Set(days.map((d) => d.stay?.trim()).filter((s): s is string => Boolean(s)))]
  return days.flatMap((d, i) => {
    const near = [days[i - 1]?.stay, d.stay].map((s) => s?.trim().toLowerCase())
    return towns.filter((t) => i > 0 && !near.includes(t.toLowerCase()) && new RegExp(`\\b${t.replace(/[^\w ]/g, '.')}\\b`, 'i').test(`${d.title ?? ''} ${d.text ?? ''}`))
      .map((t) => `day ${i + 1} goes to ${t}, but the nights before and after it are elsewhere: check that it can be done`)
  })
}

function missingIn(w: Work, known: boolean, declined: Detail[]): string[] {
  const no = (d: Detail) => declined.includes(d)
  return [
    ...(!w.customerName && !no('name') ? ["customer's name"] : []),
    ...(!w.startDate && !no('date') ? ['start date'] : []),
    ...(!w.adults && !no('travellers') ? ['number of adults and children'] : []),
    ...(!w.price && !no('price') ? ['our cost, per person or total (I add the margin)'] : []),
    ...(known && !w.tier && !w.noHotels && w.hotels.length === 0 && !no('hotels') ? ['hotel class, 3, 4 or 5 star (3 and 4 are both shown)'] : []),
  ]
}

function draftNote(s: Shown, missing: string[], look: string[]): string {
  return [
    s.price,
    missing.length > 0 && `Still needed: ${missing.join(', ')}.`,
    ...(look.length > 0 ? [`Please look:\n${look.map((x) => `- ${x.replace(/\.$/, '')}`).join('\n')}`] : []),
    missing.length > 0
      ? 'Send these with any changes, or say *ok* and I make the PDF without them.'
      : 'Type any change, or say *ok* for the PDF.',
  ].filter(Boolean).join('\n\n')
}

/** Reads the chat and decides: nothing to do, a question, a draft, or a PDF. No WhatsApp in here. */
export async function itineraryTurn(chat: ThreadLine[], deps: TurnDeps): Promise<TurnResult> {
  const thread = chat.map((l) => (l.who === 'team' ? { ...l, text: plainAmounts(l.text) } : l))
  const today = (deps.now ?? new Date()).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  const [trips, knowledge] = await Promise.all([deps.trips(), deps.knowledge?.() ?? []])
  const weekday = new Date(`${today}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' })
  const line = (l: ThreadLine) => `${l.who === 'team' ? 'TEAM' : 'BOT'}: ${l.text}`
  const transcript = thread.map((l) => `${line(l)}${l.sent ? ` made from ${JSON.stringify(l.sent, (_k, v) => v ?? undefined)}` : ''}`).join('\n\n')
  const teamText = thread.filter((l) => l.who === 'team').map((l) => l.text).join('\n')
  const tripById = (id: number | null) => trips.find((t) => t.id === id) ?? null
  const shown = (w: Work) => show(w, tripById(w.tripId), knowledgeFor(knowledge, w.destination), deps.margin ?? 0)
  const ratesFor = (w: Pick<Work, 'destination' | 'tripId'>) => deps.rates?.(knowledgeFor(knowledge, w.destination)?.place ?? tripById(w.tripId)?.country ?? w.destination) ?? null

  const at = thread.findLastIndex((l) => l.sent)
  const last = thread[at]?.sent ?? null
  const pdfOut = thread.some((l) => l.text === PDF_SENT)
  const lastIsPdf = thread[at]?.text === PDF_SENT

  const makePdf = async (w: Work, changed: string | null): Promise<TurnResult> => {
    try {
      const { body, notes } = shown(w)
      // What TEAM has not read under a draft yet, such as a hotel of another class.
      const known = last ? shown(last).notes : []
      return { kind: 'pdf', result: await deps.make(body), sent: w, changed, childPrice: childPriceIn(body.notes), look: notes.filter((n) => !known.includes(n)) }
    } catch (err) {
      if (err instanceof SiteRefusal) return { kind: 'text', text: `I could not make the PDF: ${err.message}` }
      throw err
    }
  }
  // "ok" under a draft prints exactly that draft: no model in between.
  if (last && !lastIsPdf && thread.slice(at + 1).filter((l) => l.who === 'team').length === 1 && isApproval(thread[thread.length - 1].text)) {
    return makePdf(last, null)
  }

  // A bare "ok" under a list of ways to meet a budget names none of them.
  const before = thread[thread.length - 2]
  if (last && before?.who === 'bot' && /^(?:Client's budget|Ways to bring)/m.test(before.text) && isApproval(thread[thread.length - 1].text)) {
    return { kind: 'text', text: 'Which one? Type it as it stands in the list, for example "3 star" or "margin 3000". For the PDF of the draft as it is, type "pdf without changes".' }
  }
  if (last && isUndo(thread[thread.length - 1].text)) {
    const before = history(thread.slice(0, -1)).at(-2)
    if (!before) return { kind: 'text', text: 'There is no earlier draft to go back to. Tell me what to change.' }
    const s = shown(before)
    const known = knowledgeFor(knowledge, before.destination) !== null
    return {
      kind: 'draft', sent: before, text: draftText(s, before.destination ?? before.title ?? 'Your trip'),
      note: `Changed: your last change is taken back, all of it.\n\n${draftNote(s, missingIn(before, known, []), [...(before.warning ? [before.warning] : []), ...s.notes])}`,
    }
  }

  const json = async (system: string, user: string): Promise<string> => {
    const raw = await deps.ask(system, user)
    return parseModelRequest(raw) ? raw : deps.ask(system, `${user}\n\n(Reply with the JSON object only.)`)
  }
  const read = async (open = ''): Promise<ParsedRequest> => {
    const p = parseModelRequest(await json(itineraryPrompt(trips, `${weekday} ${today}`, open, knowledge.map((k) => k.place)), transcript))
    if (!p) throw new Error('the model returned no JSON')
    return p
  }
  const editPlan = async (trip: SiteTrip | null, base: Work | null, nudge = ''): Promise<PlanEdit> => {
    const plan = planOf(trip, base)
    const k = knowledgeFor(knowledge, base?.destination ?? trip?.country)
    // Our own lines right after a draft or PDF describe it: they belong to the earlier part.
    let from = base ? at + 1 : 0
    while (base && thread[from]?.who === 'bot') from++
    const text = (l: ThreadLine[]) => l.map(line).join('\n\n')
    const chat = (base ? `EARLIER\n${text(thread.slice(0, from))}\n\nNEW\n${text(thread.slice(from))}` : text(thread)) + nudge
    const e = parsePlanEdit(await deps.ask(editPrompt(plan, k), chat), plan)
      ?? parsePlanEdit(await deps.ask(editPrompt(plan, k), `${chat}\n\n(Reply with the JSON object only, days numbered 1 to ${plan.raw.length}, order null or with every day once.)`), plan)
    if (!e) throw new Error('the model returned no usable plan edit')
    return e
  }
  const planTrip = async (k: Knowledge, nights: number, startDate: string | null): Promise<TripPlan> => {
    const ours = trips.filter((t) => t.country.toLowerCase() === k.place.toLowerCase()).map(fullTrip).join('\n\n')
    const chat = `${thread.map(line).join('\n\n')}\n\n(Plan ${nights} nights, ${nights + 1} days.)`
    let wrong = ''
    for (let i = 0; i < 2; i++) {
      const plan = parsePlan(await deps.ask(planPrompt(k, ours, `${weekday} ${today}`), wrong ? `${chat}\n\n(Your last answer was not usable: ${wrong}.)` : chat), nights, k)
      if (typeof plan === 'string') { wrong = plan; continue }
      const rough = roughCoast(plan.days.map((d) => d.stay), k.place, startDate, teamText)
      if (!rough) return plan
      if (i) return { ...plan, team: [rough, ...plan.team] }
      wrong = `${rough}. Plan the beach nights on the good coast instead`
    }
    throw new Error(`no usable plan: ${wrong}`)
  }

  // Once a draft is out any message may touch the plan, so both readings run at once: no added wait.
  const early = last ? editPlan(tripById(last.tripId), last).catch((err: unknown) => ({ err })) : null
  // One small question beside the big one, so no added wait. Its answer counts only when every figure was typed.
  const newText = plainAmounts(last ? thread.slice(at + 1).filter((l) => l.who === 'team').map((l) => l.text).join('\n') : teamText)
  // The first message with one amount in it has a price and nothing on top.
  const ofChild = /\b(?:baby|infant|bachch\w*|kids?|child\w*)\b/i.test(newText)
  const sums = amountsIn(newText).filter((n) => n >= 100 && !(n >= 2020 && n <= 2099)).length
  const keeper = last?.extras?.length || sums > (last || ofChild ? 0 : 1) || (ofChild && /%/.test(newText)) ? (async () => {
    const now = last?.extras ?? []
    const user = `NOW\n${JSON.stringify(now)}\nTrip price: ${JSON.stringify(last?.price ?? null)}, travellers: ${JSON.stringify({ adults: last?.adults, children: last?.children, infants: last?.infants })}, one child costs: ${last?.kids ? JSON.stringify(last.kids) : last?.childPrice ?? 'not given apart'}, discount: ${JSON.stringify(last?.discount ?? null)}\n\nBEFORE\n${thread.slice(0, last ? at + 1 : -1).filter((l) => l.who === 'team' || !l.sent).slice(-6).map(line).join('\n').slice(-3000)}\n\nNEW\n${last ? thread.slice(at + 1).filter((l, i, all) => l.who === 'team' || all.slice(0, i).some((x) => x.who === 'team')).map(line).join('\n') : thread[thread.length - 1].text}`
    return parseExtras(await deps.ask(extrasPrompt(), user), now, amountsIn(newText), (last?.adults ?? 0) + (last?.children ?? 0), [...newText.matchAll(/(\d+(?:\.\d+)?)\s*(?:%|per\s?cent|pct)/gi)].map((m) => Number(m[1])), amountsIn(teamText))
  })().catch(() => null) : Promise.resolve(null)
  let parsed = await read()
  if (parsed.budget && last) parsed.intent = 'make'
  if (parsed.intent === 'answer') {
    // Read again with the full text of what is asked about in view.
    const about = tripById(parsed.tripId)
    const k = knowledgeFor(knowledge, parsed.destination ?? last?.destination ?? about?.country) ?? (about ? null : knowledge[0])
    const open = [about && fullTrip(about), k && `KNOWLEDGE about ${k.place}\n${k.text}`].filter(Boolean).join('\n\n')
    if (open) {
      const again = await read(open)
      if (again.intent === 'answer') parsed = again
    }
    return { kind: 'text', text: parsed.answer! }
  }
  if (parsed.intent === 'none') {
    // A question must not meet silence: read it once more with our facts in view.
    const k = knowledgeFor(knowledge, last?.destination) ?? knowledge[0]
    if (!last || !k || !/\?|\b(kitna|kitne|kya|kab|kaise|how|what|which|when)\b/i.test(thread[thread.length - 1].text)) return { kind: 'none' }
    const again = await read(`KNOWLEDGE about ${k.place}\n${k.text}`)
    return again.intent === 'answer' ? { kind: 'text', text: again.answer! } : { kind: 'none' }
  }

  const base = last && !parsed.replan && (parsed.tripId === null || parsed.tripId === last.tripId) ? last : null
  if (base) parsed.tripId = base.tripId
  const k = knowledgeFor(knowledge, base?.destination ?? parsed.destination ?? tripById(parsed.tripId)?.country)
  const askedSaved = !parsed.replan && (parsed.saved || /\bsaved\b/i.test(teamText))
  const planned = !base && k !== null && parsed.days.length === 0 && !askedSaved
  if (planned) Object.assign(parsed, { tripId: null, destination: k.place })
  const saved = tripById(parsed.tripId)
  // Days for a saved trip are a change to it, whatever the first reading made of them.
  if (saved && parsed.days.length > 0) parsed.planChange = true
  // Something paid on top has to move from one list to the other.
  if (saved && !base && (parsed.extras?.length || extrasIn(teamText).length)) parsed.planChange = true
  let unread: string | null = null
  const said = thread[thread.length - 1].text
  const rates = ratesFor(base ?? { destination: parsed.destination, tripId: parsed.tripId })
  const noted: string[] = []
  // What the client wants to pay is no price yet: we say what can be done for it.
  const budget = parsed.budget && (parsed.budget.amount ? amountsIn(said).includes(parsed.budget.amount) : true)
    && /\b(?:client|customer|guest|party|they|unka|unko|woh?|budget|afford|possible|cheaper|sasta|kam|reduce|lower|can we|kya|kaise|ho sak\w*|kar sak\w*|what can)\b|\?/i.test(said) ? parsed.budget : null
  const once = (n: number) => amountsIn(said).filter((x) => x === n).length < 2
  if (budget?.amount && once(budget.amount)) {
    if (parsed.price?.amount === budget.amount) Object.assign(parsed, { price: null, finalPrice: false })
    if (parsed.margin === budget.amount) parsed.margin = null
  }
  if (budget) parsed.questions = parsed.questions.filter((x) => !/\b(?:price|cost|budget|margin|per person|total|hotels?|class|star|nights?)\b/i.test(x))
  // Our own estimate, copied by the reading: it is worked out again below.
  if (base?.estimated && parsed.price && !amountsIn(said).includes(parsed.price.amount)) parsed.price = null
  const group = (parsed.adults ?? base?.adults ?? 2) + (parsed.children ?? base?.children ?? 0) || 2
  if (parsed.margin && parsed.price?.amount === parsed.margin && once(parsed.margin)) parsed.price = null
  if (rates && !parsed.finalPrice) {
    const guess = estimateCost(rates, {
      nights: parsed.nights ?? base?.nights ?? tripById(parsed.tripId)?.nights ?? 4, adults: parsed.adults ?? base?.adults ?? 2, tier: costTier(parsed.tier ?? base?.tier),
    })?.adult ?? 0
    // "6000 pp" for five nights can only be what TEAM wants to earn.
    const heads = (per: string) => ({ total: group, couple: 2 })[per] ?? 1
    const asksWhich = parsed.questions.some((x) => /\b(?:price|cost|margin|per person|total)\b/i.test(x))
    const single = amountsIn(said).filter((n) => n >= 500 && !(n >= 2020 && n <= 2099) && n !== budget?.amount)
    const p = parsed.price ?? (asksWhich && !parsed.margin && single.length === 1 ? { amount: single[0], per: 'person' as const } : null)
    const each = p ? p.amount / heads(p.per) : 0
    if (p && !parsed.margin && amountsIn(said).includes(p.amount) && each < guess * 0.6) {
      if (clausesOf(said).some((c) => amountsIn(c).includes(p.amount) && /\b(?:cost|costs|net|rate)\b/i.test(c))) noted.push(`${rupees(p.amount)} ${perText(p)} is far below our own estimate of ${rupees(guess)} per person: is the cost right?`)
      else {
        noted.push(`I read ${rupees(p.amount)} as your margin, since the trip costs far more: if it is our cost, type "cost" with it`)
        Object.assign(parsed, { margin: Math.round(each), marginTotal: false, price: null })
        parsed.questions = parsed.questions.filter((x) => !/\b(?:price|cost|margin|per person|total)\b/i.test(x))
      }
    }
  }
  const marginTyped = parsed.margin
  if (parsed.margin && parsed.marginTotal) parsed.margin = Math.round(parsed.margin / group)
  if (parsed.price && !amountsIn(teamText).includes(parsed.price.amount) && base) {
    parsed.price = null
    unread = 'I could not read the new price for certain, please type it in full, like 120000'
  }
  // "final" with no amount of its own must not turn our cost into the customer's price.
  if (base && parsed.finalPrice && !base.finalPrice && !(parsed.price && amountsIn(said).includes(parsed.price.amount)) && !/margin/i.test(said)) {
    parsed.finalPrice = false
    if (/\bfinal\b/i.test(said) && amountsIn(said).some((n) => n >= 1000)) unread ??= 'I could not read the final price for certain, please type it in full, like 120000'
  }

  // "usko 7% discount" is for that one person.
  if (parsed.discount && !parsed.discount.per && /\b(?:usko|usse|use|uska|uske liye|isko|him|her)\b[^,.;\n]{0,25}\bdiscount\b|\bdiscount\b[^,.;\n]{0,15}\b(?:usko|uske liye|isko|(?:for|to) (?:him|her))\b/i.test(said)) parsed.discount.per = 'one'

  const dropped: string[] = [...noted]
  /** Paid for within a total agreed in this message: still to be named under Included. */
  let settled: Extra[] = []
  // Two extras in one message are easy to miss for the reading.
  // A car of 15000 and a child price of 15000 are two amounts.
  const readAs = [...(parsed.extras ?? []).map((x) => x.amount), ...[parsed.price?.amount, parsed.childPrice, parsed.margin, parsed.discount?.amount]
    .filter((n) => amountsIn(said).filter((x) => x === n).length < 2)]
  if (parsed.discount && !parsed.discount.percent && /\b(?:bachch\w*|kids?|child\w*)\b/i.test(said)) {
    const each = /\b(\d[\d,]*)\s+\1\b/.exec(said)
    const kids = parsed.children ?? last?.children
    if (each && kids && amountsIn(each[1])[0] === parsed.discount.amount) parsed.discount = { amount: parsed.discount.amount, per: 'one', times: kids }
  }
  const paidOn = await keeper
  if (paidOn?.child && !(parsed.childPrice && amountsIn(said).includes(parsed.childPrice))) parsed.childPrice = paidOn.child
  // The step that keeps the extras has read them for certain: no question about one of them.
  if (paidOn && !paidOn.unsure) parsed.questions = parsed.questions.filter((x) => !paidOn.list.some((e) => wordsShared(x, e)))
  // What a child pays is read: a question about it is answered.
  if (paidOn && !paidOn.unsure && (paidOn.kids || paidOn.child || paidOn.childOff)) parsed.questions = parsed.questions.filter((x) => !/\b(?:child\w*|kids?|baby|infant|year.?old)\b/i.test(x) || !/\b(?:price|cost|pay|rate|discount|charge\w*)\b/i.test(x))
  // Different prices: each child with their own. One price for all, typed later, ends that.
  const kids = paidOn?.kids ?? (paidOn?.child || paidOn?.childOff ? null : last?.kids ?? null)
  if (paidOn?.kids) {
    const all = paidOn.kids.reduce((a, g) => a + g.count, 0)
    const [c, i] = [parsed.children ?? last?.children ?? 0, parsed.infants ?? last?.infants ?? 0]
    Object.assign(parsed, { children: all, infants: c + i === all ? 0 : i, childPrice: null, freeKids: null })
    if (parsed.discount) Object.assign(parsed, { discount: null, noDiscount: true })
  }
  if (paidOn?.childOff && !paidOn.kids) {
    const kids = parsed.children || last?.children || parsed.infants || last?.infants || 1
    parsed.discount = { ...paidOn.childOff, amount: paidOn.childOff.amount ?? 0, per: 'one', times: kids, childOnly: true }
  }
  // In the first message there is nothing to mistake for a second one: what either reading saw counts.
  if (paidOn && !base) {
    const seen = [...(parsed.extras ?? []), ...extrasIn(said).filter((x) => !readAs.includes(x.amount))]
    paidOn.list.push(...seen.filter((x) => !paidOn.list.some((y) => y.amount === x.amount)))
  }
  if (paidOn) {
    paidOn.list = paidOn.list.filter((x) => (x.amount !== marginTyped && x.amount !== budget?.amount) || base?.extras?.some((y) => y.amount === x.amount) || !once(x.amount))
    if (budget && paidOn.agreed === budget.amount) paidOn.agreed = null
  }
  const more = paidOn ? [] : extrasIn(said).filter((x) => !readAs.includes(x.amount) && x.amount !== marginTyped && x.amount !== budget?.amount)
  // Named and counted by the step that does only this. A child's own price is not one of them.
  if (paidOn) parsed.extras = paidOn.list.filter((x) => x.withMargin || !(x.amount === parsed.childPrice && !base?.extras?.some((y) => y.amount === x.amount) && amountsIn(said).filter((n) => n === x.amount).length < 2) && x.amount !== parsed.price?.amount)
  if (more.length) parsed.extras = [...(parsed.extras ?? []), ...more]
  const some = Number(/\b(\d{1,2})\s*(?:log|logo|people|persons?|travell?ers)\s*(?:ka|ke|ko|only|hi)\b/i.exec(said)?.[1])
  const perHead = (parsed.extras ?? []).filter((x) => x.per === 'person' && amountsIn(said).includes(x.amount))
  if (!paidOn && some && perHead.length === 1) perHead[0].heads = some
  // "baby 15000 cost": a baby with a price of its own is counted as a child, or nobody pays it.
  if (parsed.childPrice && !(parsed.children ?? base?.children) && (parsed.infants ?? base?.infants)) Object.assign(parsed, { children: parsed.infants ?? base?.infants, infants: 0 })
  let edit: PlanEdit | null = null
  if (base) {
    const e = await early!
    if ('err' in e) throw e.err
    edit = e
    const length = planOf(saved, base).raw.length
    const longer = k && parsed.nights !== null && parsed.nights !== length - 1 && !e.days
    if (longer) {
      edit = await editPlan(saved, base, `\n\n(TEAM wants ${parsed.nights} nights, so ${parsed.nights! + 1} days instead of ${length}: add or remove days to get there, using KNOWLEDGE.)`)
    } else if ((parsed.planChange || e.changed) && !e.days && !e.inclusions && !e.exclusions && !e.question) {
      edit = await editPlan(saved, base, '\n\n(NEW does ask for a change to THE PLAN as it stands now. Make it, or ask your question.)')
    }
    // The change is made: a question about it from the other reading is out of date.
    if (edit.days || edit.inclusions || edit.exclusions) parsed.questions = []
    parsed.days = edit.days ?? base.days
    parsed.inclusions = edit.inclusions ?? base.inclusions
    parsed.exclusions = edit.exclusions ?? base.exclusions
    parsed.nights = null
    // Left out by the reading but not taken out by the team: it stays.
    const kept = (d: Detail) => !parsed.declined.includes(d)
    if (kept('date')) parsed.startDate ??= base.startDate
    if (kept('price')) {
      // A price typed in another basis is shown in that basis.
      if (!parsed.price || parsed.price.per === base.price?.per) parsed.showPer ??= base.showPer ?? null
      else if (parsed.showPer === base.showPer) parsed.showPer = null
      parsed.finalPrice ||= Boolean(base.finalPrice) && (!parsed.price || parsed.price.amount === base.price?.amount)
      parsed.price ??= base.price
      if (!kids) parsed.childPrice ??= base.childPrice ?? null
      parsed.margin ??= base.margin ?? null
      parsed.free ??= base.free ?? null
      parsed.freeKids ??= base.freeKids ?? null
      // What stands on top of the price is from this message or from the last draft, never from an older line.
      const now = amountsIn(said)
      const fresh = (parsed.extras ?? []).filter((x) => now.includes(x.amount) && !base.extras?.some((y) => y.amount === x.amount) && x.amount !== parsed.price?.amount)
      const { out, unclear } = extrasOut(said, base.extras ?? [], fresh, (base.adults ?? 0) + (base.children ?? 0))
      if (paidOn) dropped.push(...extrasMoved(base.extras ?? [], parsed.extras ?? []))
      else for (const x of out) dropped.push(`${rupees(x.amount)}${x.what ? ` (${x.what})` : ''} is out of the price`)
      if (unclear && !paidOn) dropped.push(`I kept the earlier extras (${base.extras!.map((x) => `${x.what ?? ''} ${rupees(x.amount)}`.trim()).join(', ')}): if one of them is replaced, type "remove" and its amount`)
      if (!paidOn) parsed.extras = [...(base.extras ?? []).filter((x) => !out.includes(x)), ...fresh]
      const { percent, amount } = parsed.discount ?? {}
      if (parsed.discount && !now.includes(percent || amount || 0) && JSON.stringify(parsed.discount) !== JSON.stringify(base.discount)) parsed.discount = null
      // A new price is the price: an earlier discount was on the old one.
      const off = parsed.noDiscount || /\bdiscount\b[^,.;\n]{0,15}\b(?:cancel|hata\w*|remove|nahi+n?|mat|band)\b|\b(?:cancel|remove|no|without|bina)\b[^,.;\n]{0,15}\bdiscount\b/i.test(said)
      if (off && !paidOn?.childOff) parsed.discount = null
      else if (parsed.price?.amount === base.price?.amount) parsed.discount ??= base.discount ?? null
      else if (base.discount && !now.includes(base.discount.percent || base.discount.amount) && JSON.stringify(parsed.discount ?? base.discount) === JSON.stringify(base.discount)) {
        parsed.discount = null
        dropped.push('the earlier discount is not taken off the new price: type it again if it stays')
      }
      // "total 1,24,000 hona chahiye": what they typed for everyone is what stands, nothing on top or off.
      const whole = /\btotal\s+(?:price\s+|amount\s+|ab\s+|sirf\s+|only\s+)?(?:rs\.?\s*|₹\s*)?(\d[\d,.]*\s*(?:k|lakhs?|lacs?|l)?)(?![\d,.a-z])(?!\s*(?:extra|jod|add|discount|off|kam|per\b|pp\b|each|people|persons?|log|adults?|pax|nights?|days?))/i.exec(said)
      // "final 5,75,000 pe baat ho gayi", "5,75,000 me sab included": the same, when it is near the total shown.
      const group = shown({ ...base, showPer: 'total' }).body.price
      const deal = budget ? [] : [said, ...clausesOf(said)].filter((c) => /\bfinal\b|\bpe baat\b|\bpe done\b|\bdeal\b|\block(?:ed)?\b|\btay\b|\bsab (?:kuch )?(?:included?|mila)|\ball inclusive\b/i.test(c) && !/\b(?:costs?|net|per person|pp|each|discount)\b/i.test(c))
      const agreed = group?.per === 'total' ? deal.flatMap(amountsIn).find((n) => Math.abs(n - group.amount) < group.amount * 0.2) : undefined
      const fixed = agreed ?? paidOn?.agreed ?? undefined
      const sum = fixed ?? (whole && !budget ? amountsIn(whole[1])[0] : 0)
      if (sum >= 10_000 && base.price) {
        const seen = shown({ ...base, showPer: 'total' }).body.price
        const everyone = shown({ ...base, showPer: 'total', finalPrice: true, extras: null, discount: null }).body.price
        if (base.price.amount !== sum || base.price.per !== 'total' || parsed.extras?.length || parsed.discount || fixed) {
          if (unread?.startsWith('I could not read the final price')) unread = null
          if (fixed || (base.finalPrice && !/\b(?:cost|net)\b/i.test(said))) parsed.finalPrice = true
          else if (!/\b(?:cost|net)\b/i.test(said) && (base.price.per !== 'total' || /chahiye|dikha|round|customer/i.test(said))
            && seen?.per === 'total' && (everyone?.per !== 'total' || Math.abs(sum - seen.amount) < Math.abs(sum - everyone.amount)) && Math.abs(sum - seen.amount) < seen.amount * 0.15) {
            parsed.finalPrice = true
            dropped.push('I took that total as what the customer pays, with no margin added: if it is our cost, type "cost" with it')
          }
          if (parsed.extras?.length || parsed.discount) dropped.push('the total you typed is printed as it is: no extra on top, no discount off')
          settled = parsed.extras ?? []
          Object.assign(parsed, { price: { amount: sum, per: 'total' }, extras: null, discount: null, showPer: null })
        }
      }
    }
    // Our estimate was only carried along to compare: the trip as it is now gets its own.
    if (base.estimated && parsed.price === base.price) parsed.price = null
    if (kept('name')) parsed.customerName ??= base.customerName
    if (kept('travellers')) {
      parsed.adults ??= base.adults
      parsed.children ??= base.children
      parsed.infants ??= base.infants
    }
    if (kept('hotels') && parsed.hotels.length === 0) parsed.hotels = base.hotels
    // "add Royal Palm in Port Town" reads like a sight: a hotel of our list is a hotel.
    const lastSaid = thread[thread.length - 1].text
    const same = (a: string, b: string) => a.toLowerCase().includes(b.toLowerCase()) || b.toLowerCase().includes(a.toLowerCase())
    for (const h of k ? hotelsIn(lastSaid, k) : []) {
      if (parsed.hotels.some((x) => same(x.name, h.name))) continue
      parsed.hotels = [...parsed.hotels.filter((x) => !x.place || !samePlace(x.place, h.place!)), h]
    }
    parsed.tier ??= base.tier
    // The reading copies the old title: only one TEAM typed beats the title made for the new days.
    const typed = parsed.title && parsed.title !== base.title && teamText.toLowerCase().includes(parsed.title.toLowerCase())
    if (!typed) parsed.title = (edit.days && edit.title) || base.title
    parsed.destination = base.destination
  } else if (saved && parsed.planChange) {
    edit = await editPlan(saved, null)
    parsed.days = edit.days ?? []
    parsed.inclusions = edit.inclusions ?? []
    parsed.exclusions = edit.exclusions ?? []
    if (edit.days) parsed.title ??= edit.title ?? null
    if (edit.question && !edit.days) parsed.questions = [edit.question]
  }

  if (parsed.nights === null && parsed.days.length === 0 && !base) {
    const said = new Set([...teamText.matchAll(/\b(\d{1,2})\s*(?:nights?\b|n(?![a-z]))/gi)].map((m) => Number(m[1])))
    if (said.size === 1) parsed.nights = [...said][0]
  }
  // "keep 8N" is the answer our own length question offers: taken literally, never re-read.
  const keep = Number(/\bkeep\s+(?:the\s+)?(\d{1,2})\s*n/i.exec(thread[thread.length - 1].text)?.[1])
  if (keep && !base && !planned) {
    const now = tripById(parsed.tripId)
    const fits = now?.nights === keep ? now : trips.find((t) => t.nights === keep && t.country === now?.country)
    if (fits) Object.assign(parsed, { tripId: fits.id, nights: keep, days: [], questions: [] })
  }
  // "saved sri lanka 5N", and only one saved trip there has 5 nights: that is the one, whatever the reading made of it.
  const meant = tripById(parsed.tripId)
  if (!base && !planned && meant?.nights !== parsed.nights && parsed.days.length === 0 && parsed.nights && (meant || parsed.destination)) {
    const place = (meant?.country ?? parsed.destination)!.toLowerCase()
    const fit = trips.filter((t) => t.country.toLowerCase() === place && t.nights === parsed.nights && !t.draft && !/_copy\s*$/i.test(t.title))
    if (fit.length === 1) {
      parsed.tripId = fit[0].id
      parsed.questions = parsed.questions.filter((x) => !/\b(?:trips?|extra days?|which days?|keep \d+N)\b/i.test(x))
    }
  }
  parsed.startDate = nextSuchDate(parsed.startDate, teamText, today)

  if (base && !base.noHotels && !/\bhotels?\b|\bskip\b/i.test(said)) parsed.declined = parsed.declined.filter((x) => x !== 'hotels')
  const declined = parsed.declined
  const asked = thread.some((l) => l.who === 'bot' && (l.sent || l.text === PDF_SENT || /Customer's name|Hotel names|Hotel class/.test(l.text)))
  let remarks: string[] = []
  if (planned) {
    const past = parsed.startDate !== null && parsed.startDate < today ? pastDate(parsed.startDate) : null
    const unclear = thread.some((l) => l.who === 'bot') ? null : daysAgainstNights(teamText)
    if (unclear) parsed.questions = [unclear, ...parsed.questions.filter((x) => !/night|day/i.test(x))]
    const open = [...(parsed.nights ? [] : ['How many nights?']), ...(parsed.skip ? [] : parsed.questions), ...(past ? [past] : [])]
    if (open.length > 0) return { kind: 'text', text: questionText({ questions: [...open, ...missingDetails(rates ? { ...parsed, declined: [...parsed.declined, 'price'] } : parsed, null, asked, true)], canSkip: false }) }
    await deps.planning?.(`Planning ${parsed.nights} nights in ${k.place}. The draft comes in under a minute.`)
    const plan = await planTrip(k, parsed.nights!, parsed.startDate)
    parsed.days = plan.days
    parsed.title ??= plan.title
    parsed.inclusions = withUsual(parsed.inclusions, plan.inclusions)
    if (!parsed.inclusions.some((x) => /\b(?:vehicle|cars?|coach|van|transfers?|transport\w*|driver)\b/i.test(x)) && !/\b(?:no|without|bina)\b[^,.;\n]{0,15}\b(?:car|cab|vehicle|transfers?|transport)\b/i.test(teamText)) parsed.inclusions = [...parsed.inclusions, 'Airport transfers and sightseeing by private air-conditioned vehicle with driver']
    parsed.exclusions = parsed.exclusions.length ? parsed.exclusions : plan.exclusions
    remarks = plan.team
  } else {
    // A draft is out: what it lacks is listed under it. A change is not the time to ask again.
    const q = questionsFor(base ? { ...parsed, declined: DETAILS } : rates ? { ...parsed, declined: [...parsed.declined, 'price'] } : parsed, trips, teamText, today, asked, k !== null)
    if (q.questions.length > 0) return { kind: 'text', text: questionText(q) }
  }
  const warning = edit?.warning ?? (edit?.days ? null : base?.warning) ?? null
  // The first reading does not know what the plan step did: what that step reports as done is done.
  const doneWords = new Set(`${edit?.changed ?? ''} ${parsed.notes ?? ''}`.toLowerCase().match(/[a-z]{4,}/g)?.map((x) => x.replace(/s$/, '')) ?? [])
  const plainWord = /^(added|request|must|team|arrange|people|guests|with|from|hotel|hotels|room|night|nights|dinner|meal|meals|days|airport|price|discount)$/
  const unhandled = (base ? parsed.unhandled : null)?.split(/\s*;\s*/)
    .filter((x) => !(x.toLowerCase().match(/[a-z]{4,}/g) ?? []).some((w) => doneWords.has(w.replace(/s$/, '')) && !plainWord.test(w))).join('; ') || null
  // Who pays and how much is the first reading's part, whatever the plan step says of it.
  const undone = edit?.undone?.split(/\s*;\s*/).filter((x) => !/\bdiscount\b|\bprice\b|\bcost\b|\b(?:log|people|persons?|travell?ers?|adults?)\b[^.;]{0,12}\bfree\b|\bfree\b[^.;]{0,12}\b(?:log|people|persons?|travell?ers?|adults?)\b/i.test(x)).join('; ') || null
  // What the price fields took is done, whatever the other step says.
  const priced = (x: string) => (parsed.extras && /\bextra\b|\broom\b|\b\d{4,}\b/i.test(x)) || (parsed.freeKids && /\bchild|\byounge/i.test(x))
  const left = [unread, undone?.split('; ').filter((x) => !priced(x)).join('; ') || null, unhandled && !priced(unhandled) ? unhandled : null].flatMap((x) => x?.split(/(?<=[.;])\s+/) ?? [])
    // "the show only for 6" is done: the price and the list carry it.
    .filter((x) => !paidOn?.list.some((e) => e.heads && x.includes(String(e.heads)) && wordsShared(x, e)))
    .filter((x) => !/\bhandled (elsewhere|separately)\b/i.test(x) && !(edit?.inclusions && /\bincluded?\b/i.test(x))).join(' ') || null
  if (left) remarks.push(`Not done: ${left}`)
  remarks.push(...dropped)
  if (base && edit?.days && !k) {
    const before = returnsTo(planOf(saved, base).shown)
    for (const t of returnsTo(planOf(saved, { ...base, days: edit.days }).shown).filter((x) => !before.includes(x))) {
      remarks.push(`${t} now comes twice in the route, with another town in between: check the drives`)
    }
  }
  if (base && edit?.days && !k) {
    const before = farFromBed(planOf(saved, base).shown)
    remarks.push(...farFromBed(planOf(saved, { ...base, days: edit.days }).shown).filter((x) => !before.includes(x)))
  }
  if (warning) remarks.push(warning)
  if (base && paidOn?.unsure) remarks.push(paidOn.unsure)
  const relative = base || !parsed.adults || /\b(?:dadi|dada|nani|nana|mother|father|mummy|papa|mom|dad|saas|sasur|uncle|aunty)\b[^.;\n]{0,25}\badult/i.test(teamText) ? null : /\b(dadi|dada|nani|nana|grand(?:ma|pa|mother|father)|mother|father|mummy|papa|mom|dad|saas|sasur|uncle|aunty)\b/i.exec(teamText)?.[1]
  if (relative) remarks.push(`is ${relative.toLowerCase()} one of the ${parsed.adults} adults, or one more?`)
  if (!k && parsed.tier && parsed.hotels.length === 0 && !parsed.declined.includes('hotels') && !tripById(parsed.tripId)?.hotelStyles.length) {
    remarks.push(`the PDF names the hotel class but no hotels, because none are saved for this trip: type the hotel names to add them`)
  }
  if (base?.price && !base.estimated && edit?.days && edit.days.length !== planOf(saved, base).raw.length && parsed.price?.amount === base.price.amount) {
    remarks.push('the number of nights changed and the price did not: is it still right?')
  }
  const heads = (w: Pick<Work, 'adults' | 'children'>) => (w.adults ?? 0) + (w.children ?? 0)
  const addedOne = parsed.extras?.some((x) => x.withMargin)
  const sameTotal = Boolean(!addedOne && base?.price?.per === 'total' && parsed.price?.per === 'total' && parsed.price.amount === base.price.amount && heads(base) > 0 && heads(parsed) !== heads(base)
    && !amountsIn(said).includes(base.price.amount))
  if (base?.finalPrice && heads(parsed) > heads(base) && heads(base) > 0 && !sameTotal && !addedOne) {
    remarks.push(`one more traveller on an agreed total: only what you typed is added. Our margin and what each person pays on top (visa, SIM, tickets) are not in it for the new one`)
  }
  if (sameTotal) remarks.push(`the number of people changed from ${heads(base!)} to ${heads(parsed)} and the total did not: is ${rupees(parsed.price!.amount)} still right?`)
  if (base && edit?.days && !k && saved?.hotelStyles.length && parsed.hotels.length === 0) {
    remarks.push('the days changed, so the hotels saved for this trip may be left out of the PDF: type the hotel names to keep them')
  }
  if (tripById(parsed.tripId)?.hotelStyles.length && parsed.days.length === 0 && parsed.hotels.length === 0) {
    remarks.push('hotels: the ones saved for this trip, they are named in the PDF')
  }

  // "boat ride included" names one thing more, not the whole list.
  if (!base && !planned && parsed.inclusions.length) parsed.inclusions = withUsual(parsed.inclusions, tripById(parsed.tripId)?.inclusions ?? [])
  // "MAP" and "CP" are the trade's words for meals, not something a customer reads.
  const board = !base && !planned && !parsed.tripId && parsed.days.length > 1 ? /\b(?:MAP|CP|AP)\b/.exec(teamText)?.[0] ?? /\b(?:map|cp|ap)(?= (?:meals?|plan|basis)\b)/i.exec(teamText)?.[0].toUpperCase() : undefined
  if (board) {
    const whole = { MAP: 'Breakfast, Dinner', CP: 'Breakfast', AP: 'Breakfast, Lunch, Dinner' }[board]!
    parsed.days.forEach((d, i) => {
      d.meals = i === 0 ? (board === 'CP' ? null : 'Dinner') : i === parsed.days.length - 1 ? 'Breakfast' : whole
    })
    parsed.inclusions = [...parsed.inclusions.filter((x) => !/\b(?:MAP|CP|AP)\b|^(?:daily )?(?:breakfast|dinner|meals?)\b/i.test(x)), { MAP: 'Breakfast and dinner at the hotels', CP: 'Breakfast at the hotels', AP: 'Breakfast, lunch and dinner' }[board]!]
  }
  // A lunch stop on the road is a stop, not a meal in the price.
  if (!base && !planned && /\blunch stop\b/i.test(teamText) && !/\blunch(?:es)?\b[^.,;\n]{0,15}\binclud/i.test(teamText)) {
    for (const d of parsed.days) if (/\blunch\b/i.test(d.text ?? '') && board !== 'AP') d.meals = d.meals?.replace(/\s*,?\s*\blunch\b/i, '').replace(/^\s*,\s*/, '') || null
  }
  // "breakfast dinner" for a typed plan: none before they arrive, and one on the day they leave.
  if (!base && !planned && !parsed.tripId && parsed.days.length > 2 && !/\bd(?:ay)?\s*1\b[^.;\n]*\bbreakfast\b/i.test(teamText)) {
    const [first, last] = [parsed.days[0], parsed.days[parsed.days.length - 1]]
    if (parsed.days.slice(1, -1).every((d) => /breakfast/i.test(d.meals ?? ''))) {
      const rest = first.meals?.replace(/\bbreakfast\b\s*(?:,|and|&)?\s*/i, '').trim() ?? ''
      if (first.meals) first.meals = rest ? rest[0].toUpperCase() + rest.slice(1) : null
      if (!last.meals) last.meals = 'Breakfast'
    }
  }
  // A plan TEAM typed without terms: the customer must not read the price as everything.
  if (!base && !planned && !parsed.tripId && parsed.days.length > 0) {
    const named = parsed.exclusions.join(' ')
    // Inside India nobody needs a visa, and there is no TCS.
    const home = inIndia([parsed.destination, parsed.title, ...parsed.days.map((d) => d.title)].join(' '))
    const local = (x: string) => home ? x.replace('Flights, visa and travel insurance', 'Flights and travel insurance').replace('GST and TCS', 'GST') : x
    if (parsed.exclusions.length > 0) {
      const lacks = [[/flight/i, 'Flights, visa and travel insurance, unless listed as included'], [/\bgst\b|\btcs\b|\btax/i, 'GST and TCS as applicable']] as const
      const more = lacks.filter(([re]) => !re.test(`${named} ${parsed.inclusions.join(' ')}`)).map(([, x]) => local(x))
      parsed.exclusions.push(...more)
      if (more.length) remarks.push('I added flights, insurance and taxes to "not included", where you had not named them: tell me what should change')
    } else {
      parsed.exclusions = ['Flights, visa and travel insurance, unless listed as included', 'Meals, entrance tickets and activities not listed in the plan', 'Personal expenses and tips', 'GST and TCS as applicable'].map(local)
      remarks.push('you typed no "not included" list, so I added the usual one (flights, other meals and tickets, tips, taxes): tell me what should change')
    }
    if (parsed.days.length > 1 && (parsed.nights === null || parsed.nights === parsed.days.length - 1)) parsed.days[parsed.days.length - 1].stay = null
  }
  const trip = tripById(parsed.tripId)
  const dayCount = parsed.days.length || trip?.days.length || 0
  const priceTyped = parsed.price && amountsIn(teamText).includes(parsed.price.amount)
  if (kids && parsed.price?.per !== 'total') parsed.childPrice = null
  const taxState = (tax: 'gst' | 'tcs'): TaxState => {
    const x = taxSaid(base ? said : teamText, tax)
    return x === null ? base?.[tax] ?? null : x === 'on' ? null : x
  }
  const work: Work = {
    tripId: trip?.id ?? null,
    title: parsed.title, destination: parsed.destination ?? trip?.country ?? null, customerName: parsed.customerName,
    startDate: parsed.startDate && parsed.startDate >= today ? parsed.startDate : null,
    // After a "skip" the days win over a nights figure that does not fit them.
    nights: dayCount > 0 ? dayCount - 1 : null,
    adults: parsed.adults, children: parsed.children, infants: parsed.infants, tier: parsed.tier,
    days: parsed.days, hotels: parsed.hotels, price: priceTyped ? parsed.price : null,
    inclusions: parsed.inclusions, exclusions: parsed.exclusions, notes: parsed.notes,
    warning, finalPrice: parsed.finalPrice, gst: taxState('gst'), tcs: taxState('tcs'),
    childPrice: childPriceSaid(parsed.childPrice, teamText) ? parsed.childPrice : null,
    discount: parsed.discount && (parsed.discount.percent ? new RegExp(`\\b${String(parsed.discount.percent).replace('.', '\\.')}\\s*(?:%|per\\s?cent|pct|taka)`, 'i').test(teamText) : amountsIn(teamText).includes(parsed.discount.amount)) ? parsed.discount : null,
    free: parsed.free || null,
    freeKids: parsed.freeKids || null,
    kids: kids && parsed.price?.per !== 'total' && !parsed.declined.includes('price') ? kids : null,
    extras: parsed.extras?.filter((x) => amountsIn(teamText).includes(x.amount)).map((x) => ({ ...x, what: x.what ?? nameOf(x.amount, said) ?? nameOf(x.amount, teamText) })) ?? null,
    margin: parsed.margin !== null && (parsed.margin === base?.margin || amountsIn(teamText).includes(marginTyped ?? parsed.margin)) ? parsed.margin : null,
    noPrice: declined.includes('price') || Boolean(base?.noPrice && !priceTyped && !marginTyped),
    noHotels: declined.includes('hotels') && parsed.hotels.length === 0,
    showPer: parsed.showPer,
  }
  /** No cost from TEAM: ours, for the trip as it is now. `over` asks what another trip would cost. */
  const costOf = (w: Work, over: { nights?: number; tier?: Tier } = {}) => {
    const days = planOf(tripById(w.tripId), w).shown
    const nights = Math.max(days.length - 1, 0)
    return rates && w.adults && nights ? estimateCost(rates, {
      nights, dinners: days.slice(0, -1).filter((d) => /dinner/i.test(d.meals ?? '')).length, adults: w.adults, children: w.children ?? 0, tier: costTier(w.tier), startDate: w.startDate, ...over,
    }) : null
  }
  if (!work.price && !work.noPrice) {
    const cost = costOf(work)
    if (cost) {
      const own = work.kids || work.childPrice != null || !work.children
      Object.assign(work, { estimated: true, price: { amount: cost.adult, per: work.children ? 'adult' : 'person' }, childPrice: own ? work.childPrice : cost.child })
      if (!base?.estimated || base.price?.amount !== cost.adult) {
        const dinner = planOf(saved, work).shown.slice(0, -1).some((d) => /dinner/i.test(d.meals ?? ''))
        remarks.push(`the cost is our estimate from the rates of ${rates!.asOf}: ${starsOf(costTier(work.tier))} hotels with breakfast${dinner ? ' and the dinners in the plan' : ''}, car and driver. Tickets, safaris and flights are not in it. With the hotels' real prices, type "cost 61000 pp"`)
        if (!work.tier) remarks.push('no hotel class was given, so the cost is for 4 star')
        if (work.children && !own) remarks.push('a child is costed as 5 to 11 years with an extra bed: one of 12 or older costs as an adult')
      }
    } else if (rates && work.adults) remarks.push('I have no estimate for a group of this size: type our cost, for example "cost 45000 pp"')
  }
  // Money in a message that changed nothing in the price is never left unsaid.
  if (base?.price && work.price && /\bdiscount\b|\bfree\b(?!\s*(?:day|din|time|rakh))|\bsame price\b/i.test(said)
    && !/\bday\s*\d+[^,.;\n]{0,20}\bfree\b/i.test(said) && JSON.stringify(shown(base).body.price) === JSON.stringify(shown(work).body.price) && base.childPrice === work.childPrice) {
    remarks.push('you wrote about the price, a discount or a free place, and the price did not change: please check it')
  }
  if (work.childPrice && !work.children) remarks.push(`${rupees(work.childPrice)} for a child is not in the price: tell me how many children travel`)
  // What is paid for on top stands under Included, whatever the readings made of the lists.
  const lists = planOf(saved, work)
  const wasThere = new Set((base?.extras ?? []).map((x) => x.amount))
  for (const x of [...(work.extras ?? []), ...settled]) {
    if (!x.what || x.withMargin || wasThere.has(x.amount) || /\b(?:not included|excluded)\b/i.test(said)) continue
    const inn = work.inclusions.length ? work.inclusions : lists.inclusions
    const words = x.what.toLowerCase().split(' ').filter((w) => w.length > 3)
    const named = words.filter((w) => inn.join(' ').toLowerCase().includes(w.replace(/s$/, '')))
    if (named.length > words.length / 2 || named.includes('visa')) continue
    const name = x.what === 'room' ? 'extra room' : x.what.replace('sri lanka', 'Sri Lanka')
    const item = name[0].toUpperCase() + name.slice(1)
    work.inclusions = [...inn, item]
    remarks.push(`${rupees(x.amount)}${x.per === 'person' ? ' per person' : ''} is in the ${settled.includes(x) ? 'agreed total' : 'price'}, so I put "${item}" under Included: type it another way if it should read differently`)
  }
  if (work.extras?.some((x) => /\bvisa\b/.test(x.what ?? ''))) {
    const out = work.exclusions.length ? work.exclusions : lists.exclusions
    const rest = out.map((x) => (!/\bvisa\b/i.test(x) ? x : x.replace(/,?\s*(?:sri lanka )?visa(?: (?:fees?|charges?|costs?))?(?: (?:or|and) ETA(?: fees?)?)?\s*(,|&|\band\b)?\s*/i, (m, sep) => (sep === ',' ? ', ' : sep && m.startsWith(',') ? ' and ' : ' ')).trim()))
      .filter((x) => /[a-z]{3,}/i.test(x)).map((x) => x[0].toUpperCase() + x.slice(1))
    if (rest.length) work.exclusions = rest
  }
  // "Boat ride is extra" in the day and "Madu River boat" under Not included, while this message put the boat under Included.
  const had = base ? planOf(saved, base).inclusions : saved?.inclusions ?? []
  const nowIn = work.inclusions.filter((x) => !had.includes(x)).map(keyWords).filter((w) => w.length)
  if (nowIn.length) {
    const plan = planOf(saved, work)
    plan.shown.forEach((d, i) => {
      const text = noLongerExtra(d.text ?? null, nowIn)
      if (text !== (d.text ?? null)) {
        if (!work.days.length) work.days = plan.raw.map((x) => ({ ...x }))
        work.days[i] = { saved: plan.raw[i].saved ?? null, title: d.title, text, meals: d.meals, stay: d.stay }
      }
    })
    const out = work.exclusions.length ? work.exclusions : plan.exclusions
    const left = out.filter((x) => { const w = keyWords(x); return !w.length || !nowIn.some((n) => w.every((y) => n.includes(y))) })
    if (left.length < out.length && left.length) work.exclusions = left
  }
  // Paid for with an extra amount, or paid on the spot: each on its own side only.
  if (work.extras?.length) work.inclusions = work.inclusions.map((x) => x.replace(/\s*\(extra\)/i, ''))
  if (work.extras?.length) work.exclusions = work.exclusions.filter((x) => !/\b(?:extra bed|(?:single|separate|extra) room)\b/i.test(x))
  const payable = work.inclusions.filter((x) => /\b(?:at )?extra (?:cost|charge)|\bpayable\b|\bnot included\b/i.test(x))
  if (payable.length) {
    work.inclusions = work.inclusions.filter((x) => !payable.includes(x))
    work.exclusions = [...work.exclusions, ...payable.filter((x) => !work.exclusions.includes(x))]
  }
  const paidFor = [...(work.extras ?? []), ...settled]
  if (paidFor.length) {
    const group = (work.adults ?? 0) + (work.children ?? 0)
    const plan = planOf(saved, work)
    const paid = (x: string) => namesHeads(notOnRequest(x, paidFor), paidFor, group)
    const clean = withoutTwins(plan.inclusions.map(paid))
    // It is paid for, so a line that speaks of nothing else goes from "Not included".
    const open = plan.exclusions.filter((x) => !paidFor.some((e) => onlyThatExtra(x, e)))
    if (open.length < plan.exclusions.length && open.length) work.exclusions = open
    if (clean.join('\n') !== plan.inclusions.join('\n')) work.inclusions = clean
    plan.shown.forEach((d, i) => {
      const [text, meals] = [d.text && notOnRequest(d.text, paidFor), d.meals && notOnRequest(d.meals, paidFor)]
      if (text === d.text && meals === d.meals) return
      if (!work.days.length) work.days = plan.raw.map((x) => ({ ...x }))
      work.days[i] = { saved: plan.raw[i].saved ?? null, title: d.title, text, meals, stay: d.stay }
    })
    remarks = remarks.filter((x) => !(/on request|not in the inclusions/i.test(x) && paidFor.some((e) => speaksOf(x, e))))
  }
  // On both lists the customer cannot tell what holds: what this message put there wins.
  for (const word of ['visa', 'flights?', 'insurance', 'breakfast', 'dinners?', 'lunch(?:es)?', 'tips', 'gst', 'tcs', 'transfers?']) {
    const only = new RegExp(`^\\W*(?:[a-z]+ )?${word}(?: (?:fees?|charges?|costs?|arrangements?|assistance))?(?: (?:is |are )?included)?\\W*$`, 'i')
    const inn = work.inclusions.find((x) => only.test(x))
    const out = work.exclusions.find((x) => only.test(x))
    if (!inn || !out) continue
    if (base?.exclusions.includes(out) && !base.inclusions.includes(inn)) work.exclusions = work.exclusions.filter((x) => x !== out)
    else work.inclusions = work.inclusions.filter((x) => x !== inn)
  }
  /** What the client's amount allows, worked out in code: no figure here comes from the model. */
  const budgetText = (): string => {
    const heads = (work.adults ?? 0) + (work.children ?? 0)
    const all = (w: Work) => { const p = shown({ ...w, showPer: 'total' }).body.price; return p?.per === 'total' ? p.amount : heads === 1 ? p?.amount ?? null : null }
    const now = all(work)
    if (!heads || !now) return 'Tell me how many people travel and our cost, then I can say what is possible for that budget.'
    const est = (over: { nights?: number; tier?: Tier } = {}) => { const c = costOf(work, over); return c && c.adult * work.adults! + c.child * (work.children ?? 0) }
    const cost = work.finalPrice ? est() : all({ ...work, margin: 0, discount: null })
    const each = (n: number) => (work.children ? `${rupees(Math.round(n))} total` : `${rupees(Math.round(n / heads))} per person`)
    const want = budget!.amount && budget!.amount * { person: heads, couple: heads / 2, total: 1 }[budget!.per]
    const usual = work.finalPrice ? deps.margin ?? 0 : work.margin ?? deps.margin ?? 0
    const head = [want ? `Client's budget: ${each(want)}.` : 'Ways to bring the price down:', `The plan now: ${each(now)}${cost ? ` (our ${work.estimated || work.finalPrice ? 'estimated ' : ''}cost is ${each(cost)})` : ''}.`].join(' ')
    if (cost === null) return `${head}\nI do not know our cost for this trip: type it, for example "cost 45000 pp", and I can say what is left at that price.`
    const here = est()
    const at = (over: { nights?: number; tier?: Tier }) => { const e = est(over); return e !== null && here !== null ? cost + e - here : null }
    const nights = work.nights ?? 0
    const cur = costTier(work.tier)
    const lower = here === null ? [] : TIERS.slice(0, TIERS.indexOf(cur)).reverse()
    const ways: { name: string; say: string; cost: number | null }[] = [
      { name: 'Same trip', say: '', cost },
      ...lower.map((t) => ({ name: `${starsOf(t)} hotels`, say: starsOf(t), cost: at({ tier: t }) })),
      ...(here !== null && nights > 3 ? [{ name: `One night less (${nights - 1}N)`, say: 'remove day 4', cost: at({ nights: nights - 1 }) },
        ...lower.slice(-1).map((t) => ({ name: `${starsOf(t)} and one night less`, say: `${starsOf(t)}, remove day 4`, cost: at({ nights: nights - 1, tier: t }) }))] : []),
    ]
    const lines = ways.flatMap((w) => {
      if (w.cost === null) return []
      const price = w.cost + usual * heads
      if (!want) return w.say ? [`- ${w.name}: about ${each(price)} with ${rupees(usual)} margin per person. Type "${w.say}"`] : []
      const left = Math.floor((want - w.cost) / heads)
      if (left >= usual && w.say) return [`- ${w.name}: ${each(price)} with your ${rupees(usual)} margin. It fits. Type "${w.say}"`]
      if (left >= usual) return [`- ${w.name}: it already fits, with ${rupees(left)} margin per person at that price`]
      if (left > 0) return [`- ${w.name}: possible at ${each(want)} if your margin is ${rupees(left)} per person, not ${rupees(usual)}. Type "${[w.say, `margin ${left}`].filter(Boolean).join(', ')}"`]
      return [`- ${w.name}: not possible, our cost alone is ${each(w.cost)}`]
    })
    return [head, '', ...lines, '', `${work.estimated || here !== null ? 'These costs are estimates: check the hotels before you promise a price. ' : ''}The draft stays as it is until you type one of these.${lines.some((l) => l.includes('remove day')) ? ' Name any day you like in place of day 4.' : ''}`].join('\n')
  }
  const s = shown(work)
  // One more traveller and a lower total: something was read wrong, whatever it was.
  const inAll = (w: Work) => { const p = shown({ ...w, showPer: 'total' }).body.price; return p?.per === 'total' ? p.amount : null }
  const [wasAll, isAll] = [base ? inAll(base) : null, inAll(work)]
  if (base && wasAll && isAll && (work.adults ?? 0) + (work.children ?? 0) > (base.adults ?? 0) + (base.children ?? 0) && isAll < wasAll) {
    remarks.push(`more people travel now and the total went down, from ${rupees(wasAll)} to ${rupees(isAll)}: please check the price of each`)
  }
  if ((!base || (base.adults !== work.adults && (base.adults ?? 0) % 2 === 0)) && work.adults && work.adults > 1 && work.adults % 2 && !work.estimated && !/\b(?:rooms?|triple|single|extra bed)\b/i.test(teamText)) {
    remarks.push(`${work.adults} adults on twin sharing need a third bed or a single room: is that in your cost?`)
  }
  // An agreed price under what the trip costs us is said before anything is printed.
  const costAll = (w: Work) => (w.finalPrice ? null : inAll({ ...w, margin: 0, discount: null }))
  const ownCost = !work.finalPrice || !isAll ? null : base && !base.finalPrice && base.adults === work.adults && base.children === work.children && base.nights === work.nights && base.tier === work.tier ? costAll(base) : costAll({ ...work, finalPrice: false, price: null, ...((c) => c && { price: { amount: c.adult, per: 'adult' as const }, childPrice: work.children ? c.child : null })(costOf(work)) })
  const loss = ownCost && isAll && isAll < ownCost ? ownCost - isAll : 0
  if (loss) remarks.push(`this price is ${rupees(loss)} in all below our cost of ${rupees(ownCost!)}: say *ok* only if that is meant`)
  // So is a wish of one word. Only what is nowhere in the draft or the remarks is asked about.
  const all = [edit?.changed, warning, ...remarks, work.notes, ...s.notes, ...s.lists.inclusions, ...s.lists.exclusions, ...s.days.flatMap((d) => [d.title, d.text, d.meals])].join('\n').toLowerCase()
  const lost = ['cake', 'candle', 'decoration', 'wheelchair', 'jain', 'halal', 'triple', 'extra bed', 'single room', 'guide', 'cot', 'mini coach', 'innova', 'sedan', 'tempo']
    .filter((x) => new RegExp(`\\b${x}`, 'i').test(said) && !all.includes(x) && !new RegExp(`\\b${x}\\w*[^,.;\\n]{0,20}\\b(?:hata|nahi|remove|cancel|mat)|\\bno ${x}`, 'i').test(said))
    // Paid for with an extra: the line on "Included" below speaks of it.
    .filter((x) => !clausesOf(said).some((c) => c.toLowerCase().includes(x) && work.extras?.some((e) => amountsIn(c).includes(e.amount))))
  if (lost.length) {
    // Its date is in the message: the day is worked out for them.
    const on = clausesOf(said).find((c) => c.toLowerCase().includes(lost[0]))?.match(/\b(\d{1,2})\s*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i)
    const date = on && work.startDate ? nextSuchDate(`${work.startDate.slice(0, 4)}-${String('janfebmaraprmayjunjulaugsepoctnovdec'.indexOf(on[2].toLowerCase()) / 3 + 1).padStart(2, '0')}-${on[1].padStart(2, '0')}`, '', work.startDate) : null
    const day = date ? (Date.parse(date) - Date.parse(work.startDate!)) / 86_400_000 + 1 : 0
    remarks.push(`you wrote ${lost.map((x) => `"${x}"`).join(' and ')}, and it is not in this draft: type it with the day, for example "day ${day >= 1 && day <= s.days.length ? day : 3}: ${lost[0]} on request"`)
  }
  remarks = remarks.map((x) => x.replace(/\bKNOWLEDGE\b/g, 'our travel file'))
  // Every amount in the message is in the price, or it is named here.
  // A cost told beside "print 72000" is for us to know.
  if (!unread && work.price && !(!base && parsed.finalPrice)) {
    const used = [work.price.amount, work.childPrice, work.margin, marginTyped, budget?.amount, work.discount?.amount, work.discount?.percent, ...(work.extras ?? []).map((x) => x.amount), ...settled.map((x) => x.amount), ...(work.kids ?? []).flatMap((g) => [g.amount, g.percentOff, g.off]), s.body.price?.amount, base?.discount?.amount, ...(base?.extras ?? []).flatMap((x) => [x.amount, extraSum(x, (base!.adults ?? 0) + (base!.children ?? 0))]), ...amountsIn(all)]
    const loose = [...said.matchAll(/\d[\d,]*(?:\.\d+)?\s*(?:%|k\b|lakhs?\b|lacs?\b|l\b)?/gi)].flatMap((m) => {
      const n = m[0].includes('%') ? Number(m[0].replace(/[%,\s]/g, '')) : amountsIn(m[0])[0]
      return (m[0].includes('%') || (n >= 1000 && !(n >= 2020 && n <= 2099) && n < 1e8)) && !used.includes(n) ? [m[0].trim().replace(/,$/, '')] : []
    })
    if (loose.length && !dropped.length) remarks.push(`you wrote ${[...new Set(loose)].join(' and ')}, and the price does not use it: say what it is for, for example "add 9000 for the room" or "3% discount"`)
  }
  // A flight time is easy to lose between other wishes.
  const flight = /\bflight\b[^.;\n]{0,20}?\b(\d{1,2})(?:[:.]\d\d)?\s*(?:am|pm|baje)\b|\b(\d{1,2})(?:[:.]\d\d)?\s*(?:am|pm|baje)\b[^.;,\n]{0,12}\bflight\b/i.exec(said)
  const hour = flight?.[1] ?? flight?.[2]
  if (hour && !/\b(?:land\w*|arriv\w*|pahunch\w*)\b/i.test(said) && !new RegExp(`\\b${hour}(?:[:.]\\d\\d)?\\s*(?:am|pm)\\b`, 'i').test([edit?.changed, warning, ...remarks, ...s.days.map((d) => d.text)].join('\n'))) {
    remarks.push(`you wrote a flight at ${hour}, and the plan does not name it: check that day's start and the drive to the airport`)
  }
  const view = (w: Work): PdfBody => ({ ...w, price: shown(w).body.price, notes: w.childPrice != null ? `child price ${shown(w).body.notes}` : w.notes })
  if (edit?.changed) edit.changed = notOnRequest(edit.changed, paidFor).split(/(?<=[.;])\s+/).filter((x) => !/\bhandled (?:elsewhere|separately)\b/i.test(x)).join(' ') || null
  const changes = base ? changesBetween(view(base), view(work), edit?.changed ?? null) : []
  if (base && work.noHotels && !base.noHotels) changes.push('hotels removed')
  for (const tax of ['gst', 'tcs'] as const) {
    if (base && (base[tax] ?? null) !== (work[tax] ?? null)) changes.push(`${tax.toUpperCase()} ${work[tax] === 'in' ? 'is included in the price' : work[tax] === 'off' ? 'is not charged' : 'is added on top'}`)
  }
  // An old "skip" further up is no go-ahead for this change.
  const go = parsed.approve || (parsed.skip && !(base && !/\b(?:skip|make|bana\w*|bhej\w*|send|chhod\w*|chod\w*|go ahead|without|bina)\b/i.test(said)))
  if (budget && base && changes.length === 0) return { kind: 'text', text: budgetText() }
  if (base && changes.length === 0) {
    if (go && !left) return makePdf(work, null)
    return { kind: 'text', text: edit?.question ?? (left && `Not done: ${left}`) ?? 'I did not find anything to change. Please say it with the day, for example: "day 3: remove the boat ride", or type the whole day as you want it.' }
  }
  const planMoved = !base || (['days', 'inclusions', 'exclusions'] as const).some((f) => JSON.stringify(base[f]) !== JSON.stringify(work[f]))
  const changed = changes.join('; ') || null
  // A new day plan is always shown first. A new price or name on a PDF that was approved is not.
  if (base && !budget && !loss && !left && !sameTotal && !planMoved && ((pdfOut && lastIsPdf) || go)) return makePdf(work, changed)

  const missing = missingIn(work, k !== null, rates ? [...declined, 'price'] : declined)
  const text = draftText(s, work.destination ?? work.title ?? 'Your trip')
  return { kind: 'draft', text, note: `${changed ? `Changed: ${changed.replace(/\.$/, '')}.\n\n` : ''}${draftNote(s, missing, [...remarks, ...s.notes])}${budget ? `\n\n${budgetText()}` : ''}`, sent: work }
}

// ---------------------------------------------------------------- WhatsApp

/** What each PDF (by link) and draft (by chat and text) was made from. In memory only: one process. */
const sentBodies = new Map<string, Work>()
const draftKey = (conversationId: string, text: string) => `${conversationId}|${text.trim()}`
const MAX_SENT = 200

function remember(url: string, body: Work): void {
  sentBodies.set(url, body)
  if (sentBodies.size > MAX_SENT) sentBodies.delete(sentBodies.keys().next().value!)
}

/** Opens the bot's message that repeats a voice note. */
export const HEARD = '🎤 I heard: '
/** An audio row has text only once a voice note was written out for us (handleTeamVoice). */
const SAID = new Set(['text', 'audio'])

interface Row {
  message_id: string | null
  sender_type: string
  content_type: string
  content_text: string | null
  media_url: string | null
  created_at: string
}

/** The chat from the last /itinerary on, oldest first. Null when none is recent. `rows` is newest first. */
export function threadFrom(all: Row[], now: Date, conversationId = ''): ThreadLine[] | null {
  // What we heard in a voice note stands on the note's own row; our echo of it is not part of the talk.
  const rows = all.filter((r) => !(r.sender_type === 'bot' && r.content_text?.startsWith(HEARD)))
  const at = rows.findIndex((r) => r.sender_type !== 'bot' && COMMAND.test(r.content_text ?? '') && !TRIPS_COMMAND.test(r.content_text ?? ''))
  if (at < 0) return null
  const lines = rows.slice(0, at + 1)
  // Newest first, and [0] is the message being handled: the one before it says how fresh this is.
  const previous = lines[1] ?? lines[0]
  if (now.getTime() - Date.parse(previous.created_at) > FOLLOW_UP_MS) return null
  let draft = ''
  return lines.reverse().flatMap((r): ThreadLine[] => {
    if (r.sender_type === 'bot') {
      const text = (r.content_text ?? '').trim()
      // A long draft came in parts: the row that completes it is the draft.
      draft = text.startsWith('*Draft:') ? text : `${draft}\n\n${text}`
      return r.content_type === 'document'
        ? [{ who: 'bot', text: PDF_SENT, sent: sentBodies.get(r.media_url ?? '') }]
        : [{ who: 'bot', text: r.content_text ?? '', sent: sentBodies.get(draftKey(conversationId, draft)) }]
    }
    return SAID.has(r.content_type) && r.content_text ? [{ who: 'team', text: r.content_text }] : []
  })
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function isTeam(db: any, accountId: string, contactId: string): Promise<boolean> {
  const { data: tag } = await db.from('tags').select('id').eq('account_id', accountId).eq('name', TEAM_TAG).maybeSingle()
  if (!tag) return false
  const { data } = await db.from('contact_tags').select('tag_id').eq('contact_id', contactId).eq('tag_id', tag.id).limit(1)
  return Array.isArray(data) && data.length > 0
}

/** Our margin per person. Kept on the server, never in this public repository. */
export function usualMargin(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.ITINERARY_MARGIN_PP)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

/** What a message asks for before any model is involved. Null: ordinary text. */
export function handlesCommand(text: string): 'trips' | 'usage' | 'itinerary' | null {
  if (!COMMAND.test(text)) return null
  if (TRIPS_COMMAND.test(text)) return 'trips'
  return text.replace(COMMAND, '').trim() ? 'itinerary' : 'usage'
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
      config, systemPrompt, messages: [{ role: 'user', content: transcript }], maxTokens: 24_000, timeoutMs: 120_000,
    })
    onUsage?.(r)
    return r.text
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadRows(db: any, conversationId: string): Promise<Row[]> {
  const { data, error } = await db
    .from('messages')
    .select('message_id, sender_type, content_type, content_text, media_url, created_at')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(60)
  if (error) throw new Error(`could not read the chat: ${error.message}`)
  return (data ?? []) as Row[]
}

/** Per chat, the voice notes being written out, one after the other. Never rejects. */
const listening = new Map<string, Promise<unknown>>()

export interface TeamVoice extends Omit<TeamMessage, 'text'> {
  /** The sender's number, as WhatsApp gives it. */
  phone: string
  download: () => Promise<{ buffer: Buffer; mimeType: string }>
}

/**
 * A voice note from a listed team number: written out, repeated back, then handled as if typed.
 * Nobody says "/itinerary" aloud, so a request for a new trip gets the command here.
 * False: not ours (not listed, or talk that has nothing to do with an itinerary). Never throws.
 */
export async function handleTeamVoice({ phone, download, ...m }: TeamVoice): Promise<boolean> {
  if (!voiceAllowed(phone) || !itineraryApi(m.accountId)) return false
  const say = (text: string) => engineSendText({
    accountId: m.accountId, userId: m.configOwnerUserId, conversationId: m.conversationId, contactId: m.contactId, text, aiGenerated: true,
  })
  const listen = async (): Promise<string | null> => {
    const db = supabaseAdmin()
    if (!(await isTeam(db, m.accountId, m.contactId))) return null
    if (!checkRateLimit(`voice:${m.conversationId}`, { limit: 10, windowMs: 60_000 }).success) throw new Error('too many voice notes')
    void engineShowTyping({ accountId: m.accountId, messageId: m.messageId })
    const open = threadFrom(await loadRows(db, m.conversationId), new Date()) !== null
    const heard = await hearVoice(await download(), open)
    if (!heard.text) throw new Error('nothing heard')
    if (heard.asks === 'other' && !open) return null
    const text = heard.asks === 'trips' ? '/trips' : heard.asks === 'new_trip' ? `/itinerary ${heard.text}` : heard.text
    const { error } = await db.from('messages').update({ content_text: text })
      .eq('conversation_id', m.conversationId).eq('message_id', m.messageId)
    if (error) throw new Error(`could not store what was heard: ${error.message}`)
    await say(`${HEARD}"${heard.text}"`).catch((err) => console.error('[itinerary] voice echo failed:', err))
    return text
  }
  const mine = (listening.get(m.conversationId) ?? Promise.resolve()).then(listen)
  const settled = mine.catch(() => null)
  listening.set(m.conversationId, settled)
  try {
    const text = await mine
    return text === null ? false : await handleTeamItinerary({ ...m, text })
  } catch (err) {
    console.error('[itinerary] voice note failed:', err)
    await say('Sorry, I could not make out that voice note. Please send it again, or type it.').catch(() => {})
    return true
  } finally {
    if (listening.get(m.conversationId) === settled) listening.delete(m.conversationId)
  }
}

/** Returns true when the message was a team itinerary message and is dealt with. Never throws. */
export async function handleTeamItinerary(m: TeamMessage): Promise<boolean> {
  const api = itineraryApi(m.accountId)
  if (!api) return false
  const kind = handlesCommand(m.text)
  const command = kind !== null
  let ours = command
  const say = (text: string) => engineSendText({
    accountId: m.accountId, userId: m.configOwnerUserId, conversationId: m.conversationId, contactId: m.contactId, text, aiGenerated: true,
  })
  try {
    const db = supabaseAdmin()
    if (!(await isTeam(db, m.accountId, m.contactId))) return false
    if (kind === 'trips') {
      await say(tripsText((await site<{ trips: SiteTrip[] }>(api)).trips))
      return true
    }
    if (kind === 'usage') {
      await say(USAGE_TEXT)
      return true
    }

    const load = () => loadRows(db, m.conversationId)
    // A voice note still being written out may be the one that started the trip.
    await listening.get(m.conversationId)
    if (!command && !threadFrom(await load(), new Date())) return false

    // People send the command and the day plan as two messages: the last one answers both.
    await new Promise((r) => setTimeout(r, m.debounceMs ?? DEBOUNCE_MS))
    await listening.get(m.conversationId)
    const rows = await load()
    const newest = rows.find((r) => r.sender_type !== 'bot' && SAID.has(r.content_type) && r.content_text)
    if (newest && newest.message_id !== m.messageId) return true
    const thread = threadFrom(rows, new Date(), m.conversationId)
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
      knowledge: () => loadPlaceKnowledge(db, m.accountId),
      margin: usualMargin(),
      rates: (place) => costRates(place),
      planning: say,
    })
    if (turn.kind === 'none') {
      if (command) await say(USAGE_TEXT)
      return command
    }
    if (turn.kind === 'text') {
      await say(turn.text)
      return true
    }
    if (turn.kind === 'draft') {
      remember(draftKey(m.conversationId, turn.text), turn.sent)
      for (const part of draftParts(turn.text)) await say(part)
      await say(turn.note)
      return true
    }
    remember(turn.result.url, turn.sent)
    // No caption: it would travel to the customer when the PDF is forwarded.
    await engineSendMedia({
      accountId: m.accountId, userId: m.configOwnerUserId, conversationId: m.conversationId, contactId: m.contactId,
      kind: 'document', link: turn.result.url, filename: turn.result.filename,
    })
    await say(doneText(turn.result, turn.changed, turn.childPrice, turn.look))
    return true
  } catch (err) {
    console.error('[itinerary] failed:', err)
    if (!ours) return false
    await say('Sorry, I could not make the PDF just now. Please send your last message again in a minute.').catch(() => {})
    return true
  }
}
