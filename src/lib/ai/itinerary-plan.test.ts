import { describe, expect, it, vi } from 'vitest'
vi.mock('./admin-client', () => ({ supabaseAdmin: () => ({}) }))
vi.mock('@/lib/flows/meta-send', () => ({}))
import { withoutTeamRemarks, customerFacts, hotelsIn, knowledgeFor, knowledgePlace, NO_HOTEL, parsePlan, pickHotels, planningText, repeatedSights, stopsOf, withMargin, keepDescriptions, keyWords, noLongerExtra } from './itinerary-plan'
import { itineraryTurn, type PdfBody, type ThreadLine } from './itinerary'

const k = { place: 'Atlantis', text: `# Atlantis travel knowledge base: Acme
## AI instructions
#### Prices
- What the AI must do: SECRETRULE never give a price.
#### Choosing an itinerary
- What the AI must do: Offer Coral Bay first.
## Visa
#### Need
- Answer: VISATEXT
## Places and itineraries
#### 2 nights / 3 days, option A
- Day by day: Port Town, Coral Bay
- Status: DRAFTSTATUS
## Hotels
#### Port Town, 3-star
- Suggest first (used): Harbour Inn (near the port); Port Lodge
- Status: x
#### Port Town, 4-star
- Suggest first (used): Harbour Grand
#### Coral Bay area, 4-star
- Suggest first (used): Reef Resort. Category to confirm: Maybe Hotel
- More hotels (contact list): Lagoon House
#### Port Town round trip with Coral Bay, 3-star set
- Suggest first (used): Port Town: Port Lodge. All with breakfast.
` }

describe('knowledge', () => {
  it('is found by the title of the document and the destination', () => {
    expect(knowledgePlace('Atlantis travel knowledge base: Acme')).toBe('Atlantis')
    expect(knowledgePlace('Office rules')).toBeNull()
    expect(knowledgeFor([k], 'atlantis south')).toBe(k)
    expect(knowledgeFor([k], 'Bali')).toBeNull()
    expect(knowledgeFor([k], null)).toBeNull()
  })
  it('gives the planner routes and rules, not visas, price rules or hotels', () => {
    const t = planningText(k)
    expect(t).toContain('Offer Coral Bay first')
    expect(t).toContain('option A')
    expect(t).not.toMatch(/SECRETRULE|VISATEXT|Harbour|DRAFTSTATUS/)
  })
})

describe('hotels', () => {
  const pick = (stays: string[], tier: string | null, own = [] as { place?: string; name: string }[]) => pickHotels(stays, tier, k, own)
  it('come from our list for the class, two classes when none is asked', () => {
    expect(pick(['Port Town', 'Port Town', 'Coral Bay'], 'FOUR_STAR')).toEqual({
      hotels: [{ place: 'Port Town', name: 'Harbour Grand', nights: 2 }, { place: 'Coral Bay', name: 'Reef Resort', nights: 1 }], notes: [],
    })
    expect(pick(['Port Town'], null).hotels[0].name).toBe('Harbour Inn (3 star) or Harbour Grand (4 star)')
  })
  it('say so when the class or the town has none', () => {
    const r = pick(['Coral Bay', 'Lost City'], 'THREE_STAR')
    expect(r.hotels.map((h) => h.name)).toEqual(['Reef Resort', NO_HOTEL])
    expect(r.notes).toEqual(['no hotel on our list for Lost City', 'no 3 star on our list for Coral Bay (used a 4 star)'])
  })
  it('say so when the one TEAM named is of another class', () => {
    expect(pick(['Port Town'], 'THREE_STAR', [{ place: 'Port Town', name: 'Hotel Harbour Grand' }]).notes).toEqual(['Hotel Harbour Grand is a 4 star on our list, and this trip is 3 star'])
  })
  it('are found in what TEAM wrote, not when they turn one down', () => {
    expect(hotelsIn('port town me harbour grand daalo', k)).toEqual([{ place: 'Port Town', name: 'Harbour Grand' }])
    expect(hotelsIn('not harbour grand', k)).toEqual([])
    expect(hotelsIn('farm hatao, port town me harbour grand', k)).toHaveLength(1)
    expect(hotelsIn('harbour grand ki jagah kuch aur', k)).toEqual([])
    expect(hotelsIn('grand harbour cruise', k)).toEqual([])
    const longer = { ...k, text: k.text.replaceAll('Harbour Grand', 'Harbour Grand Port Town') }
    expect(hotelsIn('stay at harbour grand', longer)).toHaveLength(1)
  })
  it('a hotel TEAM named wins', () => {
    expect(pick(['Port Town'], 'FOUR_STAR', [{ place: 'Port Town', name: 'My Hotel' }]).hotels).toEqual([{ place: 'Port Town', name: 'My Hotel', nights: 1 }])
  })
})

describe('margin', () => {
  it('is per paying person', () => {
    expect(withMargin({ amount: 1000, per: 'person' }, 50, null)?.amount).toBe(1050)
    expect(withMargin({ amount: 1000, per: 'couple' }, 50, null)?.amount).toBe(1100)
    expect(withMargin({ amount: 1000, per: 'total' }, 50, 3)?.amount).toBe(1150)
  })
  it('is never silently left out of a total', () => {
    expect(withMargin({ amount: 1000, per: 'total' }, 50, null)).toBeNull()
  })
})

const days = [
  { title: 'Arrive', text: '- Drive to Port Town', meals: '', stay: 'Port Town' },
  { title: 'Coast', text: '- Boat', meals: 'Breakfast', stay: 'Coral Bay' },
  { title: 'Leave', text: '- Fly home', meals: 'Breakfast', stay: null },
]

describe('the plan', () => {
  it('is refused when a day is missing or a town is not ours', () => {
    expect(parsePlan(JSON.stringify({ days }), 3, k)).toContain('exactly 4 days')
    expect(parsePlan(JSON.stringify({ days: [{ ...days[0], stay: 'Paris' }, ...days.slice(1)] }), 2, k)).toContain('day 1 needs a stay')
    expect(parsePlan('sorry', 2, k)).toContain('JSON')
    expect(parsePlan(JSON.stringify({ days }), 2, k)).toMatchObject({ days: [{ stay: 'Port Town' }, { stay: 'Coral Bay' }, { stay: null }] })
  })
  it('shortens a day to its stops', () => {
    expect(stopsOf('- Breakfast at the hotel.\n- Boat ride (extra).\n- Overnight at Coral Bay')).toEqual(['Boat ride'])
    expect(stopsOf('- Breakfast, then check out')).toEqual(['Breakfast, then check out'])
    expect(stopsOf('- Breakfast at the hotel, then visit the Temple of the Tooth.\n- Check in')).toEqual(['Visit the Temple of the Tooth'])
    expect(stopsOf('- See the old fort by the sea with streets, cafes and shops')).toEqual(['See the old fort by the sea with streets, cafes and shops'])
    expect(withoutTeamRemarks('- Drive to Ella. Drive time to be confirmed by the team.\n- Our team will check')).toBe('- Drive to Ella.')
    expect(stopsOf('- Visit the orphanage that cares for orphaned and abandoned elephants, about 10 minutes from the town, which is believed to be one of the oldest of its kind')).toEqual(['Visit the orphanage that cares for orphaned and abandoned elephants, about 10 minutes from the town'])
    expect(stopsOf('🐘 Elephants\nA long text about them.')).toEqual(['Elephants'])
  })
})

describe('a trip we plan ourselves', () => {
  const make = vi.fn<(b: PdfBody) => Promise<never>>(async () => ({ url: 'u' }) as never)
  const turn = (thread: ThreadLine[], first: object, edit: object = {}) => itineraryTurn(thread, {
    ask: async (sys) => JSON.stringify(sys.startsWith('You plan') ? { title: 'Coast', days, inclusions: ['Car'], team: ['Long day 2'] } : sys.startsWith('You edit') ? edit : first),
    trips: async () => [], knowledge: async () => [k], margin: 50, make, now: new Date('2026-12-27'),
  })
  const asks = { destination: 'Atlantis', nights: 2, tier: 'FOUR_STAR', price: { amount: 1000, per: 'person' } }

  it('is a draft with our hotels and what is still needed, then a swap moves the hotels too, then the PDF', async () => {
    const thread: ThreadLine[] = [{ who: 'team', text: '/itinerary Atlantis 2N 4 star 1000 pp' }]
    const a = await turn(thread, asks)
    if (a.kind !== 'draft') throw new Error(a.kind)
    expect(a.text).toContain('- Port Town 1N: Harbour Grand')
    expect(a.note).toContain("customer's name, start date, number of adults and children")
    expect(a.note).toContain('- Long day 2')
    thread.push({ who: 'bot', text: a.text, sent: a.sent }, { who: 'bot', text: a.note }, { who: 'team', text: 'both nights in Coral Bay' })
    const b = await turn(thread, asks, { edit: [{ day: 1, stay: 'Coral Bay' }], changed: 'both nights in Coral Bay', warning: 'Long drive after landing.' })
    if (b.kind !== 'draft') throw new Error(b.kind)
    expect(b.text).toContain('- Coral Bay 2N: Reef Resort')
    expect(b.text).not.toContain('Harbour')
    expect(b.note).toContain('Long drive after landing')
    // The remark stays under the next draft while the days are as they were.
    const c = await turn([...thread, { who: 'bot', text: b.text, sent: b.sent }, { who: 'bot', text: b.note }, { who: 'team', text: 'name is Asha' }], { ...asks, customerName: 'Asha' })
    expect(c).toMatchObject({ kind: 'draft', note: expect.stringContaining('Long drive after landing') })
    thread.push({ who: 'bot', text: b.text, sent: b.sent }, { who: 'bot', text: b.note }, { who: 'team', text: 'ok' })
    expect((await turn(thread, asks)).kind).toBe('pdf')
    expect(make.mock.calls[0][0]).toMatchObject({ price: { amount: 1050 }, hotels: [{ name: 'Reef Resort', nights: 2 }], days: [{ stay: 'Coral Bay' }, {}, {}] })
    expect(make.mock.calls[0][0]).not.toHaveProperty('margin')
    expect(make.mock.calls[0][0]).not.toHaveProperty('warning')
  })
  it('adds the margin to a child price and shows it in the draft', async () => {
    const r = await turn([{ who: 'team', text: '/itinerary Atlantis 2N 1000 per couple, kid 200' }], { ...asks, adults: 2, children: 1, price: { amount: 1000, per: 'couple' }, childPrice: 200 })
    expect(r).toMatchObject({ kind: 'draft', text: expect.stringContaining('₹1,100 per couple | Child price: ₹250 per child'), note: expect.stringContaining('Child: ₹250 (₹200 + ₹50)') })
  })
  it('takes a discount off the printed price, and says so to TEAM only', async () => {
    const say = '/itinerary Atlantis 2N 2 adults 1000 pp, 30 discount'
    const of = (o: object) => turn([{ who: 'team', text: say }], { ...asks, adults: 2, ...o })
    const a = await of({ discount: { amount: 30, per: null } })
    expect(a).toMatchObject({ text: expect.stringContaining('₹1,020 per person'), note: expect.stringContaining('(₹1,000 cost + ₹50 margin - ₹30 discount)') })
    expect((a as { text: string }).text).not.toMatch(/discount/)
    // 30 off for both of them is 15 off each.
    expect(await of({ discount: { amount: 30, per: 'total' } })).toMatchObject({ text: expect.stringContaining('₹1,035 per person') })
    // Never one TEAM did not type.
    expect(await of({ discount: { amount: 77, per: null } })).toMatchObject({ text: expect.stringContaining('₹1,050 per person') })
  })
  it('names what was not done, and does not send a PDF over it', async () => {
    const thread: ThreadLine[] = [{ who: 'team', text: '/itinerary Atlantis 2N 1000 pp' }]
    const a = await turn(thread, asks)
    if (a.kind !== 'draft') throw new Error(a.kind)
    thread.push({ who: 'bot', text: a.text, sent: a.sent }, { who: 'team', text: 'add diving and a boat, then pdf' })
    const b = await turn(thread, { ...asks, approve: true }, { edit: [{ day: 2, text: '- Boat\n- Boat two' }], changed: 'boat added', undone: 'diving: no such trip' })
    expect(b).toMatchObject({ kind: 'draft', note: expect.stringContaining('Not done: diving: no such trip') })
  })
  it('sees a sight that stands on two days', () => {
    const kb = { place: 'Atlantis', text: `${k.text}### Port Town sightseeing\n#### Coral Reef and Lagoon\n- x\n#### Port Town\n- x\n` }
    const on = (...t: string[]) => repeatedSights(t.map((text) => ({ text })), kb)
    expect(on('- Swim at the coral reef', '- Rest in Port Town', '- Coral Reef again, Port Town')).toEqual(['Coral Reef is on day 1 and day 3'])
    expect(on('- Coral Reef', '- Drive from Coral Reef to town')).toEqual([])
  })
  it('spreads a total discount over those who pay the main price', async () => {
    const r = await turn([{ who: 'team', text: '/itinerary Atlantis 2N 1000 per adult, kid 200, discount 60 total' }],
      { ...asks, adults: 2, children: 1, price: { amount: 1000, per: 'adult' }, childPrice: 200, discount: { amount: 60, per: 'total' } })
    expect(r).toMatchObject({ text: expect.stringContaining('₹1,020 per adult | Child price: ₹250') })
  })
  it('takes one person\'s discount off once, as a total for all', async () => {
    const r = await turn([{ who: 'team', text: '/itinerary Atlantis 2N 3 adults 1000 pp, 100 off for mother' }], { ...asks, adults: 3, discount: { amount: 100, per: 'one' } })
    expect(r).toMatchObject({ text: expect.stringContaining('₹3,050 total'), note: expect.stringContaining('for one person') })
  })
  it('works out a percent discount on the price shown', async () => {
    const r = await turn([{ who: 'team', text: '/itinerary Atlantis 2N 2 adults 1000 pp, 10% discount' }], { ...asks, adults: 2, discount: { percent: 10, per: null } })
    expect(r).toMatchObject({ text: expect.stringContaining('₹945 per person'), note: expect.stringContaining('₹105, 10% discount') })
    const kid = await turn([{ who: 'team', text: '/itinerary Atlantis 2N 2 adults 1 kid, 1000 per adult, kid 200, 10% discount' }],
      { ...asks, adults: 2, children: 1, price: { amount: 1000, per: 'adult' }, childPrice: 200, discount: { percent: 10, per: null } })
    expect(kid).toMatchObject({ text: expect.stringContaining('₹945 per adult | Child price: ₹225'), note: expect.stringContaining('Child: ₹225 (₹200 + ₹50 - ₹25)') })
    const no = await turn([{ who: 'team', text: '/itinerary Atlantis 2N 2 adults 1000 pp' }], { ...asks, adults: 2, discount: { percent: 10, per: null } })
    expect(no).toMatchObject({ text: expect.stringContaining('₹1,050 per person') })
  })
  it('prices a family: one free child, an extra room, and never a child price beside a typed total', async () => {
    const o = { ...asks, adults: 2, children: 2, price: { amount: 1000, per: 'adult' }, childPrice: 500 }
    const say = (text: string, x: object) => turn([{ who: 'team', text: `/itinerary Atlantis 2N 2 adults 2 kids 1000 per adult, child 500 ${text}` }], { ...o, ...x })
    expect(await say('', {})).toMatchObject({ text: expect.stringContaining('Child price: ₹550 per child') })
    expect(await say('ek bachcha free', { freeKids: 1 })).toMatchObject({ text: expect.stringMatching(/₹2,650 total[\s\S]*1 of the 2 children travels free/) })
    expect(await say('room 3000 extra', { extras: [{ amount: 3000, per: 'total' }] })).toMatchObject({ text: expect.stringContaining('₹6,200 total'), note: expect.stringContaining('₹3,000 extra is in it') })
    const t = await say('total 9000', { price: { amount: 9000, per: 'total' } })
    expect(t).toMatchObject({ text: expect.stringContaining('₹9,200 total'), note: expect.stringContaining('child price of ₹500 is not added') })
    expect(t).toMatchObject({ text: expect.not.stringContaining('Child price') })
  })
  it('takes a discount back when TEAM cancels it, and says when money talk changed nothing', async () => {
    const o = { ...asks, adults: 2, discount: { percent: 10, per: null } }
    const first: ThreadLine[] = [{ who: 'team', text: '/itinerary Atlantis 2N 2 adults 1000 pp, 10% discount' }]
    const a = await turn(first, o)
    if (a.kind !== 'draft') throw new Error(a.kind)
    const then = (say: string, x: object) => turn([...first, { who: 'bot', text: a.text, sent: a.sent }, { who: 'team', text: say }], { ...o, ...x })
    expect(await then('papa wala discount cancel, sab ka same price', {})).toMatchObject({ text: expect.stringContaining('₹1,050 per person') })
    expect(await then('sab ka same price', { discount: { amount: 0, per: null } })).toMatchObject({ text: expect.stringContaining('₹1,050 per person') })
    expect(await then('name is Asha, discount thoda aur do', { customerName: 'Asha' })).toMatchObject({ note: expect.stringContaining('the price did not change') })
  })
  it('takes a free adult out of the total, and never leaves it unsaid', async () => {
    const of = (o: object) => turn([{ who: 'team', text: '/itinerary Atlantis 2N 4 adults 1000 pp, 1 free, 30 off, kid 200' }], { ...asks, adults: 4, free: 1, ...o })
    expect(await of({})).toMatchObject({ text: expect.stringContaining('₹3,150 total'), note: expect.stringContaining('1 of 4 adults free') })
    expect(await of({ children: 1, childPrice: 200, price: { amount: 1000, per: 'adult' } })).toMatchObject({ text: expect.stringContaining('₹3,400 total') })
    expect(await of({ discount: { amount: 30, per: null } })).toMatchObject({ text: expect.stringContaining('₹3,060 total') })
    expect(await of({ showPer: 'person' })).toMatchObject({ text: expect.stringContaining('₹3,150 total'), note: expect.stringContaining('not shown per person') })
    expect(await of({ price: { amount: 1000, per: 'total' } })).toMatchObject({ text: expect.stringContaining('₹1,200 total'), note: expect.stringContaining('total you typed stays') })
    expect(await of({ adults: null })).toMatchObject({ note: expect.stringContaining('not taken off') })
  })
  it('lets a child travel free, without a margin on it', async () => {
    const r = await turn([{ who: 'team', text: '/itinerary Atlantis 2N 2 adults 1 kid, 1000 pp, child free' }], { ...asks, adults: 2, children: 1, childPrice: 0 })
    expect(r).toMatchObject({ text: expect.stringContaining('₹1,050 per person | Child price: free') })
  })
  it('never prints the cost as the final price, and asks when more people share one total', async () => {
    const first: ThreadLine[] = [{ who: 'team', text: '/itinerary Atlantis 2N 2 adults 4000 total' }]
    const four = { ...asks, adults: 2, price: { amount: 4000, per: 'total' } }
    const a = await turn(first, four)
    if (a.kind !== 'draft') throw new Error(a.kind)
    const then = (say: string, o: object) => turn([...first, { who: 'bot', text: a.text, sent: a.sent }, { who: 'team', text: say }], { ...four, ...o })
    expect(await then('5 thousand 5 final rakho', { finalPrice: true, price: { amount: 5005, per: 'total' } })).toMatchObject({ kind: 'text', text: expect.stringContaining('could not read') })
    expect(await then('final 4500', { finalPrice: true, price: { amount: 4500, per: 'total' } })).toMatchObject({ text: expect.stringContaining('₹4,500 total') })
    expect(await then('1 more person, ok', { adults: 3, approve: true })).toMatchObject({ kind: 'draft', note: expect.stringContaining('from 2 to 3') })
  })
  it('shows a total per couple when TEAM wants that, and says so when it cannot', async () => {
    const of = (o: object) => turn([{ who: 'team', text: '/itinerary Atlantis 2N 4 adults 4000 total, show per couple' }], { ...asks, adults: 4, price: { amount: 4000, per: 'total' }, showPer: 'couple', ...o })
    expect(await of({})).toMatchObject({ text: expect.stringContaining('₹2,100 per couple') })
    expect(await of({ adults: 3 })).toMatchObject({ text: expect.stringContaining('₹4,150 total'), note: expect.stringContaining('not shown per couple') })
  })
  it('goes back to the draft before, whole, on "undo", and one more on the next', async () => {
    const thread: ThreadLine[] = [{ who: 'team', text: '/itinerary Atlantis 2N 1000 pp' }]
    const step = async (say: string | null, first: object, edit = {}) => {
      if (say) thread.push({ who: 'team', text: say })
      const r = await turn(thread, first, edit)
      if (r.kind === 'draft') thread.push({ who: 'bot', text: r.text, sent: r.sent }, { who: 'bot', text: r.note })
      return r
    }
    const a = await step(null, asks)
    const b = await step('name Asha', { ...asks, customerName: 'Asha' })
    await step('port town hotel My Hotel', { ...asks, hotels: [{ place: 'Port Town', name: 'My Hotel' }] })
    expect(await step('undo', {})).toMatchObject({ kind: 'draft', text: (b as { text: string }).text })
    expect(await step('undo karo', {})).toMatchObject({ kind: 'draft', text: (a as { text: string }).text })
    expect(await step('undo', {})).toMatchObject({ kind: 'text' })
  })
  it('names a wish that fits nowhere, but not that it is handled elsewhere', async () => {
    const first: ThreadLine[] = [{ who: 'team', text: '/itinerary Atlantis 2N 1000 pp' }]
    const a = await turn(first, asks)
    if (a.kind !== 'draft') throw new Error(a.kind)
    const next: ThreadLine[] = [...first, { who: 'bot', text: a.text, sent: a.sent }, { who: 'team', text: 'name Asha, and send her a cake' }]
    // A changed day is shown first, also when TEAM says ok in the same message.
    expect(await turn(next, { ...asks, approve: true }, { edit: [{ day: 2, text: '- Cake' }], changed: 'cake' })).toMatchObject({ kind: 'draft' })
    expect(await turn(next, { ...asks, customerName: 'Asha', unhandled: 'the cake' })).toMatchObject({ note: expect.stringContaining('Not done: the cake') })
    expect((await turn(next, { ...asks, customerName: 'Asha' }, { undone: 'The name is handled elsewhere.' }) as { note: string }).note).not.toContain('Not done')
  })
  it('asks which, when days and nights do not fit', async () => {
    const say = (text: string) => turn([{ who: 'team', text }], asks)
    expect(await say('/itinerary Atlantis 2 day 2 night')).toMatchObject({ kind: 'text', text: expect.stringContaining('1 nights / 2 days or 2 nights / 3 days') })
    expect((await say('/itinerary Atlantis 2n3d')).kind).toBe('draft')
    expect((await say('/itinerary Atlantis 2N, day 2 boat')).kind).toBe('draft')
  })
  it('asks for the nights, never guesses them', async () => {
    const r = await turn([{ who: 'team', text: '/itinerary Atlantis' }], { destination: 'Atlantis' })
    expect(r).toMatchObject({ kind: 'text', text: expect.stringContaining('How many nights?') })
  })
})

describe('facts for the customer bot', () => {
  it('come only when the chat names the place, without price rules or hotels', () => {
    expect(customerFacts([k], 'hi, kashmir trip?')).toBe('')
    const terms = { ...k, text: `${k.text}## Booking and payment\n#### Cancel\n- Answer: TERMS\n` }
    expect(customerFacts([terms], 'can i cancel?')).toMatch(/TERMS/)
    expect(customerFacts([terms], 'can i cancel?')).not.toMatch(/VISATEXT/)
    const t = customerFacts([k], 'atlan tis visa?')
    expect(t).toContain('VISATEXT')
    expect(t).not.toMatch(/SECRETRULE|Harbour|DRAFTSTATUS/)
  })
})

describe('a changed day keeps its text', () => {
  const old = '🐘 Pinnawala Orphanage\nWatch the elephants bathe.\n🌿 Spice Garden\nSee cinnamon grow.\n💎 Gem Museum\nSee the sapphires.'
  it('gives a heading that stays its description back', () => {
    expect(keepDescriptions(old, '- Pinnawala Orphanage\n- Spice Garden\n- Wheelchair on request'))
      .toBe('🐘 Pinnawala Orphanage\nWatch the elephants bathe.\n🌿 Spice Garden\nSee cinnamon grow.\n- Wheelchair on request')
  })
  it('leaves a day that kept its text, and a plain day', () => {
    const now = '🐘 Pinnawala Orphanage\nWatch the elephants.\n🌿 Spice Garden\nSee cinnamon grow.'
    expect(keepDescriptions(old, now)).toBe(now)
    expect(keepDescriptions('- A walk\n- A swim', '- A walk')).toBe('- A walk')
  })
  it('no longer calls the boat extra once it is included', () => {
    const day = '- Set out on a boat safari on the Madu River. Boat ride is extra.\n- Visit the temple. Entry is extra.'
    expect(noLongerExtra(day, [keyWords('Madu River boat ride')])).toBe('- Set out on a boat safari on the Madu River.\n- Visit the temple. Entry is extra.')
  })
})
