import { describe, it, expect } from 'vitest'
import { humanizeReply, onlyTheReply } from './plain-text'

describe('humanizeReply', () => {
  it('removes em and en dashes', () => {
    expect(humanizeReply('Run your next shoot free—it supports 50 guests.')).toBe('Run your next shoot free, it supports 50 guests.')
    expect(humanizeReply('Milestone — ₹5,499 — fits 750 guests')).toBe('Milestone, ₹5,499, fits 750 guests')
    expect(humanizeReply('10am–7pm')).toBe('10am-7pm')
    expect(humanizeReply('Celebration – best for most')).toBe('Celebration, best for most')
  })
  it('drops markdown bold and smart punctuation', () => {
    expect(humanizeReply('The **Focus** plan’s great… “really”')).toBe('The Focus plan\'s great... "really"')
  })
  it('leaves plain text alone', () => {
    expect(humanizeReply('Hi! Are you a photographer?')).toBe('Hi! Are you a photographer?')
  })
  it('never ends a sentence on a stray comma', () => {
    expect(humanizeReply('Free to try —.')).toBe('Free to try.')
  })
})

describe('opening thoughts', () => {
  it('are never sent, the message after them is', () => {
    const said = 'This is a vendor (DMC sending rates), so per the vendor rules: thank them.\n\nThank you for reaching out!\n\nYour name?'
    expect(humanizeReply(said)).toBe('Thank you for reaching out!\n\nYour name?')
  })
  it('leaves normal replies alone', () => {
    for (const t of ['This is a lovely time for Mirissa.\n\nWhen do you travel?', 'The customer is always welcome.', 'Hi']) expect(humanizeReply(t)).toBe(t)
  })
})

describe('the tagged reply', () => {
  it('sends only what is inside, and keeps markers', () => {
    expect(onlyTheReply('Here it is:\n<reply>Ji haan!\n\nKab?</reply>\n[[TAG Customer]]')).toBe('Ji haan!\n\nKab?\n[[TAG Customer]]')
    expect(onlyTheReply('<reply>Hello')).toBe('Hello')
    expect(onlyTheReply('Hello [[TAG Vendor]]')).toBe('Hello [[TAG Vendor]]')
  })
  it('one form instead of a slash', () => {
    const url = 'https://x.com/flow-media/mytriplama/MyTripLama-A.pdf https://x.com/data/date'
    expect(humanizeReply(url)).toBe(url)
    expect(humanizeReply('Hum cancel karti/karte hain, bata deta/deti hoon. Dates and/or nights, 24/7')).toBe('Hum cancel karte hain, bata dete hain. Dates and/or nights, 24/7')
  })
})
