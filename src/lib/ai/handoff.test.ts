import { describe, it, expect } from 'vitest'
import { buildHandoffSummary, holdingReplyDue, HOLDING_REPLY } from './handoff'

describe('buildHandoffSummary', () => {
  it('notes the reply count and quotes the last customer message', () => {
    const summary = buildHandoffSummary({
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello! How can I help?' },
        { role: 'user', content: 'I want a refund' },
      ],
      replyCount: 2,
    })
    expect(summary).toBe(
      '🤖 AI agent handed off after 2 replies. Last customer message: “I want a refund”',
    )
  })

  it('uses the singular "reply" for a count of one', () => {
    const summary = buildHandoffSummary({
      messages: [{ role: 'user', content: 'help' }],
      replyCount: 1,
    })
    expect(summary).toContain('after 1 reply.')
  })

  it('says "without replying" when the bot bailed on the first inbound', () => {
    const summary = buildHandoffSummary({
      messages: [{ role: 'user', content: 'agent please' }],
      replyCount: 0,
    })
    expect(summary).toContain('handed off without replying.')
    expect(summary).toContain('“agent please”')
  })

  it('picks the most recent customer turn, ignoring assistant turns', () => {
    const summary = buildHandoffSummary({
      messages: [
        { role: 'user', content: 'first' },
        { role: 'user', content: 'second' },
        { role: 'assistant', content: 'a reply' },
      ],
      replyCount: 1,
    })
    expect(summary).toContain('“second”')
  })

  it('collapses whitespace and truncates a long message', () => {
    const long = 'x'.repeat(300)
    const summary = buildHandoffSummary({
      messages: [{ role: 'user', content: long }],
      replyCount: 0,
    })
    expect(summary).toContain('…')
    // 160-char cap on the quote; the whole note stays well under 250.
    expect(summary.length).toBeLessThan(250)
  })

  it('degrades gracefully when there is no customer message', () => {
    const summary = buildHandoffSummary({
      messages: [{ role: 'assistant', content: 'greeting' }],
      replyCount: 0,
    })
    expect(summary).toBe('🤖 AI agent handed off without replying.')
  })
})

describe('holdingReplyDue', () => {
  const now = new Date('2026-12-09T08:13:36Z')
  const ago = (min: number) => new Date(now.getTime() - min * 60_000)
  const summary = '🤖 AI agent handed off after 3 replies. Last customer message: “Bangalore 7 nights”'
  const bhanu = [
    { sender: 'customer', text: 'How long will it take', at: ago(0) },
    { sender: 'bot', text: 'Our travel expert will design a personalised plan and share the quote with you here shortly.', at: ago(7) },
    { sender: 'customer', text: 'Bangalore 7 nights', at: ago(7) },
  ]

  it('answers a customer who writes again after the AI handed off (the Bhutan chat)', () => {
    expect(holdingReplyDue({ handoffSummary: summary, recent: bhanu, now })).toBe(true)
  })
  it('stays quiet once a person from the team has replied', () => {
    expect(holdingReplyDue({ handoffSummary: summary, recent: [bhanu[0], { sender: 'agent', text: 'Hi, sharing soon', at: ago(2) }, ...bhanu.slice(1)], now })).toBe(false)
  })
  it('sends it once per three hours, not to every nudge', () => {
    const held = [{ sender: 'customer', text: 'hello?', at: ago(0) }, { sender: 'bot', text: HOLDING_REPLY, at: ago(30) }, ...bhanu]
    expect(holdingReplyDue({ handoffSummary: summary, recent: held, now })).toBe(false)
    held[1].at = ago(181)
    expect(holdingReplyDue({ handoffSummary: summary, recent: held, now })).toBe(true)
  })
  it('never for a chat a person paused or one that hit the reply cap', () => {
    expect(holdingReplyDue({ handoffSummary: null, recent: bhanu, now })).toBe(false)
    expect(holdingReplyDue({ handoffSummary: '🤖 AI agent reached its 12-reply limit and asked the customer to call.', recent: bhanu, now })).toBe(false)
  })
  it('only answers a customer message', () => {
    expect(holdingReplyDue({ handoffSummary: summary, recent: bhanu.slice(1), now })).toBe(false)
  })
})
