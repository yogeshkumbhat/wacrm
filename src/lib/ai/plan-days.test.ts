import { describe, expect, it } from 'vitest'
import { dropLinkWarning, dropOneNightOffer, dropRepeatedKandyOffer, fixMoney, lostStopFault, nightsSumFault, passedStartFault, planDaysFault, smallHoldFault, templeFault } from './plan-days'

const nights = 'Kandy 2N · Ella 1N · Yala 1N · Mirissa 1N · Colombo 1N'

describe('planDaysFault', () => {
  it('finds a dawn safari on the day they arrive', () => {
    expect(planDaysFault(`- ${nights}\nDay 1-2: Kandy\nDay 3: Kandy to Ella\nDay 4: Ella to Yala, dawn Yala jeep safari\nDay 5: Yala to Mirissa\nDay 6: Colombo\nDay 7: Airport`)).toContain('safari is on Day 5')
  })
  it('accepts the morning after, also in a range', () => {
    expect(planDaysFault(`${nights}\nDay 4: Ella to Yala\nDay 5: Dawn Yala jeep safari, then Mirissa`)).toBeNull()
    expect(planDaysFault(`${nights}\nDay 4-5: Drive to Yala; Day 5 dawn jeep safari`)).toBeNull()
    expect(planDaysFault('Kandy 2N · Yala 2N · Mirissa 2N\nDay 5: Dawn safari')).toBeNull()
  })
  it('leaves alone an afternoon safari, one named for the next morning, and plans without Yala', () => {
    expect(planDaysFault(`${nights}\nDay 4: Ella to Yala, optional afternoon safari`)).toBeNull()
    expect(planDaysFault(`${nights}\nDay 4: Ella to Yala, safari next morning`)).toBeNull()
    expect(planDaysFault('Kandy 3N · Bentota 3N\nDay 2: Minneriya safari')).toBeNull()
    expect(planDaysFault('Hello, which month?')).toBeNull()
  })
  it('finds a day too many in one town', () => {
    const plan = (six: string, seven: string) => `Kandy 2N · Yala 1N · Mirissa 2N · Bentota 2N\nDay 1-2: Kandy\nDay 3: Drive to Yala\nDay 4: Dawn Yala safari, then Mirissa\n${six}\n${seven}`
    expect(planDaysFault(plan('Day 5-6: Mirissa beach', 'Day 7-8: Bentota'))).toContain('Day 6 has to end in Bentota')
    expect(planDaysFault(plan('Day 5: Mirissa beach', 'Day 6-8: Bentota'))).toBeNull()
  })
  it('leaves a nights line alone that is not of these days', () => {
    expect(planDaysFault('Kandy 1N · Mirissa 3N\nDay 1-2: Kandy\nDay 3: Yala\nDay 4: Dawn safari')).toBeNull()
  })
})

describe('passedStartFault', () => {
  const now = new Date('2026-12-29T06:00:00Z')
  const plan = (start: string) => `Your trip from ${start}\nDay 1-2: Kandy\nDay 3: Yala\nDay 4: Mirissa`
  it('finds a plan that starts in the past', () => {
    expect(passedStartFault(plan('25 December 2026'), now)).toContain('already passed')
    expect(passedStartFault(plan('25th Dec, 2027'), now)).toBeNull()
    expect(passedStartFault(plan('25 December 2027, as 25 December 2026 has passed'), now)).toBeNull()
    expect(passedStartFault('The cyclone was on 28 November 2025.', now)).toBeNull()
  })
})

describe('nightsSumFault', () => {
  it('adds the nights line up', () => {
    const plan = (n: number) => `*Sri Lanka, ${n} Nights / ${n + 1} Days*\nSigiriya 1N · Trincomalee 2N · Kandy 1N · Negombo 1N\nDay 1: Arrive`
    expect(nightsSumFault(plan(6))).toContain('adds up to 5 nights')
    expect(nightsSumFault(plan(5))).toBeNull()
    expect(nightsSumFault('Kandy 2N · Yala 1N, or 4 Nights / 5 Days, or 3 Nights / 4 Days')).toBeNull()
  })
})

describe('templeFault', () => {
  it('finds a plan that has the temple and says there is no time for it', () => {
    const note = 'With one night in Kandy there is no time for the Temple of the Tooth.'
    expect(templeFault(`Day 1: Arrive, Kandy (Temple of the Tooth, Kandy Lake)\n${note}`)).toContain('take it out')
    expect(templeFault(`Day 1: Arrive, Kandy Lake\n${note}`)).toBeNull()
    expect(templeFault('Day 2: Temple of the Tooth')).toBeNull()
  })
})

describe('dropRepeatedKandyOffer', () => {
  const note = 'Day 6: Airport\nWith one night in Kandy there is no time for the Temple of the Tooth, and Kandy to Ella is a 5 hour drive; we can make it 2 nights in Kandy and take one from Bentota, at the same price.\n\nShall we hold it?'
  it('offers a second Kandy night once, and never against nights they named', () => {
    expect(dropRepeatedKandyOffer(note, [{ role: 'user', content: 'sri lanka 6 nights' }])).toBe(note)
    const short = note.replace('; we can make it 2 nights in Kandy and take one from Bentota, at the same price.', '.')
    expect(dropRepeatedKandyOffer(note, [{ role: 'user', content: 'Ella 2 nights, kandy 1, then beach 3 nights' }])).toBe(short)
    expect(dropRepeatedKandyOffer(note, [{ role: 'assistant', content: note }, { role: 'user', content: 'ok' }])).toBe(short)
    expect(dropRepeatedKandyOffer('*Sri Lanka*\nKandy 2N, 2 nights in Kandy', [{ role: 'user', content: 'kandy 1' }])).toContain('2 nights in Kandy')
  })
})

describe('the last checks', () => {
  it('counts the day lines', () => {
    const plan = (n: number) => `*Sri Lanka, 3 Nights / 4 Days*\nKandy 2N · Colombo 1N\nDay 1: Kandy\nDay 2-3: Kandy, Colombo\nDay ${n}: Airport`
    expect(nightsSumFault(plan(5))).toContain('the last line is Day 4')
    expect(nightsSumFault(plan(4))).toBeNull()
  })
  it('speaks of an earlier link only when there was one', () => {
    const text = 'Please do not use the earlier link, as the route has changed. Here is the plan.'
    expect(dropLinkWarning(text, [{ role: 'user', content: 'sigiriya first' }])).toBe('Here is the plan.')
    expect(dropLinkWarning(text, [{ role: 'assistant', content: 'To confirm your booking (WR-1), please pay the booking amount here:\nhttps://rzp.io/i/x' }])).toBe(text)
    expect(dropLinkWarning(text, [{ role: 'assistant', content: 'ok [[PAYLINK {}]]' }])).toBe(text)
  })
})

describe('fixMoney', () => {
  const now = new Date('2026-12-29T06:00:00Z')
  const chat = [{ role: 'assistant', content: '*Sri Lanka, 5 Nights / 6 Days, from 18 February 2027*\n2 adults: Rs 59,000 each (Rs 1,18,000)' }]
  it('makes advance and balance add up, and puts the right date', () => {
    expect(fixMoney('Pay now (25%): Rs 30,000\nBalance (75%): Rs 88,500, due by 1 January 2027', chat, now)).toBe('Pay now (25%): Rs 30,000\nBalance (75%): Rs 88,000, due by 4 January 2027')
  })
  it('leaves right figures and other dates alone', () => {
    const ok = 'Pay now: Rs 30,000. Balance: Rs 88,000, due by 4 January 2027. The trip is from 18 February 2027.'
    expect(fixMoney(ok, chat, now)).toBe(ok)
    expect(fixMoney('Balance is due before travel. Free cancellation until 4 January 2027.', chat, now)).toContain('4 January 2027')
  })
})

describe('dropOneNightOffer', () => {
  it('never offers a night of a stop that has one', () => {
    const plan = 'Kandy 2N \u00b7 Mirissa 2N \u00b7 Bentota 1N\n'
    expect(dropOneNightOffer(`${plan}We can add a night in Ella, taken from Bentota. Shall we?`, [])).toBe(`${plan}Shall we?`)
    expect(dropOneNightOffer(`${plan}We can add a night in Ella, taken from Mirissa. Shall we?`, [])).toContain('taken from Mirissa')
  })
})

describe('smallHoldFault', () => {
  const ask = [{ role: 'user', content: 'looks fine, car seat available? send link' }]
  it('names a stop over something small', () => {
    expect(smallHoldFault('Please wait with the payment until our team confirms the car seat.', ask)).toContain('never holds')
    expect(smallHoldFault('Our team will check the drive time. [[HANDOFF]]', [{ role: 'user', content: 'private jeep or shared?' }])).toContain('never holds')
  })
  it('leaves a real reason and an open chat alone', () => {
    expect(smallHoldFault('Please wait with paying until the doctor says yes. Vegan meals are fine.', ask)).toBeNull()
    expect(smallHoldFault("I'm sorry for the trouble. [[HANDOFF]]", [{ role: 'user', content: 'your food was bad' }])).toBeNull()
    expect(smallHoldFault('Our team will confirm the car seat here. Shall we go ahead?', ask)).toBeNull()
  })
  it('75% is not what is left', () => {
    expect(fixMoney('Baaki payment: approx Rs 76,500 (trip ka 75%)', [{ role: 'assistant', content: '2 adults: Rs 51,000 each (Rs 1,02,000)' }])).toContain('Rs 76,000')
  })
})

describe('lostStopFault', () => {
  const chat = (say: string) => [{ role: 'assistant', content: 'Kandy 2N \u00b7 Yala 1N \u00b7 Mirissa 2N' }, { role: 'user', content: say }]
  it('names a stop that went without a word', () => {
    expect(lostStopFault('Kandy 2N \u00b7 Ella 2N \u00b7 Bentota 1N', chat('ok add ella'))).toContain('no Yala and Mirissa')
    expect(lostStopFault('Kandy 2N \u00b7 Yala 1N \u00b7 Mirissa 2N', chat('ok add ella'))).toContain('asked for Ella')
  })
  it('is silent when it was said or asked for', () => {
    expect(lostStopFault('Yala goes, so there is time for Ella.\nKandy 2N \u00b7 Ella 1N \u00b7 Mirissa 2N', chat('ok add ella'))).toBeNull()
    expect(lostStopFault('Kandy 3N \u00b7 Mirissa 2N', chat('yala nahi chahiye'))).toBeNull()
    expect(lostStopFault('The balance is due by 7 February.', chat('when to pay'))).toBeNull()
  })
})

describe('an unusual beach and a date in a sum', () => {
  it('no hand off for Tangalle', () => {
    expect(smallHoldFault('Our travel expert will design a plan and share the quote here. [[HANDOFF]]', [{ role: 'user', content: '2 friends, tangalle and yala, 5 nights 24 march, comfort' }])).toContain('No hand off')
    expect(smallHoldFault('Our expert will share the plan. [[HANDOFF]]', [{ role: 'user', content: 'tangalle 3 nights' }])).toBeNull()
  })
  it('leaves the start date in "45 days before"', () => {
    const chat = [{ role: 'assistant', content: 'Your trip is from 24 March 2027' }]
    expect(fixMoney('The balance is due 45 days before 24 March 2027.', chat)).toBe('The balance is due 45 days before 24 March 2027.')
  })
})
