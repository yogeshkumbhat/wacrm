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
    plan: String(raw.plan ?? '').trim().slice(0, 1500),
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

/** The line appended to the bot's message with the link. */
export function payLinkMessage(r: PayLinkResult): string {
  return (
    `To confirm your booking (${r.bookingCode}), please pay the booking amount of Rs ${inr(r.amountInr)} here:\n${r.url}\n` +
    `The balance of Rs ${inr(r.totalInr - r.amountInr)} is due before travel.`
  )
}

/** Sent instead of the model's reply when the site cannot make the link; a person takes over. */
export const PAYLINK_FALLBACK_TEXT =
  'Thank you so much! Our travel expert will confirm the final details and share your secure payment link here shortly.'

/** Prompt lines teaching the model the marker. Only for an enabled account. */
export const PAYLINK_PROMPT =
  'Payment links are automatic. When the customer agrees to book and you know their full name and email (ask for both in one message if missing), and the destination, start date, nights, travellers, hotel style and trip total from this chat, end your message with ' +
  '[[PAYLINK {"name":"Full Name","email":"name@example.com","start":"YYYY-MM-DD","nights":8,"adults":2,"children":0,"infants":1,"style":"comfort","title":"Sri Lanka 8N/9D, Comfort","total":180000,"plan":"Kandy 2N, Yala 1N, Mirissa 2N, Bentota 3N; Day 3 by train to Ella"}]] ' +
  'using the trip total you quoted (a plain number of rupees) and, in plan, the route night by night as finally agreed with any changes they asked for. The system creates the booking and adds the secure payment link for the advance to your message itself, so do not write any link, amount to pay or bank details yourself; just say you are sharing the payment link to confirm the booking. If the start date or year is unclear, ask first.'
