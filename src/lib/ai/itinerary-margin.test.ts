import { describe, expect, it, vi } from 'vitest'
vi.mock('./admin-client', () => ({ supabaseAdmin: () => ({}) }))
vi.mock('@/lib/flows/meta-send', () => ({ engineSendText: vi.fn(), engineSendMedia: vi.fn(), engineShowTyping: vi.fn() }))

import { itineraryTurn, type SiteTrip, type ThreadLine } from './itinerary'
import type { CostRates } from './itinerary-cost'

// Made up figures. Two nights, two adults: 4 star (2 x 2000 + 3 x 1000) / 2 = 3500, 3 star 2500.
const rates: CostRates = {
  room: { THREE_STAR: [1000, 1500], FOUR_STAR: [2000, 2500], FIVE_STAR: [4000, 5000] },
  child: { THREE_STAR: 100, FOUR_STAR: 200, FIVE_STAR: 300 },
  festive: { THREE_STAR: 0, FOUR_STAR: 0, FIVE_STAR: 0 }, car: [[3, 1000]], each: 0, asOf: 'May 2020',
}
const lanka: SiteTrip = {
  id: 7, title: 'Sri Lanka', country: 'Sri Lanka', nights: 2, draft: false, hotelStyles: [], hotelStyleNames: [],
  days: [{ n: 1, title: 'Arrive', stay: 'Kandy' }, { n: 2, title: 'Kandy', stay: 'Kandy' }, { n: 3, title: 'Leave', stay: null }],
}
const trip = { tripId: 7, saved: true, customerName: 'Rahul', startDate: '2027-02-12', adults: 2, tier: 'FOUR_STAR' }
const make = vi.fn()
const turn = (thread: ThreadLine[], first: object, withRates = true) => itineraryTurn(thread, {
  ask: async (sys) => (sys.startsWith('You edit') ? '{"edit":[]}' : sys.startsWith('You keep') ? '{"list":[]}' : JSON.stringify(first)),
  trips: async () => [lanka], make, margin: 700, rates: () => (withRates ? rates : null), now: new Date('2026-12-30T10:00:00Z'),
})
const team = (text: string): ThreadLine => ({ who: 'team', text })
const draft = async (text: string, first: object) => {
  const r = await turn([team(text)], first)
  if (r.kind !== 'draft') throw new Error(`no draft: ${JSON.stringify(r)}`)
  return r
}

describe('TEAM types only the margin', () => {
  it('reads an amount far below the cost as the margin', async () => {
    const r = await draft('/itinerary saved Sri Lanka 2N Rahul 600 pp', { ...trip, price: { amount: 600, per: 'person' } })
    expect(r.sent).toMatchObject({ estimated: true, margin: 600, price: { amount: 3500, per: 'person' } })
    expect(r.text).toContain('₹4,100 per person')
    expect(r.text).not.toMatch(/cost|margin|estimate/i)
    expect(r.note).toContain('₹3,500 estimated cost + ₹600 margin')
  })
  it('takes the usual margin when nothing is typed, and asks for no cost', async () => {
    const r = await draft('/itinerary saved Sri Lanka 2N Rahul', trip)
    expect(r.note).toContain('₹3,500 estimated cost + ₹700 margin')
    expect(r.note).not.toContain('Still needed')
  })
  it('shares a margin for the whole group', async () => {
    const r = await draft('/itinerary saved Sri Lanka 2N Rahul, margin 1000 total', { ...trip, margin: 1000, marginPer: 'total' })
    expect(r.note).toContain('₹3,500 estimated cost + ₹500 margin')
  })
  it('a real cost beats the estimate', async () => {
    const r = await draft('/itinerary saved Sri Lanka 2N Rahul cost 3900 pp', { ...trip, price: { amount: 3900, per: 'person' } })
    expect(r.sent.estimated).toBeFalsy()
    expect(r.note).toContain('₹3,900 cost + ₹700 margin')
  })
  it('adds the margin to the cost of a typed plan', async () => {
    const said = '/itinerary Goa, Neha, 2 adults 1 child, 10 feb, cost 20000 pp\nDay 1: Arrive, check in, beach evening\nDay 2: North Goa sightseeing\nDay 3: Departure'
    const plan = { destination: 'Goa', customerName: 'Neha', startDate: '2027-02-10', adults: 2, children: 1, days: [{ title: 'Arrive' }, { title: 'North Goa' }, { title: 'Departure' }] }
    for (const odd of [{}, { childPrice: 20000 }]) {
      const r = await turn([team(said)], { ...plan, price: { amount: 20000, per: 'person' }, ...odd }, false)
      expect(r).toMatchObject({ kind: 'draft', text: expect.stringContaining('₹20,700 per'), note: expect.stringContaining('₹20,000 cost + ₹700 margin') })
    }
  })
  it('a low amount called cost stays a cost and is questioned', async () => {
    const r = await draft('/itinerary saved Sri Lanka 2N Rahul cost 600 pp', { ...trip, price: { amount: 600, per: 'person' } })
    expect(r.note).toContain('far below our own estimate')
    expect(r.note).toContain('₹600 cost + ₹700 margin')
  })
  it('works the cost out again when the trip changes, the margin stays', async () => {
    const a = await draft('/itinerary saved Sri Lanka 2N Rahul 600 pp', { ...trip, price: { amount: 600, per: 'person' } })
    const r = await turn([team('/itinerary x 600 pp'), { who: 'bot', text: a.text, sent: a.sent }, team('3 star karo')], { ...a.sent, tier: 'THREE_STAR' })
    expect(r).toMatchObject({ kind: 'draft', sent: { margin: 600, price: { amount: 2500 } } })
  })
  it('changes the taxes when TEAM says so', async () => {
    const a = await draft('/itinerary saved Sri Lanka 2N Rahul', trip)
    const r = await turn([team('/itinerary x'), { who: 'bot', text: a.text, sent: a.sent }, team('no tcs')], { ...a.sent })
    expect(r).toMatchObject({ kind: 'draft', note: expect.stringContaining('TCS is not charged'), text: expect.stringContaining('= *₹8,820 to pay*') })
  })
  it('without rates TEAM is asked for the cost, as before', async () => {
    const r = await turn([team('/itinerary saved Sri Lanka 2N Rahul')], trip, false)
    expect(r).toMatchObject({ kind: 'text', text: expect.stringContaining('Our cost') })
  })
  it('never sends our cost to the site', async () => {
    const a = await draft('/itinerary saved Sri Lanka 2N Rahul', trip)
    make.mockResolvedValue({ url: 'u' })
    await turn([team('/itinerary x'), { who: 'bot', text: a.text, sent: a.sent }, team('ok')], {})
    const body = make.mock.calls[0][0]
    expect(body.price).toEqual({ amount: 4200, per: 'person' })
    expect(body.bill).toEqual({ total: 8400, gst: 420, tcs: 168, included: [] })
    expect(a.text).toContain('Total ₹8,400 + 5% GST ₹420 + 2% TCS ₹168 = *₹8,988 to pay*')
    expect(JSON.stringify(body)).not.toMatch(/estimated|noPrice|margin|3500/)
  })
})

describe('a client with a budget', () => {
  const say = async (text: string, extra: object) => {
    const a = await draft('/itinerary saved Sri Lanka 2N Rahul 600 pp', { ...trip, price: { amount: 600, per: 'person' } })
    return turn([team('/itinerary x 600 pp'), { who: 'bot', text: a.text, sent: a.sent }, team(text)], { ...a.sent, price: null, ...extra })
  }
  it('says what fits and what does not, and changes nothing', async () => {
    const r = await say('client is asking for 3200 pp, what can be done?', { price: { amount: 3200, per: 'person' }, budget: { amount: 3200, per: 'person' } })
    expect(r.kind).toBe('text')
    const text = r.kind === 'text' ? r.text : ''
    expect(text).toContain('Same trip: not possible, our cost alone is ₹3,500')
    expect(text).toContain('3 star hotels: ₹3,100 per person with your ₹600 margin. It fits')
  })
  it('names the margin that is left', async () => {
    const r = await say('customer 7600 total bol raha hai, kya karein?', { budget: { amount: 7600, per: 'total' } })
    expect(r).toMatchObject({ kind: 'text', text: expect.stringContaining('if your margin is ₹300 per person, not ₹600') })
  })
  it('stops before a price below our cost is printed', async () => {
    const r = await say('final 3300 pp, done, send pdf', { price: { amount: 3300, per: 'person' }, finalPrice: true, approve: true })
    expect(r).toMatchObject({ kind: 'draft', note: expect.stringContaining('₹400 in all below our cost of ₹7,000') })
  })
})
