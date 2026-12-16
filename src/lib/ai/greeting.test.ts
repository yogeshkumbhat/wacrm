import { describe, it, expect, vi } from 'vitest'
import { greetingPromptLine, trailingAutoGreetings, withoutTrailingGreetings } from './greeting'

const GREETING = 'Hi 👋 Thanks for reaching out to FotoLama.'

/** messages newest-first, the way the query returns them */
function db(rows: { sender_type: string; content_text: string; created_at: string }[]) {
  const chain = {
    select: () => chain,
    eq: () => chain,
    order: () => chain,
    limit: () => Promise.resolve({ data: rows, error: null }),
  }
  return { from: () => chain }
}

const pitch = { sender_type: 'customer', content_text: 'We offer wedding choreography…', created_at: '2026-12-16T10:45:00Z' }
const greet = { sender_type: 'agent', content_text: GREETING, created_at: '2026-12-16T10:45:03Z' }

describe('trailingAutoGreetings', () => {
  it('returns the phone greeting that landed after the customer message', async () => {
    const check = vi.fn().mockResolvedValue(true)
    expect(await trailingAutoGreetings(db([greet, pitch]), 'a', 'c', check)).toEqual([GREETING])
    expect(check).toHaveBeenCalledWith(expect.anything(), 'a', { conversationId: 'c', text: GREETING, sentAt: greet.created_at })
  })

  it('is empty when a person typed the reply (not an automatic echo)', async () => {
    const check = vi.fn().mockResolvedValue(false)
    expect(await trailingAutoGreetings(db([greet, pitch]), 'a', 'c', check)).toEqual([])
  })

  it('is empty when the bot already answered', async () => {
    const bot = { ...greet, sender_type: 'bot' }
    expect(await trailingAutoGreetings(db([bot, pitch]), 'a', 'c', vi.fn().mockResolvedValue(true))).toEqual([])
  })

  it('is empty when the customer spoke last', async () => {
    expect(await trailingAutoGreetings(db([pitch, greet]), 'a', 'c', vi.fn().mockResolvedValue(true))).toEqual([])
  })

  it('is empty when there is no customer message at all', async () => {
    expect(await trailingAutoGreetings(db([greet]), 'a', 'c', vi.fn().mockResolvedValue(true))).toEqual([])
  })
})

describe('withoutTrailingGreetings', () => {
  it('drops only the trailing greeting turns', () => {
    const msgs = [
      { role: 'assistant' as const, content: GREETING },
      { role: 'user' as const, content: 'pitch' },
      { role: 'assistant' as const, content: GREETING },
    ]
    expect(withoutTrailingGreetings(msgs, [GREETING])).toEqual(msgs.slice(0, 2))
  })

  it('keeps a trailing assistant turn that is not the greeting', () => {
    const msgs = [{ role: 'user' as const, content: 'hi' }, { role: 'assistant' as const, content: 'typed by a person' }]
    expect(withoutTrailingGreetings(msgs, [GREETING])).toEqual(msgs)
  })
})

describe('greetingPromptLine', () => {
  it('tells the model not to repeat the greeting', () => {
    expect(greetingPromptLine([GREETING])).toContain(GREETING)
    expect(greetingPromptLine([])).toBe('')
  })
})
