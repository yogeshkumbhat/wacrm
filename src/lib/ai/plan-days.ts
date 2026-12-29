/**
 * The model sometimes writes day lines that do not fit the nights line of the same plan: a
 * dawn safari on the day they reach Yala, or a third day in Mirissa when it has two nights.
 */
const STOP = /([A-Za-z][A-Za-z ]*?)\s*(\d{1,2})\s*N\b/g

interface Stop { place: string; nights: number; /** The day they get there. */ from: number }

/** What does not fit in the day lines of this plan, written for the model; null when all does. */
export function planDaysFault(text: string): string | null {
  const lines = text.split('\n')
  const days = lines.flatMap((l) => {
    const m = l.match(/^\W*Day\s*(\d{1,2})(?:\s*(?:-|to|&|and)\s*(\d{1,2}))?/i)
    return m ? [{ from: Number(m[1]), to: Number(m[2] ?? m[1]), text: l }] : []
  })
  if (days.length < 3) return null
  for (const line of lines) {
    const stops: Stop[] = []
    for (const m of line.matchAll(STOP)) {
      const last = stops[stops.length - 1]
      stops.push({ place: m[1].trim(), nights: Number(m[2]), from: last ? last.from + last.nights : 1 })
    }
    const total = stops.reduce((n, s) => n + s.nights, 0)
    // Only the nights line of this very plan: its days run from 1 to the nights plus 1.
    if (stops.length < 2 || days[0].from !== 1 || days[days.length - 1].to !== total + 1) continue
    const wrong = [safari(stops, days), ...stops.slice(1).map((s) => arrival(s, days))].filter(Boolean)
    if (wrong.length === 0) return null
    const right = stops.map((s) => `${s.place} from Day ${s.from} to Day ${s.from + s.nights}`).join(', ')
    return `Nights "${line.trim()}" mean: ${right}. ${wrong.join(' ')}`
  }
  return null
}

type Day = { from: number; to: number; text: string }

function safari(stops: Stop[], days: Day[]): string | null {
  const yala = stops.find((s) => /yala$/i.test(s.place))
  if (!yala?.nights) return null
  const [first, last] = [yala.from + 1, yala.from + yala.nights]
  const on = days.filter((d) => /safari/i.test(d.text)
    && !/\b(no|madu|river|boat) safari|next (morning|day)|afternoon|evening|minneriya|udawalawe|wilpattu|kaudulla/i.test(d.text))
  if (!on.length || on.some((d) => d.from <= last && d.to >= first)) return null
  return `They wake up at Yala on Day ${first}, so the dawn safari is on Day ${first}${last > first ? ` to ${last}` : ''}, never earlier or later.`
}

/** The day they move to a town has to say so. */
function arrival(s: Stop, days: Day[]): string | null {
  const town = s.place.split(' ').find((w) => w.length > 3)
  const on = days.filter((d) => d.from <= s.from && d.to >= s.from)
  if (!town || !on.length || on.some((d) => new RegExp(town, 'i').test(d.text))) return null
  return `Day ${s.from} has to end in ${s.place}, and its line does not say so.`
}

/** A day by day plan that starts on a date already gone ("from 25 December 2026", two days later). */
export function passedStartFault(text: string, now = new Date()): string | null {
  if ((text.match(/^\W*Day\s*\d/gim) ?? []).length < 3) return null
  const today = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  const months = 'jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec'
  const dates = [...text.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${months})[a-z]*\\.?,?\\s+(20\\d\\d)\\b`, 'gi'))].map((m) => ({
    said: m[0],
    iso: `${m[3]}-${String(months.split('|').indexOf(m[2].toLowerCase()) + 1).padStart(2, '0')}-${m[1].padStart(2, '0')}`,
  }))
  // One date still to come means the plan is for that one, and the other is only spoken of.
  if (!dates.length || dates.some((d) => d.iso > today)) return null
  return `${dates[0].said} has already passed: today is ${today}. Say so in the first sentence, use the same day next year, and ask if that is right.`
}

/** The temple stands in a day line, and below it "there is no time for the Temple of the Tooth". */
export function templeFault(text: string): string | null {
  const none = /\bno time for (?:the )?temple|temple[^.\n]{0,40}(?:time nahi|ke liye time nahi|nahi ho pa)/i.test(text)
  if (!none || !/^\W*Day\s*\d[^\n]*(?:Temple of the|Tooth)/im.test(text)) return null
  return 'The plan says there is no time for the Temple of the Tooth, and a day line has it: take it out of the day line.'
}

/** The stops of a nights line, "Kandy 2N · Yala 1N": the last such line in the text, or none. */
export function routeIn(text: string): { place: string; nights: number }[] {
  const lines = text.split(/[\n;]/).map((l) => [...l.matchAll(/([A-Z][A-Za-z' ]*?)\s*(\d{1,2})\s*N\b(?!\s*\/)/g)].map((m) => ({ place: m[1].trim(), nights: Number(m[2]) })))
  return lines.filter((l) => l.length > 1).pop() ?? []
}

export const routeText = (r: { place: string; nights: number }[]) => r.map((x) => `${x.place} ${x.nights}N`).join(' · ')

/** Five nights of hotels under a heading (or a price) for six. */
export function nightsSumFault(text: string): string | null {
  const route = routeIn(text)
  const said = [...new Set([...text.matchAll(/\b(\d{1,2})\s*(?:Nights?|raat)\s*\/\s*\d{1,2}\s*(?:Days?|din)\b/gi)].map((m) => Number(m[1])))]
  const sum = route.reduce((a, x) => a + x.nights, 0)
  const days = [...text.matchAll(/^\W*Day\s*(\d{1,2})(?:\s*(?:-|to|&|and)\s*(\d{1,2}))?/gim)].map((m) => Number(m[2] ?? m[1]))
  const last = Math.max(...days)
  // The nights are right and the day lines run on: "7 Nights / 8 Days" with a Day 9.
  if (route.length && said.length === 1 && said[0] === sum && days.length > 2 && last > sum + 1) return `${sum} nights are ${sum + 1} days, and the day lines go to Day ${last}: the last line is Day ${sum + 1}, the flight home.`
  if (!route.length || said.length !== 1 || said[0] === sum) return null
  return `The nights line "${routeText(route)}" adds up to ${sum} nights, and the plan says ${said[0]} nights. The customer's number of nights is right: give the missing nights to a stop, or take them away, and correct the day lines and the price to that number.`
}

/**
 * "We can make it 2 nights in Kandy and take one from Bentota" is offered once, and never to
 * somebody who named the nights: said again it reads as if nobody listened.
 */
export function dropRepeatedKandyOffer(text: string, chat: { role: string; content: string }[]): string {
  const offer = /[;,.]?[ \t]*(?:(?:but|and|or|if you like|lekin|ya|aur),?[ \t]*)?(?:we|you|hum|aap)\b[^.;\n]{0,40}(?:\b2 (?:nights?|raat(?:ein)?)\b[^.;\n]{0,15}\bKandy|\bKandy\b[^.;\n]{0,15}\b2 (?:nights?|raat(?:ein)?))\b[^.;\n]*(?:take one|one less|same price|ek raat)[^.;\n]*[.;]?/gi
  const named = chat.some((m) => m.role === 'user' && /\bkandy\b[^,.;\n]{0,8}\b(?:1|one|ek)\b|\b(?:1|one|ek)\s*(?:nights?|raat|n)?\s*(?:in\s+)?kandy\b/i.test(m.content))
  const before = chat.some((m) => m.role === 'assistant' && m.content.search(offer) >= 0)
  return named || before ? text.replace(offer, '.').replace(/\n\.(?=\n|$)/g, '') : text
}

/** "Please do not use the earlier link" to somebody who never got a payment link. */
export function dropLinkWarning(text: string, chat: { role: string; content: string }[]): string {
  if (chat.some((m) => m.role === 'assistant' && /payment link|pay the booking amount|rzp\.|\[\[PAYLINK/i.test(m.content) && /https?:\/\/\S*(?:rzp|pay)|\[\[PAYLINK|To confirm your booking/i.test(m.content))) return text
  return text.replace(/[^.\n]*\b(?:earlier|previous|old|pehle wala|purana) (?:payment )?link\b[^.\n]*\.?[ \t]*/gi, '').replace(/\n{3,}/g, '\n\n').trim()
}
