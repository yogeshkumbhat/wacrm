import { describe, it, expect } from 'vitest'
import { aiAudienceDecision } from './audience'

function db(opts: {
  tags: { id: string; name: string }[]
  links: string[]
  createdAt: string | null
}) {
  return {
    from(table: string) {
      const chain: Record<string, unknown> = {}
      chain.select = () => chain
      chain.eq = () => chain
      if (table === 'tags') {
        chain.in = () => Promise.resolve({ data: opts.tags, error: null })
        return chain
      }
      if (table === 'contact_tags') {
        chain.eq = () => Promise.resolve({ data: opts.links.map((tag_id) => ({ tag_id })), error: null })
        return chain
      }
      chain.maybeSingle = () =>
        Promise.resolve({ data: opts.createdAt ? { created_at: opts.createdAt } : null, error: null })
      return chain
    },
  }
}

const AI_ON = '2026-12-03T12:00:00Z'
const both = [
  { id: 'p', name: 'Personal' },
  { id: 'l', name: 'AI lead' },
]

describe('aiAudienceDecision', () => {
  it('answers anyone when the account has no Personal tag (no coexistence)', async () => {
    const d = await aiAudienceDecision(db({ tags: [], links: [], createdAt: '2020-01-01T00:00:00Z' }), 'a', 'c', AI_ON)
    expect(d).toEqual({ allowed: true, reason: 'no_gate' })
  })

  it('never answers a contact tagged Personal', async () => {
    const d = await aiAudienceDecision(db({ tags: both, links: ['p'], createdAt: '2026-12-04T00:00:00Z' }), 'a', 'c', AI_ON)
    expect(d.allowed).toBe(false)
  })

  it('answers an AI lead even when they are also Personal and older than the AI', async () => {
    const d = await aiAudienceDecision(db({ tags: both, links: ['p', 'l'], createdAt: '2020-01-01T00:00:00Z' }), 'a', 'c', AI_ON)
    expect(d).toEqual({ allowed: true, reason: 'ai_lead' })
  })

  it('treats a contact that existed before the AI was configured as personal', async () => {
    const d = await aiAudienceDecision(db({ tags: both, links: [], createdAt: '2026-12-03T08:00:00Z' }), 'a', 'c', AI_ON)
    expect(d).toEqual({ allowed: false, reason: 'known_before_ai' })
  })

  it('answers a brand-new contact (an ad lead)', async () => {
    const d = await aiAudienceDecision(db({ tags: both, links: [], createdAt: '2026-12-05T10:00:00Z' }), 'a', 'c', AI_ON)
    expect(d).toEqual({ allowed: true, reason: 'new_contact' })
  })
})
