import { describe, it, expect } from 'vitest'
import { humanizeReply } from './plain-text'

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
