/**
 * Planning a trip for `/itinerary` from a destination's knowledge base (./itinerary.ts).
 *
 * The knowledge base is a document of the account titled "<Place> ..." in
 * ai_knowledge_documents, so a new destination needs a document, not a deploy. The model
 * writes the days from it; the hotels are looked up here, by star, so none can be invented.
 */
export interface Knowledge { place: string; text: string }
export interface Hotel { place?: string | null; name: string; nights?: number | null }
export interface DayText { title?: string | null; text?: string | null; meals?: string | null; stay?: string | null }

export const NO_HOTEL = 'Hotel to be suggested by our team'

/** "Sri Lanka travel knowledge base" → "Sri Lanka". Null for any other document. */
export function knowledgePlace(title: string): string | null {
  return /^(.+?)\s+(?:travel\s+)?knowledge\s*base\b/i.exec(title.trim())?.[1] ?? null
}

export function knowledgeFor(all: Knowledge[], destination: string | null | undefined): Knowledge | null {
  const d = destination?.toLowerCase().trim()
  if (!d) return null
  // "Jaffna" is a trip we know too: a town on our hotel list belongs to its country.
  return all.find((k) => d.includes(k.place.toLowerCase())) ?? all.find((k) => hotelTable(k.text).some((h) => samePlace(h.place, d))) ?? null
}

/** The account's documents titled "<Place> ... knowledge base". */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadPlaceKnowledge(db: any, accountId: string): Promise<Knowledge[]> {
  const { data, error } = await db.from('ai_knowledge_documents').select('title, content').eq('account_id', accountId).limit(50)
  if (error) throw new Error(`could not read the knowledge base: ${error.message}`)
  return ((data ?? []) as { title?: string; content?: string }[]).flatMap((d) => {
    const place = knowledgePlace(d.title ?? '')
    return place && d.content ? [{ place, text: d.content }] : []
  })
}

/**
 * The facts for the customer bot, once the chat is about a place we have. The whole text, not
 * search hits: the keyword search needs every word of a message to match, so it finds nothing
 * for a normal question. How we sell (styles, prices, inclusions, payment) stays with the
 * account's own prompt, so those parts are left out.
 */
const factLines = (s: string) =>
  s.split('\n').filter((l) => l.trim() && !/^- (Status|Confidence|Source|Last checked|Customer question):/i.test(l)).join('\n')
    // What a trip includes is the prompt's to say, not the facts'.
    .replace(/ ?[^.\n]*\bnot included in the package\./gi, '')

export function customerFacts(all: Knowledge[], chat: string): string {
  const said = chat.toLowerCase().replace(/\s+/g, '')
  const named = all.filter((k) => said.includes(k.place.toLowerCase().replace(/\s+/g, '')))
  // "How do I cancel?" often comes before any place: our terms are always at hand.
  if (named.length === 0) {
    return all.flatMap((k) => k.text.split(/^(?=## )/m).filter((s) => /^## Booking and payment/i.test(s))).slice(0, 1)
      .map((s) => `OUR BOOKING AND CANCELLATION TERMS (never mention this list)\nAnswer questions about them from here, in the person's own language, without handing off.\n${factLines(s)}`).join('')
  }
  return named.map((k) => {
    const facts = k.text.split(/^(?=## )/m).filter((s) => !/^## (AI instructions|Hotels)/i.test(s) && s.startsWith('## ')).join('')
      .split(/^(?=###? |#### )/m).filter((e) => !/^#### (meals in the package|what is (usually )?(included|extra|not included)|cost)\s*$/im.test(e)).map(factLines).join('\n')
    return `${k.place.toUpperCase()} FACTS (our own, checked; never mention this list)
Use these to answer questions about visa, weather, flights, places, timings, trains, food, money, safety, booking and cancellation. Where a fact here differs from the route notes above, the fact here is right. Hotel styles, prices, what is included and the payment steps stay exactly as in the instructions above. So if a fact calls something extra that the instructions list as included (the local SIM, dinners), it is included in our trips: say so. "Our team will confirm" in a fact means: give the answer, add that our team confirms it, and carry on; it is no reason to hand off. "Who answers: Team only" means give no figure. Answer in the person's own language, in one to three short sentences, every part of what was asked and no more. When they said who travels (a small child, older parents, pure veg or Jain), say what the fact means for each of them.
${facts}`
  }).join('\n\n')
}

/** What planning needs: routes, sights, trains and drive times. Hotels are ours to fill in. */
export function planningText(k: Knowledge): string {
  const skipSection = /^(visa|best time|flights|food|money|safety|travel tips|hotels|booking)/i
  const skipEntry = /price|booking|payment|your role|how to reply|medical|emergenc|hotel|pass to|write an itinerary|no ready itinerary|travel dates|confirm or draft/i
  const out: string[] = []
  for (const section of k.text.split(/^(?=## )/m)) {
    const name = /^## (.+)/.exec(section)?.[1] ?? ''
    if (skipSection.test(name)) continue
    if (!/^AI instructions/i.test(name)) { out.push(section); continue }
    out.push(section.split(/^(?=#### )/m).filter((e) => !skipEntry.test(/^#### (.+)/.exec(e)?.[1] ?? '')).join(''))
  }
  return out.join('').split('\n')
    .filter((l) => l.trim() && !/^- (Status|Confidence|Who answers|Source|Last checked):/i.test(l)).join('\n')
}

// ---------------------------------------------------------------- hotels

interface HotelTable { place: string; stars: Partial<Record<number, string[]>> }

const words = (place: string) => place.toLowerCase().replace(/\barea\b/g, '').split(/\s*(?:\/|,|\band\b)\s*/).map((w) => w.trim()).filter(Boolean)
export const samePlace = (a: string, b: string) => words(a).some((x) => words(b).some((y) => x === y))

function names(line: string | undefined): string[] {
  return (line ?? '').replace(/\.\s*Category to confirm.*$/i, '').split(';').map((x) => x.replace(/\s*\([^)]*\)\s*$/, '').trim())
    .filter((x) => x && !/^no hotels?\b/i.test(x))
}

export function hotelTable(text: string): HotelTable[] {
  const out: HotelTable[] = []
  for (const e of text.split(/^(?=#### )/m)) {
    const h = /^#### (.+?), ([345])-star(?: and ([345])-star)?\s*$/m.exec(e)
    if (!h) continue
    // First the ones we already use in quotes, then the contact list.
    const list = [...names(/^- Suggest first[^:]*: (.+)$/m.exec(e)?.[1]), ...names(/^- More hotels[^:]*: (.+)$/m.exec(e)?.[1])]
    let row = out.find((r) => r.place === h[1])
    if (!row) out.push(row = { place: h[1], stars: {} })
    for (const s of [h[2], h[3]]) if (s && list.length) row.stars[Number(s)] = list
  }
  return out
}

const plainName = (s: string) => s.toLowerCase().replace(/\s/g, ' ').replace(/\b(hotels?|resorts?|the)\b|[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim()

/** The classes a hotel is listed under, [] when we do not have it. */
function starsListed(table: HotelTable[], name: string): number[] {
  const n = plainName(name)
  return n ? [3, 4, 5].filter((s) => table.some((r) => r.stars[s]?.some((x) => { const l = plainName(x); return l === n || l.startsWith(`${n} `) || n.startsWith(`${l} `) }))) : []
}

/** Every hotel name on our list, so an edit can tell "Royal Palm" the hotel from a sight. */
export const hotelNames = (k: Knowledge): string[] => [...new Set(hotelTable(k.text).flatMap((r) => Object.values(r.stars).flatMap((x) => x ?? [])))]

/** Hotels of our list that TEAM's words name, for when the reading took one for something else. */
export function hotelsIn(text: string, k: Knowledge): Hotel[] {
  // "not the Royal Palm", "remove Royal Palm": the reading decides, not a word search. Only
  // for that part of the message: "farm hatao, port town me Royal Palm" does name one.
  const turnedDown = (s: string) => /\b(no|not|nahi+n?|mat|remove|drop|hata\w*|instead|jagah|change|badal\w*)\b/i.test(s)
  const said = text.split(/[,.;\n]|\b(?:aur|but|phir|then)\b/i).flatMap((s) => (turnedDown(s) ? s.split(/\band\b/i) : [s]))
    .filter((s) => !turnedDown(s)).map((s) => ` ${plainName(s)} `).join('|')
  // "Palm Bay" for "Palm Bay Port Town": the first two words do, when only one hotel has them
  // and they are nothing else we know, such as a sight.
  const start = (n: string) => plainName(n).split(' ').slice(0, 2).join(' ')
  const all = hotelNames(k)
  const elsewhere = planningText(k).toLowerCase()
  // "Galle Face" is a promenade too: then only the name with "hotel" in it means the hotel.
  const isSight = (n: string) => /\bhotel\b/i.test(n) && elsewhere.includes(plainName(n)) && !text.toLowerCase().includes(n.toLowerCase())
  const means = (n: string) => (said.includes(` ${plainName(n)} `) && !isSight(n))
    || (said.includes(` ${start(n)} `) && all.filter((x) => start(x) === start(n)).length === 1 && !elsewhere.includes(start(n)))
  return hotelTable(k.text).flatMap((r) => [...new Set(Object.values(r.stars).flatMap((x) => x ?? []))]
    .filter((n) => plainName(n).includes(' ') && means(n)).slice(0, 1).map((name) => ({ place: r.place, name })))
}

/** Sights the draft shows on two days, for TEAM: "Coral Reef is on day 2 and day 4". */
export function repeatedSights(days: DayText[], k: Knowledge): string[] {
  const towns = hotelTable(k.text)
  const names = k.text.split(/^(?=###? )/m).filter((s) => /^### (.* sightseeing|Places and how long to stay)\s*$/m.test(s))
    .flatMap((s) => [...s.matchAll(/^#### (.+)$/gm)].map((m) => m[1].split(/,| and |\(/)[0].trim()))
    // One word is a town or too common to go by.
    .filter((n) => n.includes(' ') && !/\b(beach|lake|estate|town)\b/i.test(n) && !towns.some((t) => samePlace(t.place, n)))
  return [...new Set(names)].flatMap((n) => {
    const on = days.flatMap((d, i) => ((d.text ?? '').split('\n').some((l) => l.toLowerCase().includes(n.toLowerCase()) && !/\b(from|past|optional|views?|see|photos?)\b/i.test(l)) ? [i + 1] : []))
    return on.length > 1 ? [`${n} is on day ${on.join(' and day ')}`] : []
  })
}

/** The hotel named for this place in our ready sets ("..., 3-star set"), if there is one. */
function fromSet(text: string, place: string, star: number, start: string): string | null {
  for (const e of text.split(/^(?=#### )/m)) {
    const head = /^#### (.+), ([345])-star set\s*$/m.exec(e)
    if (!head || Number(head[2]) !== star || !head[1].toLowerCase().startsWith(start.toLowerCase())) continue
    for (const w of words(place)) {
      const hit = new RegExp(`\\b${w.replace(/[^a-z ]/g, '')}: ([^.,]+)`, 'i').exec(e)
      if (hit) return hit[1].trim()
    }
  }
  return null
}

export const starOf = (tier: string | null) => ({ THREE_STAR: 3, FOUR_STAR: 4, FIVE_STAR: 5, LUXURY: 5 })[tier ?? ''] ?? null

/**
 * One hotel per stop. TEAM's own choice first, then our list in the class asked for, else the
 * nearest class. No class asked: a 3 and a 4 star option side by side. `notes` is for TEAM only.
 */
export function pickHotels(stays: string[], tier: string | null, k: Knowledge, chosen: Hotel[]): { hotels: Hotel[]; notes: string[] } {
  const table = hotelTable(k.text)
  const stops: { place: string; nights: number }[] = []
  for (const s of stays) {
    const last = stops[stops.length - 1]
    if (last?.place === s) last.nights++
    else stops.push({ place: s, nights: 1 })
  }
  const start = stays.some((s) => samePlace(s, 'Jaffna')) ? 'Jaffna' : 'Colombo'
  const star = starOf(tier)
  const none: string[] = []
  const other: string[] = []
  const wrongClass: string[] = []
  const best = (place: string, s: number): { name: string; star: number } | null => {
    const row = table.find((r) => samePlace(r.place, place))
    if (!row) return null
    for (const t of [s, ...(s === 4 ? [3, 5] : s === 3 ? [4, 5] : [4, 3])]) {
      const list = row.stars[t]
      if (list) return { name: (t === s && fromSet(k.text, place, s, start)) || list[0], star: t }
    }
    return null
  }
  const hotels = stops.map(({ place, nights }): Hotel => {
    const own = chosen.find((h) => h.place && samePlace(h.place, place))
    if (own) {
      const listed = star ? starsListed(table, own.name) : []
      if (star && listed.length > 0 && !listed.includes(star)) wrongClass.push(`${own.name} is a ${listed.join(' or ')} star on our list, and this trip is ${star} star`)
      return { place, name: own.name, nights }
    }
    if (star) {
      const b = best(place, star)
      if (!b) { none.push(place); return { place, name: NO_HOTEL, nights } }
      if (b.star !== star) other.push(`${place} (used a ${b.star} star)`)
      return { place, name: b.name, nights }
    }
    const [three, four] = [best(place, 3), best(place, 4)]
    if (!three || !four) { none.push(place); return { place, name: NO_HOTEL, nights } }
    return { place, name: three.name === four.name ? `${three.name} (${three.star} star)` : `${three.name} (${three.star} star) or ${four.name} (${four.star} star)`, nights }
  })
  const uniq = (l: string[]) => [...new Set(l)].join(', ')
  return {
    // Hotels TEAM named without a matching stop are still printed.
    hotels: [...hotels, ...chosen.filter((h) => !h.place || !stops.some((s) => samePlace(h.place!, s.place)))],
    notes: [
      ...new Set(wrongClass),
      ...(none.length ? [`no hotel on our list for ${uniq(none)}`] : []),
      ...(other.length ? [`no ${star} star on our list for ${uniq(other)}`] : []),
    ],
  }
}

// ---------------------------------------------------------------- price

export interface Price { amount: number; per: 'person' | 'adult' | 'couple' | 'total' }

/** What is printed: the typed cost plus our margin for every paying person. Null: cannot be worked out yet. */
export function withMargin(price: Price, margin: number, people: number | null): Price | null {
  const heads = { person: 1, adult: 1, couple: 2, total: people }[price.per]
  return margin === 0 ? price : heads ? { ...price, amount: price.amount + margin * heads } : null
}

// ---------------------------------------------------------------- planning

export function planPrompt(k: Knowledge, savedTrips: string, today: string): string {
  return `You plan trips for a travel team. TEAM asks for a ${k.place} itinerary; you write the day plan their customer will read. Today is ${today}.

Reply with ONE JSON object and nothing else:
{"title":"Hills and Beaches of ${k.place}","days":[{"title":"Arrival and drive to ...","text":"- ...\\n- ...","meals":"","stay":"..."}],"inclusions":["..."],"exclusions":["..."],"team":[]}

Use only the KNOWLEDGE and the SAVED TRIPS below. Never add a place, activity, time or fact that is not there.
- Length: nights + 1 days, exactly. Start from the suggested trip KNOWLEDGE says to offer first for that length and airport, unless TEAM names places or another option. For a length with no suggested trip, extend or shorten the nearest one, or build on a saved trip, keeping KNOWLEDGE's rules.
- Include every place TEAM named. If one cannot fit, leave it out and say so in "team".
- When the travel dates are in months KNOWLEDGE calls rainy or rough for a coast, plan the coast that is good then. If TEAM named the place itself, keep it, and the first remark in "team" says so and names the better coast.
- One long drive a day, about 6 hours at most. No doubling back. The last night is near the departure airport. Trains, closures, opening times and landing time rules in KNOWLEDGE are binding. Each sight stands on one day only. The last day has at most one short stop on the way to the airport.
- title of a day: short, the route or the main sight. text: 3 to 6 lines, each starting with "- ", each one plain sentence of at most 25 words the customer enjoys reading, taking the facts from KNOWLEDGE. Name the drive and its approximate time on travel days (the driving alone, as KNOWLEDGE has it: never say it includes a visit), and the start time when KNOWLEDGE gives an early one. Say when something is optional or its ticket is extra.
- title, text, inclusions and exclusions are read by the customer: write only what they will do. Never mention the team, landing times, what is to be confirmed, or what was moved or left out and why: that goes in "team".
- A wish that others must first arrange (a wheelchair, a special dinner, a cake), or that TEAM wants "if possible": write it as "on request", never as arranged or included, and say in "team" that it has to be arranged.
- Never invite anyone to walk on or across a railway line or a railway bridge: they see it from the viewpoint.
- meals: "Breakfast" from day 2 on. Add dinner only if TEAM asked for dinners or half board.
- stay: the town of that night, spelled as in KNOWLEDGE. Null on the last day.
- inclusions and exclusions: what KNOWLEDGE says is usually included and extra, one item each. Start with the hotel stay ("Hotel stay on twin sharing") and the meals. Do not name hotels, a hotel class or a number of nights.
- team: at most 3 short remarks for TEAM only, about this plan: a long day, a place left out, a climb that is hard for their travellers, something TEAM asked for that you did not do, or a detail that would change the plan, such as the landing time for a day 1 visit. Never about prices, hotels, or things that are simply missing.
- If BOT already sent a draft in the chat, keep it and change only what TEAM asked since, unless TEAM wants a different plan.
Inside the JSON strings use no double quotes. Simple English, no emoji, no long dashes, no prices. For religious stories say "it is believed". Our costs, margin and vendors are internal: leave them out.

SAVED TRIPS (our own wording, reuse it where a day is the same)
${savedTrips || '(none)'}

KNOWLEDGE
${planningText(k)}`
}

/** Drops sentences meant for the office, should the model put one in the customer's text. */
export function withoutTeamRemarks(text: string | null): string | null {
  if (!text) return text
  const office = /\b(our|the) team\b|\bto be confirmed\b|\b(must|needs? to|should) be (confirmed|checked)\b|\blanding (time )?does not allow\b|\bis moved to day\b|\bnot in this plan\b/i
  const kept = text.split('\n').map((l) => l.split(/(?<=[.!?])\s+/).filter((x) => !office.test(x)).join(' ')).filter((l) => l.replace(/^[-\s]+/, ''))
  return kept.length ? kept.join('\n') : text
}

/** The words that name a sight in a line: "Madu River boat ride" is madu, river, boat. */
export const keyWords = (line: string): string[] => [...new Set((line.toLowerCase().match(/[a-z]{4,}/g) ?? [])
  .filter((w) => !/^(?:ride|rides|entry|entrance|tickets?|fees?|charges?|visit|included?|extra|with|from|your|optional|person|private|request|only|other|usual|tour|show)$/.test(w)))]

/** Takes "Boat ride is extra" out of the lines about something that is now included. */
export function noLongerExtra(text: string | null, included: string[][]): string | null {
  if (!text) return text
  return text.split('\n').map((line) => {
    const words = keyWords(line)
    if (!included.some((n) => n.filter((w) => words.includes(w)).length >= Math.min(2, n.length))) return line
    return line.split(/(?<=[.!?])\s+/).filter((x) => !/\b(?:is|are|at) (?:an )?extra\b|\bnot included\b/i.test(x) || x.split(' ').length > 9).join(' ') || line
  }).join('\n')
}

const plain = (l: string) => l.replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '').replace(/^[-*•\s]+/, '').replace(/[^a-z0-9]+/gi, ' ').trim().toLowerCase()

/**
 * A saved day has headings with a description under each. The model at times hands the day back
 * with the headings alone: every heading that stays gets its own description back.
 */
export function keepDescriptions(old: string | null | undefined, now: string | null): string | null {
  if (!old || !now) return now
  const isHead = (l: string) => /^\s*\p{Extended_Pictographic}/u.test(l)
  const blocks: { head: string; body: string[] }[] = []
  for (const l of old.split('\n').filter((x) => x.trim())) {
    if (isHead(l)) blocks.push({ head: l, body: [] })
    else blocks[blocks.length - 1]?.body.push(l)
  }
  const full = blocks.filter((b) => b.body.length)
  if (!full.length) return now
  const lines = now.split('\n').filter((x) => x.trim())
  const known = new Map(blocks.map((b) => [plain(b.head), b]))
  let bare = 0
  const out = lines.flatMap((l, i) => {
    const b = known.get(plain(l))
    if (!b?.body.length) return [l]
    const next = lines[i + 1]
    if (next && !isHead(next) && !known.has(plain(next)) && !/^\s*-\s/.test(next)) return [l]
    bare++
    return [b.head, ...b.body]
  })
  return bare ? out.join('\n') : now
}

export interface TripPlan { title: string | null; days: Required<DayText>[]; inclusions: string[]; exclusions: string[]; team: string[] }

/** The plan, or what is wrong with it in words the model can act on. */
export function parsePlan(reply: string, nights: number, k: Knowledge): TripPlan | string {
  let j: Record<string, unknown>
  const json = reply.slice(reply.indexOf('{'), reply.lastIndexOf('}') + 1)
  try {
    j = JSON.parse(json)
  } catch (err) {
    const at = Number(/position (\d+)/.exec(String(err))?.[1])
    return `not valid JSON (${reply.length} characters)${at ? `, wrong near: ${json.slice(Math.max(0, at - 40), at + 20)}` : ''}`
  }
  const text = (v: unknown) => (typeof v === 'string' && v.trim() && !/^(none|null)$/i.test(v.trim()) ? v.trim() : null)
  const list = (v: unknown) => (Array.isArray(v) ? v : []).map(text).filter((x): x is string => Boolean(x))
  const days = (Array.isArray(j.days) ? j.days : []).map((d: Record<string, unknown>) => ({
    title: text(d?.title), text: withoutTeamRemarks(text(d?.text)), meals: text(d?.meals), stay: text(d?.stay),
  }))
  if (days.length !== nights + 1) return `${nights} nights needs exactly ${nights + 1} days, you gave ${days.length}`
  if (days.some((d) => !d.title || !d.text)) return 'every day needs a title and a text'
  const kb = k.text.toLowerCase()
  const bad = days.slice(0, -1).findIndex((d) => !d.stay || !words(d.stay).some((w) => kb.includes(w)))
  if (bad >= 0) return `day ${bad + 1} needs a stay, a town from KNOWLEDGE`
  days[days.length - 1].stay = null
  const included = list(j.inclusions)
  if (days.some((d) => /breakfast/i.test(d.meals ?? '')) && !included.some((x) => /breakfast|meal|half board/i.test(x))) included.unshift('Daily breakfast at the hotel')
  if (!included.some((x) => /hotel stay|accommodation|hotels/i.test(x))) included.unshift('Hotel stay on twin sharing')
  return { title: text(j.title), days, inclusions: included, exclusions: list(j.exclusions), team: list(j.team).slice(0, 3) }
}

// ---------------------------------------------------------------- the draft

/** The stops of a day in a few words each, whichever way its text was written. */
/** A long line ends at a natural break, so the draft never shows half a thought. */
function clip(line: string): string {
  const MAX = 150
  if (line.length <= MAX) return line
  const first = line.split(/\.\s+(?=[A-Z])/)[0]
  if (first.length <= MAX) return first
  const breaks = [...first.slice(0, MAX).matchAll(/,\s(?=(?:which|where|with|a|an|the|about|then|so)\s)|\s(?=(?:which|where|with|before|after|then)\s)/g)].map((m) => m.index).filter((i) => i >= 25)
  return breaks.length ? first.slice(0, breaks[breaks.length - 1]) : first.slice(0, MAX).replace(/\s+\S*$/, '')
}

export function stopsOf(raw: string | null | undefined, added: (line: string) => boolean = () => false): string[] {
  const lines = (raw ?? '').split('\n').map((l) => l.trim()).filter(Boolean)
  const headed = lines.filter((l) => /^\p{Extended_Pictographic}/u.test(l))
  // Under headings, a line of its own ("- Cake on request") is what the team added: it is shown too.
  const own = lines.filter((l) => /^- /.test(l))
  const use = !headed.length ? lines : lines.filter((l) => headed.includes(l) || added(l) || (own.length <= 3 && own.includes(l)))
  const clean = use.map((l) => l.replace(/^(?:[-*•]\s*|\d+[.)]\s+)+/, '').replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '').trim())
    .filter(Boolean)
  // "Breakfast at the hotel, then drive to Kandy" is about the drive.
    .map((l) => l.replace(/^(?:after )?(?:an? (?:early )?)?breakfast(?: at (?:the|your) hotel)?\s*(?:,\s*(?:then |and then |and )?|(?:and )?then |and )(?!then |and )(?=\S+ \S+ \S)/i, ''))
    .map((l) => (l ? l[0].toUpperCase() + l.slice(1) : l))
  const stops = clean.filter((l) => l.length > 75 || !/^(breakfast|dinner|overnight|check[- ]?in|check into|early morning packed)/i.test(l))
  // A pure travel day keeps its lines rather than showing none.
  return (stops.length ? stops : clean)
    .map((l) => {
      const short = l.replace(/\s*\((?![^)]*(?:optional|extra cost|own cost|on request))[^)]*\)/gi, '').replace(/\s*[\u2013\u2014]\s*/g, ', ').replace(/\.$/, '')
      return clip(short)
    }).slice(0, 10)
}
