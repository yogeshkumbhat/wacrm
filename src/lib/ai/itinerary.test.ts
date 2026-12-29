import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  team: true,
  docs: [] as { title: string; content: string }[],
  engineSendText: vi.fn(async () => ({ whatsapp_message_id: 'x' })),
  engineSendMedia: vi.fn(async () => ({ whatsapp_message_id: 'x' })),
  generateRaw: vi.fn(),
}))
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from(table: string) {
      const data = table === 'messages' ? h.rows : table === 'ai_knowledge_documents' ? h.docs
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

import { draftParts, isUndo,
  amountsIn, changesBetween, handleTeamItinerary, isApproval, usualMargin, itineraryApi, itineraryTurn, nextSuchDate, parseModelRequest, mealLists, parsePlanEdit, plainAmounts,
  PDF_SENT, questionsFor, questionText, threadFrom, tripsText, USAGE_TEXT, type PdfBody, type SiteTrip, extrasIn, extrasOut } from './itinerary'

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
      "Customer's name?", 'Start date?', 'How many adults and children?', 'Our cost, per person or total? I add the margin.',
      'Hotel names, if you want them in the PDF?',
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
    expect(which('/itinerary sri lanka 2n')).toBe("Customer's name?")
    expect(which('/itinerary sri lanka adventures')).toBe("Customer's name?")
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
    expect(r).toMatchObject({ kind: 'pdf', changed: expect.stringMatching(/^price ₹90,000 per person \(was ₹[\d,]+ per person\)$/) })
    expect(make.mock.calls[0][0]).toMatchObject({ customerName: 'Rahul', startDate: '2027-02-12', adults: 2 })
  })
  it('never says "changed" when nothing did', async () => {
    const r = await turn('day 2 without the lake', full, { order: [1, 2, 3], changed: 'lake removed' })
    expect(r).toMatchObject({ kind: 'text', text: expect.stringContaining('did not find anything to change') })
    expect(make).not.toHaveBeenCalled()
  })
  it('an added day adds a night', async () => {
    const r = await turn('one more day in Kandy', full, { add: [{ after: 2, title: 'Free day', text: '- Free' }], changed: 'free day added' })
    expect(r).toMatchObject({ kind: 'draft', sent: { nights: 3 }, note: expect.stringContaining('Changed: free day added.') })
    expect(make).not.toHaveBeenCalled()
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
      .toEqual(['start date 7 Mar 2027', '3 adults, 1 child', expect.stringMatching(/^price ₹1,20,000 total \(was /)])
  })
})

describe('consent', () => {
  it('is only consent when nothing else is said', () => {
    for (const t of ['ok', 'OK 👍', 'yes, send the pdf', 'haan bhej do', 'Looks good', '👍', 'theek hai pdf bana do']) expect(isApproval(t), t).toBe(true)
    for (const t of ['ok but price 90k', 'no', 'ok add Ella', 'yes?? what about day 3', '', 'thanks']) expect(isApproval(t), t).toBe(false)
  })
  it('the margin comes from the server, and nonsense is no margin', () => {
    expect(usualMargin({ ITINERARY_MARGIN_PP: '700' } as never)).toBe(700)
    expect(usualMargin({ ITINERARY_MARGIN_PP: 'abc' } as never)).toBe(0)
    expect(usualMargin({} as never)).toBe(0)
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
    expect(amountsIn('33000pp cost discount 500pp, 85kpp')).toEqual([33000, 500, 85000])
  })
  it('survives text around the JSON and refuses non-JSON', () => {
    expect(parseModelRequest('Here:\n```json\n{"tripId":7}\n```')?.tripId).toBe(7)
    expect(parseModelRequest('sorry')).toBeNull()
  })
  it('leaves no night, dinner or missing airport on a day that became the last', () => {
    const shown = [{ title: 'A', text: '- a', stay: 'Kandy' }, { title: 'B', text: '- Boat\n- Overnight in Colombo', meals: 'Breakfast, dinner', stay: 'Colombo' }, { title: 'C', text: '- Fly home', stay: null }]
    const e = parsePlanEdit('{"remove":[3]}', { raw: shown, shown })
    expect(e?.days?.at(-1)).toEqual({ saved: null, title: 'B', text: '- Boat\n- Transfer to the airport for your flight home', meals: 'Breakfast', stay: null })
  })
  it('reads sadhe, dedh and dhai as figures, but leaves the clock alone', () => {
    expect(amountsIn(plainAmounts('sadhe 42 hazar per adult, dedh lakh total, dhai lakh, sadhe 9 baje'))).toEqual([42500, 150000, 250000, 9])
  })
  it('reads "8 n 12" as two ages, and leaves nights alone', () => {
    expect(plainAmounts('6 nights, 2 kids 8 n 12, dadi')).toBe('6 nights, 2 kids 8 and 12, dadi')
    expect(plainAmounts('5 N 6 D, 5n6d, 4 n')).toBe('5 N 6 D, 5n6d, 4 n')
  })
  it('reads one lakh twenty', () => {
    expect(amountsIn('1 lakh 20 final rakho')).toContain(120000)
  })
  it('keeps the lists in step with the dinners on the days', () => {
    const d = (meals: string) => ({ meals })
    expect(mealLists([d('Dinner'), d('Breakfast, dinner'), d('Breakfast')], ['Daily breakfast', 'Car'], ['Flights', 'Dinners and other meals', 'Gala dinner']))
      .toEqual({ inclusions: ['Daily breakfast', 'Dinner every night', 'Car'], exclusions: ['Flights', 'Meals not listed as included', 'Gala dinner'] })
    expect(mealLists([d(''), d('Dinner'), d(''), d('')], ['Car'], []).inclusions).toEqual(['Dinner on day 2', 'Car'])
  })
  it('sends a long draft in parts of whole days', () => {
    const day = (n: number) => `*Day ${n}*\n${'- a line of the day\n'.repeat(60).trim()}`
    const text = ['*Draft: X*', ...[1, 2, 3, 4, 5].map(day)].join('\n\n')
    const parts = draftParts(text)
    expect(parts.length).toBeGreaterThan(1)
    expect(parts.every((p) => p.length < 4000)).toBe(true)
    expect(parts.join('\n\n')).toBe(text)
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
    h.docs = []
    vi.stubEnv('ITINERARY_MARGIN_PP', '')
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

  /** Plays "ok" under the draft that was just sent. */
  const approve = (word = 'ok') => {
    const calls = h.engineSendText.mock.calls as unknown as [{ conversationId: string; text: string }][]
    const [draft, note] = calls.slice(-2).map(([c]) => c)
    const r = row('customer', word, 0)
    h.rows = [r, row('bot', note.text, 1), row('bot', draft.text, 1), row('customer', '/itinerary a', 2)]
    return handleTeamItinerary({
      accountId: 'acct', configOwnerUserId: 'u', contactId: 'c', conversationId: draft.conversationId, messageId: r.message_id, text: word, debounceMs: 0,
    })
  }
  it('shows a draft first, and "ok" sends the PDF without asking the model again', async () => {
    expect(await run('/itinerary Rahul Sri Lanka 85000 pp')).toBe(true)
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText.mock.calls.length).toBe(2)
    const asked = h.generateRaw.mock.calls.length
    expect(await approve('ok, send pdf')).toBe(true)
    expect(h.generateRaw.mock.calls.length).toBe(asked)
    expect(h.engineSendMedia).toHaveBeenCalledWith(expect.objectContaining({ kind: 'document', filename: 'Rahul.pdf' }))
    expect((h.engineSendMedia.mock.calls as unknown[][])[0][0]).not.toHaveProperty('caption')
    expect(h.engineSendText).toHaveBeenLastCalledWith(expect.objectContaining({ text: expect.stringContaining('Not in the PDF: hotels.') }))
  })
  it('adds the margin to the typed cost and names it only in the note', async () => {
    vi.stubEnv('ITINERARY_MARGIN_PP', '700')
    await run('/itinerary Rahul Sri Lanka 85000 pp')
    const [draft, note] = (h.engineSendText.mock.calls as unknown as [{ text: string }][]).map(([c]) => c.text)
    expect(draft).toContain('₹85,700 per person')
    expect(draft).not.toMatch(/margin|cost|85,000/)
    expect(note).toContain('₹85,700 per person (₹85,000 cost + ₹700 margin)')
    await approve()
    const body = JSON.parse(site.mock.calls.at(-1)![1].body)
    expect(body.price).toEqual({ amount: 85700, per: 'person' })
    expect(JSON.stringify(body)).not.toMatch(/margin|finalPrice/i)
  })
  it('a final price is printed as typed', async () => {
    vi.stubEnv('ITINERARY_MARGIN_PP', '700')
    h.generateRaw.mockResolvedValue({ text: JSON.stringify({ ...full, finalPrice: true }), usage: null, provider: 'anthropic', model: 'm' })
    await run('/itinerary Rahul Sri Lanka final price 85000 pp')
    expect(h.engineSendText).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('₹85,000 per person (as you typed it') }))
  })
  it('an "ok" after a restart, when the draft is no longer known, never sends an unseen PDF', async () => {
    await run('ok', [row('bot', 'some old draft', 1), row('customer', '/itinerary Rahul Sri Lanka 85000 pp', 2)])
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText.mock.calls.length).toBe(2)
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
    await approve()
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
  it('takes the only saved trip of that length without asking which', async () => {
    h.generateRaw.mockResolvedValue({ text: JSON.stringify({ ...full, tripId: null, destination: 'Sri Lanka', nights: 2, saved: true, questions: ['Which Sri Lanka trip: 2N or 8N?'] }), usage: null, provider: 'anthropic', model: 'm' })
    await run('/itinerary saved sri lanka 2N Rahul 85000 pp')
    expect(h.engineSendText).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('2 nights / 3 days') }))
  })
  it('"keep 2N" settles the length, whatever the model made of it', async () => {
    h.generateRaw.mockResolvedValue({ text: JSON.stringify({ ...full, nights: 3 }), usage: null, provider: 'anthropic', model: 'm' })
    await run('ok keep 2N only', [row('bot', 'You asked for 3N ...', 1), row('customer', '/itinerary a sri lanka 3N 85000 pp', 2)])
    expect(h.engineSendText).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('2 nights / 3 days') }))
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

describe('undo', () => {
  it('is only a message that asks for nothing else', () => {
    for (const t of ['undo', 'wapas pehle jaisa kar do', 'pehle jaisa kardo', 'undo last change']) expect(isUndo(t), t).toBe(true)
    for (const t of ['pehle jaisa kar do, aur hotel badlo', 'pehle din free karo', 'undo day 3 only']) expect(isUndo(t), t).toBe(false)
  })
})

describe('extrasIn', () => {
  it('reads each extra with its own amount, and nothing that is a cost or a discount', () => {
    expect(extrasIn('ella rock ke liye guide 4000 total, horton plains jeep 3500 per person, dono jodo included me'))
      .toEqual([{ amount: 4000, per: 'total' }, { amount: 3500, per: 'person' }])
    expect(extrasIn('58500 pp cost, visa 2200 per person included')).toEqual([{ amount: 2200, per: 'person' }])
    expect(extrasIn('cost 1,04,000 for two, 2000 discount, breakfast included, kid 28000')).toEqual([])
    expect(extrasIn('kayaking 2500 optional, day 3 me add karo')).toEqual([])
    expect(extrasIn('60000 included')).toEqual([])
    expect(extrasIn('sedan ki jagah innova 18000')).toEqual([{ amount: 18000, per: 'total' }])
    expect(extrasIn('30000 per adult cost, kid 15000. innova 15000 total, kathakali tickets 400 per person, dono jodo')).toEqual([{ amount: 15000, per: 'total' }, { amount: 400, per: 'person' }])
  })
})

describe('extrasOut', () => {
  const innova = { amount: 15000, per: 'total' as const, what: 'innova' }
  const tickets = { amount: 400, per: 'person' as const, what: 'kathakali show' }
  const tempo = { amount: 22000, per: 'total' as const }
  const old = [innova, tickets]
  it('takes out what they name, by name or by amount', () => {
    expect(extrasOut('innova ki jagah tempo traveller 22000. day 5 pe temple bhi', old, [tempo])).toEqual({ out: [innova], unclear: false })
    expect(extrasOut('tempo 22000 instead of innova', old, [tempo]).out).toEqual([innova])
    expect(extrasOut('15000 hatao, innova nahi ja rahi', old, []).out).toEqual([innova])
    expect(extrasOut('remove 15000. dono bachcho ko 1000 discount', old, []).out).toEqual([innova])
    expect(extrasOut('extra hatao', [innova], []).out).toEqual([innova])
  })
  it('corrects an amount instead of charging twice', () => {
    const whale = { amount: 5500, per: 'person' as const, what: 'whale watching' }
    const total = { amount: 16500, per: 'total' as const }
    expect(extrasOut('whale watching sirf 3 log ka lagega, 16500 total, 22000 nahi', [whale], [total], 4).out).toEqual([whale])
    expect(extrasOut('whale watching 16500 total', [whale], [total], 4).out).toEqual([whale])
    expect(extrasOut('ek aur whale watching 16500 total', [whale], [total], 4).out).toEqual([])
    expect(extrasOut('22000 hatao', [whale], [], 4).out).toEqual([whale])
  })
  it('leaves the rest alone', () => {
    expect(extrasOut('seetha temple hata do, innova same', old, []).out).toEqual([])
    expect(extrasOut('innova wala discount hatao', old, []).out).toEqual([])
    expect(extrasOut('galle ki jagah madu river, guide 4000 jodo', old, [{ amount: 4000, per: 'total' }])).toEqual({ out: [], unclear: false })
    expect(extrasOut('van ki jagah bus 22000', old, [tempo])).toEqual({ out: [], unclear: true })
  })
})
