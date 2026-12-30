/**
 * Keeps the list of what is paid on top of the trip price: a car, a room for one, a dinner.
 * A model reads the wording ("ab 5 log jayenge", "5000 wala hatao, 6500 hi rahega"), and code
 * checks every figure of its answer against what TEAM typed. No match, no change.
 */
export interface Extra {
  amount: number
  per: 'total' | 'person'
  /** "candle light dinner": how they speak of it, and what the customer reads. */
  what?: string
  /** "3 log ka hi": fewer than all of them. */
  heads?: number
  /** Our margin comes on it too: one more traveller on an agreed total. */
  withMargin?: boolean
}

/** Children who do not all pay the same: "bade 2 ka 11000, chhote ka 5000". The amounts are our cost for one. */
export interface KidsPrice { count: number; amount: number; percentOff?: number; off?: number }

export interface KeptExtras {
  kids: KidsPrice[] | null
  list: Extra[]
  /** What one child or baby costs, when TEAM gave it. */
  child: number | null
  /** A discount for the children only. */
  childOff: { percent?: number; amount?: number } | null
  /** The total agreed with the customer in this message: it stands, nothing on top. */
  agreed: number | null
  unsure: string | null
}

export function extrasPrompt(): string {
  return `You keep the list of extras of one travel price. TEAM writes English, Hindi or Hinglish. An extra is a sum that is added ON TOP of the trip price for the customer to pay: a car, a room for one, a guide, a boat ride, a dinner, a visa.
A thing with an amount of its own beside the trip price IS an extra, also when TEAM writes "included", "included me likho" or just the amount: that means the customer pays it with the trip and it is listed as included. "60000 pp cost, whale watching 5500 per person included" is one extra of 5500 per person. "30000 per adult cost, kid 15000, innova 15000 total" is one extra, the Innova.
Not extras: the trip cost or price itself, what a child or baby costs (field of its own), a discount, a margin, a single amount for everything, something free, optional or paid by the customer on the spot, an advance, a budget.

NOW is the list as it stands, BEFORE is the earlier chat, NEW is what TEAM just wrote. Reply with ONE JSON object and nothing else:
{"list":[{"what":"jeep safari","amount":900,"per":"person","heads":5,"withMargin":false}],"child":null,"kids":null,"childOff":null,"agreed":null,"unsure":null}

- list: the whole list as it stands after NEW. Everything of NOW that NEW does not speak of stays exactly as it is, same "what".
- The same thing with another amount, name or number of people is ONE entry, corrected, never a second one: "candle dinner 6500 lagega, 5000 nahi" changes the dinner to 6500. "5000 wala hatao, 6500 hi rahega" leaves the one of 6500. "jeep ab 5 log jayenge" changes only heads to 5. "innova ki jagah tempo 22000" takes the innova out and puts the tempo in. Only "ek aur", "one more", "another" make a second one.
- "4500 total karo" for a thing that was per person makes it amount 4500, per "total".
- It leaves the list when TEAM drops it ("hatao", "nahi chahiye", "cancel"), makes it free, or lets the customer pay it on the spot.
- amount: as TEAM typed it, in rupees ("15k" is 15000). Never add up, multiply or guess. per: "person" for per person, per head, each; otherwise "total".
- heads: only when fewer than all travellers take it ("3 log ka hi", "sirf 2 ke liye"), else null.
- what: 1 to 5 plain English words, as a customer would read it, with the place only if TEAM named it: "private Innova", "candle light dinner in Nuwara Eliya", "single room".
- When NOW is empty although BEFORE has an amount for something on top, take that in too.
- withMargin: true only for one more traveller who is added on top of an agreed total, when TEAM wants our margin on that amount; "what" is then "one more child" or "one more adult". This is the one case where a traveller's cost is an extra, and only when TEAM says to add it on top of the total.
- child: rupees one child or BABY costs, when NEW gives a baby, infant, kid or child an amount of its own ("baby 9000 cost", "baby ka bhi 9000 lagega", "kid 26000"). Never in the list as well. Else null.
- kids: only when the children do NOT all have the same cost or discount: one entry for each group, all children in it, also those NEW does not speak of (their cost and discount stand in the trip price of NOW): [{"count":2,"amount":11000,"percentOff":5},{"count":1,"amount":5000}]. amount is the cost as typed, before any discount; a discount in rupees is "off", for one child. child and childOff are then null. When kids stands in NOW and NEW does not speak of the children, null. Else null.
- childOff: only when the discount is for the child or children alone: {"percent":10} for "bachche ke liye 10% off" or "10% sirf bachche ka tha", {"amount":1700} for "bachche ke price me se 1700 kam karo". A discount for everyone, or for adults, is null here.
- agreed: the one total the customer pays for everything, when NEW says it is fixed or final with the customer ("2,65,000 me fix hua", "final 3,50,000 sab milake", "total 1,95,000 lock"). Else null. A cost, a price per person or the amount of one extra is never this.
- unsure: null, or one short plain question when NEW speaks of an extra and you cannot tell which one or how much. Then leave the list as it was. A thing to be included with no amount given (a car, transfers, a dinner, a cake) needs no amount: no entry and no question. NEW can hold several messages with a question of BOT between them: all of what TEAM wrote there still has to be done, and what they answered is never asked again.`
}

const same = (a: Extra, b: Extra) => a.amount === b.amount && a.per === b.per

/** Null when the answer cannot be trusted: a figure TEAM never typed, or no JSON. `typed`: the amounts of the new message(s). */
export function parseExtras(reply: string, now: Extra[], typed: number[], people: number, percents: number[] = [], ever: number[] = []): KeptExtras | null {
  let j: { list?: unknown; unsure?: unknown; child?: unknown; childOff?: { percent?: unknown; amount?: unknown } | null; agreed?: unknown; kids?: unknown }
  try {
    j = JSON.parse(reply.slice(reply.indexOf('{'), reply.lastIndexOf('}') + 1))
  } catch {
    return null
  }
  if (!Array.isArray(j.list)) return null
  const list: Extra[] = []
  for (const x of j.list as Record<string, unknown>[]) {
    const amount = Number(x?.amount)
    if (!Number.isInteger(amount) || amount <= 0) return null
    const what = typeof x.what === 'string' && x.what.trim() ? x.what.trim().slice(0, 60) : undefined
    const e: Extra = { amount, per: x.per === 'person' ? 'person' : 'total', ...(what ? { what } : {}) }
    const old = now.find((o) => same(o, e))
    // Typed earlier and not on the list now: it was dropped, or is inside an agreed total. Never charged again.
    if (!old && !typed.includes(amount) && ever.includes(amount)) continue
    if (!old && !typed.includes(amount)) return null
    const heads = Number(x.heads)
    if (Number.isInteger(heads) && heads > 0 && (!people || heads < people)) e.heads = heads
    // The cost of one added traveller is charged once, whatever the answer calls it.
    // Our margin comes on the traveller, not on their visa or bed as well.
    if (/\b(?:visa|tickets?|room|bed|insurance|sim|transfers?|flight|safari|dinner|cake)\b/i.test(what ?? '')) x.withMargin = false
    if (x.withMargin === true || /^one more (?:child|adult|baby|person|traveller)$/i.test(what ?? '')) {
      delete e.heads
      Object.assign(e, { per: 'total', ...(x.withMargin === true ? { withMargin: true } : {}) })
    }
    // Two entries for one and the same thing: the customer would pay twice.
    if (list.some((o) => same(o, e) && o.what?.toLowerCase() === e.what?.toLowerCase())) continue
    list.push(e)
  }
  const was = (v: unknown) => (typeof v === 'number' && v > 0 && typed.includes(v) ? v : null)
  const groups = (Array.isArray(j.kids) ? j.kids : []).map((x: Record<string, unknown>): KidsPrice => ({
    count: Number(x?.count), amount: Number(x?.amount),
    ...(Number(x?.percentOff) > 0 ? { percentOff: Number(x.percentOff) } : {}), ...(Number(x?.off) > 0 ? { off: Number(x.off) } : {}),
  }))
  const known = [...typed, ...ever]
  // Every figure was typed at some time, and there are two groups at least: else it is one price for all.
  const kids = groups.length > 1 && groups.every((g) => Number.isInteger(g.count) && g.count > 0 && g.count < 20 && known.includes(g.amount)
    && (!g.percentOff || known.includes(g.percentOff)) && (!g.off || (known.includes(g.off) && g.off < g.amount))) ? groups : null
  const [percent, off] = [Number(j.childOff?.percent), was(j.childOff?.amount)]
  return { list, kids, child: was(j.child), childOff: percent > 0 && percents.includes(percent) ? { percent } : off ? { amount: off } : null, agreed: was(j.agreed), unsure: typeof j.unsure === 'string' && j.unsure.trim() ? j.unsure.trim() : null }
}

const wordsOf = (x: string) => x.toLowerCase().replace(/candlelight|candlelit/g, 'candle light').match(/[a-z]{4,}/g)?.filter((w) => !/^(with|from|private|extra)$/.test(w)).map((w) => w.replace(/s$/, '')) ?? []

/** Does this line speak of that extra? More than half of its words are in it. */
export function speaksOf(line: string, x: Extra): boolean {
  const [has, wants] = [wordsOf(line), wordsOf(x.what ?? '')]
  return wants.length > 0 && wants.filter((w) => has.some((h) => h.startsWith(w) || w.startsWith(h))).length > wants.length / 2
}

/** The line is about that extra and nothing else: "Candle light dinner in Ella, unless arranged on request". */
export function onlyThatExtra(line: string, x: Extra): boolean {
  const wants = wordsOf(x.what ?? '')
  const rest = wordsOf(line).filter((w) => !/^(?:unles|arranged|request|listed|included|ticket|fee|charge|cost|optional|available|payable|directly|other)$/.test(w))
  return rest.length > 0 && speaksOf(line, x) && rest.every((w) => wants.some((h) => h.startsWith(w) || w.startsWith(h)))
}

/** Any word of the extra stands in the line: "is the show for 6 or 10?". */
export const wordsShared = (line: string, x: Extra) => wordsOf(x.what ?? '').some((w) => wordsOf(line).includes(w))

/** What the customer pays for is not "on request". */
export function notOnRequest(text: string, extras: Extra[]): string {
  return text.split('\n').map((line) => (!extras.some((x) => speaksOf(line, x)) ? line : line
    .replace(/\b(is|are) (?:available |possible )?on request\b/gi, '$1 included')
    .replace(/\bcan be (?:arranged|added|booked)(?: for you)?(?: on request)?\b/gi, 'is included')
    // "(total 5000)": our figure, not for the customer.
    .replace(/\s*\([^()]*\d{3,}[^()]*\)/g, '')
    .replace(/\s*[,(]?\s*\b(?:available |possible )?on request\b\)?/gi, '')
    .replace(/\s*\(?\boptional\b\)?:?/gi, ''))).join('\n')
}

/** "Jeep safari" paid for 5 of 6: the line says so, also after the number changes. */
export function namesHeads(line: string, extras: Extra[], people: number): string {
  const x = extras.find((e) => (e.per === 'person' || e.heads) && speaksOf(line, e))
  const count = /\s*,?\s*\(?\b(?:included )?(?:for|only for)\s+(?:the\s+)?(?:\d+|two|three|four|five|six|seven|eight|nine)(?: of \d+)? (?:travell?ers|people|persons|guests|adults)\b\)?/i
  if (!x || /\bcouple\b/i.test(line)) return line
  const bare = line.replace(count, '')
  return x.heads && x.heads < people ? `${bare} for ${x.heads} travellers` : bare
}

/** The same item in other words stands once: "Boat trip to Pigeon Island" and "Pigeon Island boat trip". */
export function withoutTwins(lines: string[]): string[] {
  const key = (x: string) => (/\bextra beds?\b/i.test(x) ? 'extra bed'
    : [...new Set(x.toLowerCase().match(/[a-z]{3,}/g)?.filter((w) => !/^(for|the|and|with|travell?ers?|people|guests|one|two|three|four|five|six)$/.test(w)).map((w) => w.replace(/s$/, '')) ?? [])].sort().join(' '))
  return lines.filter((x, i) => !key(x) || lines.findIndex((y) => key(y) === key(x)) === i)
}
