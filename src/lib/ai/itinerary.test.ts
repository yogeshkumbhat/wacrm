import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  team: true,
  engineSendText: vi.fn(async () => ({ whatsapp_message_id: 'x' })),
  engineSendMedia: vi.fn(async () => ({ whatsapp_message_id: 'x' })),
  generateRaw: vi.fn(),
}))
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from(table: string) {
      const data = table === 'messages' ? h.rows
        : table === 'contact_tags' ? (h.team ? [{ tag_id: 't' }] : []) : { id: 't' }
      const c: Record<string, unknown> = {}
      for (const k of ['select', 'eq', 'order']) c[k] = () => c
      c.limit = async () => ({ data, error: null })
      c.maybeSingle = async () => ({ data, error: null })
      return c
    },
  }),
}))
vi.mock('./config', () => ({ loadAiConfig: async () => ({ provider: 'anthropic', model: 'm', apiKey: 'k' }) }))
vi.mock('./usage', () => ({ logAiUsage: async () => {} }))
vi.mock('./generate', () => ({ generateRaw: h.generateRaw }))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText, engineSendMedia: h.engineSendMedia, engineShowTyping: async () => true,
}))

import {
  amountsIn, changesBetween, handleTeamItinerary, itineraryApi, itineraryTurn, nextSuchDate, parseModelRequest, parsePlanEdit,
  PDF_SENT, questionsFor, questionText, threadFrom, tripsText, USAGE_TEXT, type PdfBody, type SiteTrip,
} from './itinerary'

const lanka: SiteTrip = {
  id: 7, title: 'Sri Lanka Adventures (2N3D) Kandy 2N', country: 'Sri Lanka', nights: 2, draft: false,
  hotelStyles: [], hotelStyleNames: [],
  days: [{ n: 1, title: 'Arrive', stay: 'Kandy' }, { n: 2, title: 'Kandy', stay: 'Kandy' }, { n: 3, title: 'Leave', stay: null }],
}
const full = { tripId: 7, customerName: 'Rahul', startDate: '2027-02-12', adults: 2, price: { amount: 85000, per: 'person' } }
const parse = (o: object) => parseModelRequest(JSON.stringify(o))!
const ask = (o: object, text = '85000 pp') => questionsFor(parse(o), [lanka], text, '2026-12-27')

describe('what is asked before a PDF', () => {
  it('asks nothing when the essentials are there, hotels or not', () => {
    expect(ask(full).questions).toEqual([])
  })
  it('asks for everything missing in one go', () => {
    const q = ask({ tripId: 7 })
    expect(q.questions).toEqual([
      'Start date?', 'How many adults and children?', 'Price, per person or total?',
      'Hotel names, if you want them in the PDF?', "Customer's name?",
    ])
    expect(questionText(q)).toContain('say "skip"')
  })
  it('does not ask for what the team left out on purpose', () => {
    expect(ask({ ...full, price: null, declined: ['price'] }).questions).toEqual([])
    expect(ask({ tripId: 7, skip: true }).questions).toEqual([])
  })
  it('cannot be skipped without a plan', () => {
    const q = ask({ destination: 'Bali', skip: true })
    expect(q.canSkip).toBe(false)
    expect(q.questions[0]).toContain('no saved trip for Bali')
  })
  it('notices nights that do not fit the days', () => {
    expect(ask({ ...full, nights: 3 }).questions[0]).toContain('You asked for 3N, and the saved Sri Lanka trip is 2N.')
    expect(ask({ ...full, tripId: null, nights: 4, days: [{ title: 'a' }, { title: 'b' }] }).questions[0]).toContain('has 2 days, but 4 nights')
  })
  it('never prints a price the team did not type', () => {
    expect(ask({ ...full, price: { amount: 170000, per: 'total' } }).questions[0]).toContain('What price')
  })
  it('asks about a date in the past', () => {
    expect(ask({ ...full, startDate: '2026-02-12' }).questions[0]).toContain('12 Feb 2026 has already passed')
  })
  it('asks which trip when only a place with trips of several lengths is named', () => {
    const long = { ...lanka, id: 8, title: 'Emerald Coast 3N4D', nights: 3, days: [...lanka.days, { n: 4, title: 'x', stay: null }] }
    const which = (text: string) => questionsFor(parse({ tripId: 7 }), [lanka, long], text, '2026-12-27').questions[0]
    expect(which('/itinerary sri lanka')).toBe('Which Sri Lanka trip: 2N (Kandy 2N) or 3N (Emerald Coast)?')
    expect(which('/itinerary sri lanka 2n')).toBe('Start date?')
    expect(which('/itinerary sri lanka adventures')).toBe('Start date?')
  })
  it('asks which hotel class when the trip has several', () => {
    const two = { ...lanka, hotelStyles: ['THREE_STAR', 'FOUR_STAR'], hotelStyleNames: ['3 star', '4 star'] }
    expect(questionsFor(parse(full), [two], '85000', '2026-12-27').questions).toContain('Which hotels: 3 star or 4 star?')
  })
})

describe('changing a PDF that was sent', () => {
  const sent: PdfBody = {
    tripId: 7, title: null, destination: 'Sri Lanka', customerName: 'Rahul', startDate: '2027-02-12', nights: 2, adults: 2, children: null,
    infants: null, tier: null, days: [], hotels: [], price: { amount: 85000, per: 'person' }, inclusions: [], exclusions: [], notes: null,
  }
  const make = vi.fn<(b: PdfBody) => Promise<never>>(async () => ({ url: 'u' }) as never)
  const turn = (say: string, first: object, edit: object) => {
    make.mockClear()
    return itineraryTurn(
      [{ who: 'team', text: '/itinerary Rahul 85000 pp' }, { who: 'bot', text: PDF_SENT, sent }, { who: 'team', text: say }],
      { ask: async (sys) => JSON.stringify(sys.startsWith('You edit') ? edit : first), trips: async () => [lanka], make, now: new Date('2026-12-27') },
    )
  }
  it('keeps what the reading forgot, and says exactly what differs', async () => {
    const r = await turn('90k', { tripId: 7, price: { amount: 90000, per: 'person' } }, { changed: null })
    expect(r).toMatchObject({ kind: 'pdf', changed: 'price ₹90,000 per person' })
    expect(make.mock.calls[0][0]).toMatchObject({ customerName: 'Rahul', startDate: '2027-02-12', adults: 2 })
  })
  it('never says "changed" when nothing did', async () => {
    const r = await turn('day 2 without the lake', full, { order: [1, 2, 3], changed: 'lake removed' })
    expect(r).toMatchObject({ kind: 'text', text: expect.stringContaining('did not find anything to change') })
    expect(make).not.toHaveBeenCalled()
  })
  it('an added day adds a night', async () => {
    const r = await turn('one more day in Kandy', full, { add: [{ after: 2, title: 'Free day', text: '- Free' }], changed: 'free day added' })
    expect(r).toMatchObject({ kind: 'pdf', changed: 'free day added' })
    expect(make.mock.calls[0][0].nights).toBe(3)
  })
  it('takes the price out when asked', async () => {
    expect(await turn('remove price', { ...full, price: null, declined: ['price'] }, {})).toMatchObject({ kind: 'pdf', changed: 'price removed' })
  })
  it('refuses an edit that names a day that is not there', () => {
    const plan = { raw: [{ saved: 1 }, { saved: 2 }, { saved: 3 }], shown: [{ title: 'a' }, { title: 'b' }, { title: 'c' }] }
    const days = (o: object) => parsePlanEdit(JSON.stringify(o), plan)?.days?.map((d) => d.title ?? d.saved)
    expect(parsePlanEdit('{"edit":[{"day":4,"title":"a"}]}', plan)).toBeNull()
    expect(parsePlanEdit('{"order":[1,2]}', plan)).toBeNull()
    expect(parsePlanEdit('{"edit":[{"day":1,"title":"a"}]}', plan)?.days).toBeNull()
    expect(parsePlanEdit('{"inclusions":"- Visa\\n- Cab"}', plan)?.inclusions).toEqual(['Visa', 'Cab'])
    expect(days({ swap: [[1, 3]] })).toEqual([3, 2, 1])
    expect(days({ remove: [2], add: [{ after: 0, title: 'x' }, { after: 3, title: 'y' }] })).toEqual(['x', 1, 3, 'y'])
  })
  it('names each change', () => {
    expect(changesBetween(sent, { ...sent, startDate: '2027-03-07', adults: 3, children: 1, price: { amount: 120000, per: 'total' } }, null))
      .toEqual(['start date 7 Mar 2027', '3 adults, 1 child', 'price ₹1,20,000 total'])
  })
})

describe('dates', () => {
  it('a day and month mean the next one, a typed past year is left to ask about', () => {
    expect(nextSuchDate('2026-06-09', '9 jun', '2026-12-27')).toBe('2027-06-09')
    expect(nextSuchDate('2025-12-30', '30 dec', '2026-12-27')).toBe('2026-12-30')
    expect(nextSuchDate('2026-12-12', '12/12/26', '2026-12-27')).toBe('2026-12-12')
    expect(nextSuchDate('2026-06-26', '26 jun', '2026-12-27')).toBe('2027-06-26')
  })
})

describe('reading', () => {
  it('reads amounts the way people type them', () => {
    expect(amountsIn('85k pp, 1.2 lakh total, 60,000 and 2L')).toEqual([85000, 120000, 60000, 200000])
  })
  it('survives text around the JSON and refuses non-JSON', () => {
    expect(parseModelRequest('Here:\n```json\n{"tripId":7}\n```')?.tripId).toBe(7)
    expect(parseModelRequest('sorry')).toBeNull()
  })
  it('lists trips by country with the route', () => {
    expect(tripsText([lanka])).toContain('*Sri Lanka*\n2N: Kandy 2N')
  })
  it('is on only for the configured account', () => {
    const env = { PAYLINK_ACCOUNT_ID: 'a', PAYLINK_API_SECRET: 's', PAYLINK_API_URL: 'https://x.com/api/bot/payment-link' } as unknown as NodeJS.ProcessEnv
    expect(itineraryApi('a', env)?.url).toBe('https://x.com/api/bot/itinerary')
    expect(itineraryApi('b', env)).toBeNull()
  })
})

const NOW = Date.now()
let n = 0
const row = (sender: string, text: string, minsAgo: number, type = 'text') => ({
  message_id: `m${++n}`, sender_type: sender, content_type: type, content_text: text, media_url: null,
  created_at: new Date(NOW - minsAgo * 60_000).toISOString(),
})

describe('which messages belong to a request', () => {
  it('starts at the last command', () => {
    const rows = [row('customer', 'day 2 Ella', 0), row('bot', '', 1, 'document'), row('customer', '/itinerary b', 2), row('customer', '/itinerary a', 9)]
    expect(threadFrom(rows as never, new Date())?.map((l) => l.text)).toEqual(['/itinerary b', '[sent the itinerary PDF]', 'day 2 Ella'])
  })
  it('a message an hour later is ordinary chat', () => {
    expect(threadFrom([row('customer', 'hi', 0), row('customer', '/itinerary a', 90)] as never, new Date())).toBeNull()
  })
})

describe('handleTeamItinerary', () => {
  const site = vi.fn()
  const send = (text: string, id: string) => handleTeamItinerary({
    accountId: 'acct', configOwnerUserId: 'u', contactId: 'c', conversationId: `conv-${n}`, messageId: id, text, debounceMs: 0,
  })
  const run = (text: string, before: Record<string, unknown>[] = []) => {
    const r = row('customer', text, 0)
    h.rows = [r, ...before]
    return send(text, r.message_id)
  }
  beforeEach(() => {
    vi.clearAllMocks()
    h.team = true
    vi.stubEnv('PAYLINK_ACCOUNT_ID', 'acct')
    vi.stubEnv('PAYLINK_API_SECRET', 's')
    vi.stubEnv('PAYLINK_API_URL', 'https://x.com/api/bot/payment-link')
    site.mockImplementation(async (_u: string, o: RequestInit) => new Response(JSON.stringify(o.method === 'POST'
      ? { url: 'https://x.com/a.pdf', filename: 'Rahul.pdf', title: 'Sri Lanka', nights: 2, days: 3, dates: null, travellers: null, customerName: 'Rahul', price: null, hotels: [], missing: ['hotels'] }
      : { trips: [lanka] })))
    vi.stubGlobal('fetch', site)
    h.generateRaw.mockResolvedValue({ text: JSON.stringify(full), usage: null, provider: 'anthropic', model: 'm' })
  })

  it('sends the PDF without a caption, then what to check', async () => {
    expect(await run('/itinerary Rahul Sri Lanka 85000 pp')).toBe(true)
    expect(h.engineSendMedia).toHaveBeenCalledWith(expect.objectContaining({ kind: 'document', filename: 'Rahul.pdf' }))
    expect((h.engineSendMedia.mock.calls as unknown[][])[0][0]).not.toHaveProperty('caption')
    expect(h.engineSendText).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('Not in the PDF: hotels.') }))
  })
  it('a customer typing the command gets the normal bot', async () => {
    h.team = false
    expect(await run('/itinerary Sri Lanka')).toBe(false)
    expect(h.generateRaw).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })
  it('ordinary team chat is left alone and costs nothing', async () => {
    expect(await run('good morning')).toBe(false)
    expect(h.generateRaw).not.toHaveBeenCalled()
  })
  it('bare command explains itself, /trips lists, neither uses the model', async () => {
    await run('/itinerary')
    expect(h.engineSendText).toHaveBeenLastCalledWith(expect.objectContaining({ text: USAGE_TEXT }))
    await run('/trips')
    expect(h.engineSendText).toHaveBeenLastCalledWith(expect.objectContaining({ text: expect.stringContaining('Sri Lanka') }))
    expect(h.generateRaw).not.toHaveBeenCalled()
  })
  it('only the last of two quick messages is answered', async () => {
    const first = row('customer', '/itinerary Bali', 0)
    h.rows = [row('customer', 'Day 1: Ubud', 0), first]
    expect(await send('/itinerary Bali', first.message_id)).toBe(true)
    expect(h.generateRaw).not.toHaveBeenCalled()
  })
  it('thanks after the PDF gets no reply and no second PDF', async () => {
    h.generateRaw.mockResolvedValue({ text: '{"intent":"none"}', usage: null, provider: 'anthropic', model: 'm' })
    expect(await run('thanks', [row('bot', '', 1, 'document'), row('customer', '/itinerary a', 2)])).toBe(false)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })
  it('a change before a PDF is made on the full plan, by a second reading', async () => {
    const two = { ...lanka, days: lanka.days.map((d) => ({ ...d, text: `old text ${d.n}`, meals: 'Dinner' })) }
    site.mockImplementation(async (_u: string, o: RequestInit) => new Response(JSON.stringify(o.method === 'POST' ? { url: 'u', filename: 'f', title: 'T', nights: 2, days: 3, hotels: [], missing: [] } : { trips: [two] })))
    const reply = (o: object) => ({ text: JSON.stringify(o), usage: null, provider: 'anthropic', model: 'm' })
    h.generateRaw
      .mockResolvedValueOnce(reply({ ...full, planChange: true }))
      .mockResolvedValueOnce(reply({ edit: [{ day: 2, text: 'old text 2\n- Lunch', meals: 'Lunch, dinner' }] }))
    await run('/itinerary a 85000 pp, add lunch on day 2')
    expect(h.generateRaw.mock.calls[1][0].systemPrompt).toContain('meals: Dinner\nold text 2')
    expect(JSON.parse(site.mock.calls.at(-1)![1].body).days).toEqual([
      { saved: 1 }, { saved: 2, title: 'Kandy', text: 'old text 2\n- Lunch', meals: 'Lunch, dinner', stay: 'Kandy' }, { saved: 3 },
    ])
  })
  it('never makes another length than asked without a question', async () => {
    h.generateRaw.mockResolvedValue({ text: JSON.stringify({ ...full, nights: null, skip: true }), usage: null, provider: 'anthropic', model: 'm' })
    await run('/itinerary a sri lanka 3N 85000 pp')
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('You asked for 3N') }))
  })
  it('"keep 2N" settles the length, whatever the model made of it', async () => {
    h.generateRaw.mockResolvedValue({ text: JSON.stringify({ ...full, nights: 3 }), usage: null, provider: 'anthropic', model: 'm' })
    await run('ok keep 2N only', [row('bot', 'You asked for 3N ...', 1), row('customer', '/itinerary a sri lanka 3N 85000 pp', 2)])
    expect(h.engineSendMedia).toHaveBeenCalledTimes(1)
  })
  it('answers a question about the saved trips', async () => {
    h.generateRaw.mockResolvedValue({ text: '{"intent":"answer","answer":"One: Kandy 2N."}', usage: null, provider: 'anthropic', model: 'm' })
    await run('/itinerary which lanka trips?')
    expect(h.engineSendText).toHaveBeenCalledWith(expect.objectContaining({ text: 'One: Kandy 2N.' }))
    expect(h.engineSendMedia).not.toHaveBeenCalled()
  })
  it('says so when the site is down', async () => {
    site.mockResolvedValue(new Response('{}', { status: 500 }))
    expect(await run('/itinerary Rahul Sri Lanka')).toBe(true)
    expect(h.engineSendText).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('could not make the PDF') }))
  })
})
