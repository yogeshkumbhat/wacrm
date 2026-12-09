import { describe, it, expect, vi } from 'vitest'
vi.mock('./auto-reply', () => ({ dispatchInboundToAiReply: vi.fn() }))
vi.mock('./admin-client', () => ({ supabaseAdmin: vi.fn() }))
import { replyLost } from './recover-replies'

describe('replyLost', () => {
  const now = new Date('2026-12-09T11:30:00Z')
  const ago = (min: number) => new Date(now.getTime() - min * 60_000)
  it('a customer message left unanswered for 10 minutes was lost', () => {
    expect(replyLost({ sender: 'customer', at: ago(10) }, now)).toBe(true)
  })
  it('a fresh one may still be in progress', () => {
    expect(replyLost({ sender: 'customer', at: ago(1) }, now)).toBe(false)
  })
  it('an hour-old one is left to a person', () => {
    expect(replyLost({ sender: 'customer', at: ago(60) }, now)).toBe(false)
  })
  it('a chat whose newest message is ours needs nothing', () => {
    expect(replyLost({ sender: 'bot', at: ago(10) }, now)).toBe(false)
    expect(replyLost({ sender: 'agent', at: ago(10) }, now)).toBe(false)
    expect(replyLost(null, now)).toBe(false)
  })
})
