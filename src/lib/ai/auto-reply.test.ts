import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { AiConfig } from './types'

// Shared, hoisted mock state so the module mocks can close over it.
const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  engineShowTyping: vi.fn(),
  aiAudienceDecision: vi.fn(),
  applyTagMarkers: vi.fn(),
  requestPayLink: vi.fn(),
  trailingAutoGreetings: vi.fn(),
  state: {
    conv: null as Record<string, unknown> | null,
    autoResponders: [] as { id: string }[],
    claim: true as boolean,
    updatePayload: null as Record<string, unknown> | null,
    rpcCalls: [] as { name: string; args: unknown }[],
    latestCustomerMessageId: 'wamid.LAST' as string,
  },
}))

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('./audience', async (orig) => ({
  ...(await orig<typeof import('./audience')>()),
  aiAudienceDecision: h.aiAudienceDecision,
}))
vi.mock('./contact-tags', async (orig) => ({
  ...(await orig<typeof import('./contact-tags')>()),
  loadContactTagState: async () => ({
    assignable: new Map([['vendor', { id: 't-v', name: 'Vendor' }]]),
    current: [],
  }),
  applyTagMarkers: h.applyTagMarkers,
}))
vi.mock('./demo-booking', async (orig) => ({
  ...(await orig<typeof import('./demo-booking')>()),
  bookingEnabledFor: async () => false,
}))
vi.mock('./reply-cap', async (orig) => ({
  ...(await orig<typeof import('./reply-cap')>()),
  businessDisplayNumber: async () => '+91 92253 49113',
}))
vi.mock('./payment-link', async (orig) => ({
  ...(await orig<typeof import('./payment-link')>()),
  payLinkEnabledFor: (id: string) => id === 'acct-1',
  requestPayLink: h.requestPayLink,
}))
vi.mock('./context', () => ({ buildConversationContext: h.buildConversationContext }))
vi.mock('./greeting', async (orig) => ({
  ...(await orig<typeof import('./greeting')>()),
  trailingAutoGreetings: h.trailingAutoGreetings,
}))
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
  engineSendMedia: vi.fn(),
  engineShowTyping: h.engineShowTyping,
}))
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'messages') {
        // supersededBy: .select().eq().eq().order().limit()
        const chain = {
          select: () => chain,
          eq: () => chain,
          order: () => chain,
          limit: () =>
            Promise.resolve({ data: [{ message_id: h.state.latestCustomerMessageId }], error: null }),
        }
        return chain
      }
      if (table === 'automations') {
        // .select().eq().eq().in().limit() → active auto-responders
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          limit: () =>
            Promise.resolve({ data: h.state.autoResponders, error: null }),
        }
        return chain
      }
      // conversations
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: () =>
              Promise.resolve({ data: h.state.conv, error: null }),
          }),
        }),
        update: (payload: Record<string, unknown>) => {
          h.state.updatePayload = payload
          return { eq: () => Promise.resolve({ error: null }) }
        },
      }
    },
    rpc: (name: string, args: unknown) => {
      h.state.rpcCalls.push({ name, args })
      return Promise.resolve({ data: h.state.claim, error: null })
    },
  }),
}))

import { confirmBeforeLink, tripYearLine, withFutureStart, type PayLinkRequest } from './payment-link'
import { dispatchInboundToAiReply } from './auto-reply'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

const ARGS = {
  accountId: 'acct-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
  configOwnerUserId: 'user-1',
}

function aiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    apiKey: 'sk-test',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  }
}

beforeEach(() => {
  __resetRateLimitForTests()
  h.state.latestCustomerMessageId = 'wamid.LAST'
  h.engineSendText.mockClear()
  h.generateReply.mockClear()
  h.engineShowTyping.mockReset()
  h.engineShowTyping.mockResolvedValue(true)
  h.aiAudienceDecision.mockReset()
  h.aiAudienceDecision.mockResolvedValue({ allowed: true, reason: 'no_gate' })
  h.state.conv = {
    assigned_agent_id: null,
    ai_autoreply_disabled: false,
    ai_reply_count: 0,
  }
  h.state.autoResponders = []
  h.state.claim = true
  h.state.updatePayload = null
  h.state.rpcCalls = []
  h.loadAiConfig.mockResolvedValue(aiConfig())
  h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'hi' }])
  h.retrieveKnowledge.mockResolvedValue([])
  h.generateReply.mockResolvedValue({ text: 'Hello!', handoff: false })
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'm1' })
  h.applyTagMarkers.mockReset()
  h.applyTagMarkers.mockResolvedValue(['Vendor'])
  h.trailingAutoGreetings.mockReset()
  h.trailingAutoGreetings.mockResolvedValue([])
})

describe('dispatchInboundToAiReply — eligibility gates', () => {
  it('claims a slot and sends on the happy path', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.rpcCalls).toEqual([
      {
        name: 'claim_ai_reply_slot',
        args: { conversation_id: 'conv-1', max_replies: 3 },
      },
    ])
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('grounds the reply in retrieved knowledge', async () => {
    h.retrieveKnowledge.mockResolvedValue(['Returns accepted within 30 days.'])
    await dispatchInboundToAiReply(ARGS)
    expect(h.retrieveKnowledge).toHaveBeenCalled()
    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('Returns accepted within 30 days.')
  })

  it('stands down when an active message-level automation exists', async () => {
    h.state.autoResponders = [{ id: 'auto-1' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('does not send when the atomic slot claim loses the race', async () => {
    h.state.claim = false
    await dispatchInboundToAiReply(ARGS)
    // It still attempts the claim, but the send is skipped.
    expect(h.state.rpcCalls).toHaveLength(1)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when AI is off / not configured', async () => {
    h.loadAiConfig.mockResolvedValue(null)
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when auto-reply is disabled for the account', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }))
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when a human agent is assigned', async () => {
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when auto-reply was disabled on this conversation', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: true,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('at the per-conversation cap, closes with a call-us message once and pauses', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 3,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    expect(h.engineSendText.mock.calls[0][0].text).toContain('call us on +91 92253 49113')
    expect(h.state.updatePayload).toMatchObject({ ai_autoreply_disabled: true })
  })

  it('skips when there is nothing to reply to', async () => {
    h.buildConversationContext.mockResolvedValue([])
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })
})

describe('dispatchInboundToAiReply — handoff', () => {
  it('disables auto-reply, writes a summary, and does not send on handoff', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.rpcCalls).toHaveLength(0)
    expect(h.state.updatePayload).toMatchObject({ ai_autoreply_disabled: true })
    expect(h.state.updatePayload?.ai_handoff_summary).toContain(
      'AI agent handed off',
    )
    // No handoff target configured → conversation left unassigned.
    expect(h.state.updatePayload).not.toHaveProperty('assigned_agent_id')
  })

  it('routes to the configured handoff agent on handoff', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffAgentId: 'agent-7' }))
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
      assigned_agent_id: 'agent-7',
    })
  })
})

describe('coexistence audience gate', () => {
  it('does not reply to a contact the gate marks personal', async () => {
    h.aiAudienceDecision.mockResolvedValue({ allowed: false, reason: 'personal' })
    h.loadAiConfig.mockResolvedValue(aiConfig())
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })
})

describe('burst of messages', () => {
  it('stays quiet when a newer customer message arrived during the wait', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig())
    h.state.latestCustomerMessageId = 'wamid.SECOND'
    await dispatchInboundToAiReply({ ...ARGS, inboundMessageId: 'wamid.FIRST', debounceMs: 0 })
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('answers once, from the dispatch of the newest message', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig())
    h.state.latestCustomerMessageId = 'wamid.SECOND'
    await dispatchInboundToAiReply({ ...ARGS, inboundMessageId: 'wamid.SECOND', debounceMs: 0 })
    expect(h.generateReply).toHaveBeenCalledTimes(1)
  })
})

describe('human pacing (TC-AI-PACE-01..04)', () => {
  it('TC-AI-PACE-01 — waits 5 s of quiet by default', async () => {
    vi.useFakeTimers()
    h.state.latestCustomerMessageId = 'wamid.ONE'
    const done = dispatchInboundToAiReply({ ...ARGS, inboundMessageId: 'wamid.ONE' })
    await vi.advanceTimersByTimeAsync(4_900)
    expect(h.generateReply).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(200)
    await done
    vi.useRealTimers()
    expect(h.generateReply).toHaveBeenCalledTimes(1)
  })

  it('TC-AI-PACE-02 — a message that lands while the model writes drops this draft', async () => {
    h.state.latestCustomerMessageId = 'wamid.ONE'
    h.generateReply.mockImplementation(async () => {
      h.state.latestCustomerMessageId = 'wamid.TWO'
      return { text: 'Hello!', handoff: false }
    })
    await dispatchInboundToAiReply({ ...ARGS, inboundMessageId: 'wamid.ONE', debounceMs: 0 })
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('TC-AI-PACE-03 — [[NEXT]] sends separate messages, in order, no marker shown', async () => {
    h.state.latestCustomerMessageId = 'wamid.ONE'
    h.generateReply.mockResolvedValue({ text: 'Yes, full quality 👍 [[NEXT]] How many guests?', handoff: false })
    await dispatchInboundToAiReply({ ...ARGS, inboundMessageId: 'wamid.ONE', debounceMs: 0, bubblePauseMs: () => 0 })
    const texts = h.engineSendText.mock.calls.map((c) => (c[0] as { text: string }).text)
    expect(texts).toEqual(['Yes, full quality 👍', 'How many guests?'])
    expect(h.engineShowTyping).toHaveBeenCalled()
  })

  it('TC-AI-PACE-04 — a reply with no marker stays one message', async () => {
    h.state.latestCustomerMessageId = 'wamid.ONE'
    await dispatchInboundToAiReply({ ...ARGS, inboundMessageId: 'wamid.ONE', debounceMs: 0 })
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })
})

describe('generation throttle (TC-AI-PACE-05)', () => {
  it('stops calling the model after 8 drafts a minute in one thread, even when every draft is dropped', async () => {
    const conversationId = 'conv-throttle'
    h.generateReply.mockImplementation(async () => {
      h.state.latestCustomerMessageId = 'wamid.NEWER' // always superseded
      return { text: 'Hello!', handoff: false }
    })
    for (let i = 0; i < 12; i += 1) {
      h.state.latestCustomerMessageId = `wamid.${i}`
      await dispatchInboundToAiReply({ ...ARGS, conversationId, inboundMessageId: `wamid.${i}`, debounceMs: 0 })
    }
    expect(h.generateReply).toHaveBeenCalledTimes(8)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('a throttled thread does not use up the account allowance other chats need', async () => {
    h.generateReply.mockResolvedValue({ text: 'Hello!', handoff: false })
    for (let i = 0; i < 40; i += 1) {
      h.state.latestCustomerMessageId = `wamid.n${i}`
      await dispatchInboundToAiReply({ ...ARGS, conversationId: 'conv-noisy', inboundMessageId: `wamid.n${i}`, debounceMs: 0 })
    }
    expect(h.generateReply).toHaveBeenCalledTimes(8)
    h.generateReply.mockClear()
    h.state.latestCustomerMessageId = 'wamid.q'
    await dispatchInboundToAiReply({ ...ARGS, conversationId: 'conv-quiet', inboundMessageId: 'wamid.q', debounceMs: 0 })
    expect(h.generateReply).toHaveBeenCalledTimes(1)
  })
})

describe('handoff with a holding line', () => {
  it('sends the holding line, then pauses the bot', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig())
    h.generateReply.mockResolvedValue({ text: 'Let me check that with the team and get back to you.', handoff: true, usage: null })
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.updatePayload).toMatchObject({ ai_autoreply_disabled: true })
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Let me check that with the team and get back to you.' }),
    )
  })

  it('a bare sentinel still hands off silently', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig())
    h.generateReply.mockResolvedValue({ text: '', handoff: true, usage: null })
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.updatePayload).toMatchObject({ ai_autoreply_disabled: true })
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('tags the contact from a [[TAG]] marker and never sends the marker', async () => {
    h.generateReply.mockResolvedValue({ text: 'Thanks! The team will reach out. [[TAG Vendor]]', handoff: false })
    await dispatchInboundToAiReply(ARGS)
    expect(h.applyTagMarkers).toHaveBeenCalledWith(expect.anything(), 'contact-1', expect.anything(), ['Vendor'])
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Thanks! The team will reach out.' }),
    )
  })

  it('still tags when the model hands off with a holding line', async () => {
    h.generateReply.mockResolvedValue({ text: 'Our partnerships team will call you. [[TAG Vendor]]', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.applyTagMarkers).toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Our partnerships team will call you.' }),
    )
  })

  it('sends the payment link from a [[PAYLINK]] marker and keeps the bot on', async () => {
    h.buildConversationContext.mockResolvedValue([{ role: 'assistant', content: '*Sri Lanka, 8 Nights / 9 Days*' }, { role: 'user', content: 'book it' }])
    h.requestPayLink.mockResolvedValue({ bookingCode: 'WR-1', amountInr: 45000, totalInr: 180000, url: 'https://s/pay/t', reused: false })
    h.generateReply.mockResolvedValue({
      text: 'Wonderful, sharing your payment link. [[PAYLINK {"name":"Yogesh K","email":"y@e.com","start":"2099-12-25","nights":8,"adults":2,"children":0,"infants":1,"style":"comfort","title":"Sri Lanka 8N/9D","total":180000}]]',
      handoff: false,
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.requestPayLink).toHaveBeenCalled()
    const sent = h.engineSendText.mock.calls[0][0].text as string
    expect(sent).toContain('Wonderful, sharing your payment link.')
    expect(sent).toContain('https://s/pay/t')
    expect(sent).not.toContain('[[PAYLINK')
    expect(h.state.updatePayload).toMatchObject({ ai_handoff_summary: expect.stringContaining('WR-1') })
    expect(h.state.updatePayload).not.toHaveProperty('ai_autoreply_disabled')
  })

  it('asks first when the link is for a length the chat never mentioned', async () => {
    h.buildConversationContext.mockResolvedValue([{ role: 'assistant', content: '*Sri Lanka, 6 Nights / 7 Days*' }, { role: 'user', content: 'yes better, book it' }])
    h.generateReply.mockResolvedValue({
      text: 'Sharing the link now. [[PAYLINK {"name":"Yogesh K","email":"y@e.com","start":"2027-05-24","nights":7,"adults":2,"children":0,"infants":0,"style":"comfort","title":"Sri Lanka 7N/8D","total":150000}]]',
      handoff: false,
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.requestPayLink).not.toHaveBeenCalled()
    expect(h.engineSendText.mock.calls[0][0].text).toContain('7 nights / 8 days, starting 24 May 2027')
  })

  it('moves a start date that has passed to the next year and asks', () => {
    const r = withFutureStart({ start: '2026-12-25' } as PayLinkRequest, new Date('2026-12-29T10:00:00Z'))
    expect(r.start).toBe('2027-12-25')
    expect(withFutureStart({ start: '2025-12-30' } as PayLinkRequest, new Date('2026-12-29T10:00:00Z')).start).toBe('2026-12-30')
    expect(tripYearLine(new Date('2026-12-29T10:00:00Z'))).toContain('after 29 December means 2026, every other day and month means 2027')
  })

  it('warns about visa and refund before a link for a trip days away, once', () => {
    const now = new Date('2026-12-29T10:00:00Z')
    const r = { start: '2027-01-02', nights: 5, adults: 2, total: 1000, plan: '' } as PayLinkRequest
    const chat = [{ role: 'assistant', content: '5 Nights / 6 Days' }, { role: 'user', content: 'visa late then refund?' }]
    const first = confirmBeforeLink(r, chat, now)
    expect(first).toContain('starts in 4 days')
    expect(confirmBeforeLink(r, [...chat, { role: 'assistant', content: first! }, { role: 'user', content: 'yes' }], now)).toBeNull()
    expect(confirmBeforeLink({ ...r, start: '2027-03-02' }, chat, now)).toBeNull()
  })

  it('hands off instead of charging the shared-room price for an odd number of adults', async () => {
    h.generateReply.mockResolvedValue({
      text: 'Sharing the link now. [[PAYLINK {"name":"Yogesh K","email":"y@e.com","start":"2099-12-25","nights":8,"adults":3,"children":0,"infants":0,"style":"comfort","title":"Sri Lanka 8N/9D","total":1}]]',
      handoff: false,
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.requestPayLink).not.toHaveBeenCalled()
    expect(h.state.updatePayload).toMatchObject({ ai_autoreply_disabled: true })
  })

  it('hands off, and does not go silent, when the hotels are for fewer nights than are paid for', async () => {
    h.generateReply.mockResolvedValue({
      text: 'Sharing the link now. [[PAYLINK {"name":"Yogesh K","email":"y@e.com","start":"2099-12-25","nights":6,"adults":2,"children":0,"infants":0,"style":"comfort","title":"Sri Lanka 6N/7D","total":1,"plan":"Sigiriya 1N, Trincomalee 2N, Kandy 1N, Negombo 1N"}]]',
      handoff: false,
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.requestPayLink).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalled()
    expect(h.state.updatePayload).toMatchObject({ ai_autoreply_disabled: true })
  })

  it('hands off with a holding line when the site cannot make the link', async () => {
    h.buildConversationContext.mockResolvedValue([{ role: 'assistant', content: '*Sri Lanka, 8 Nights / 9 Days*' }, { role: 'user', content: 'book it' }])
    h.requestPayLink.mockRejectedValue(new Error('payment link request failed: 500'))
    h.generateReply.mockResolvedValue({
      text: 'Sharing the link now. [[PAYLINK {"name":"Yogesh K","email":"y@e.com","start":"2099-12-25","nights":8,"adults":2,"children":0,"infants":0,"style":"classic","title":"Sri Lanka 8N/9D","total":180000}]]',
      handoff: false,
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.updatePayload).toMatchObject({ ai_autoreply_disabled: true })
    expect(h.engineSendText.mock.calls[0][0].text).toBe(
      'Thank you so much! Our travel expert will confirm the final details and share your secure payment link here shortly.',
    )
  })
})

describe('the phone app greeting landed after the customer message', () => {
  const GREETING = 'Hi 👋 Thanks for reaching out to FotoLama.'

  it('answers the customer instead of going quiet, and tells the model about the greeting', async () => {
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'We offer wedding choreography. Can we collaborate?' },
      { role: 'assistant', content: GREETING },
    ])
    h.trailingAutoGreetings.mockResolvedValue([GREETING])
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    const call = h.generateReply.mock.calls[0][0]
    expect(call.messages).toEqual([{ role: 'user', content: 'We offer wedding choreography. Can we collaborate?' }])
    expect(call.systemPrompt).toContain(GREETING)
    expect(h.engineSendText).toHaveBeenCalled()
  })

  it('stays quiet when the trailing agent message was typed by a person', async () => {
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'Yogesh here, calling you now' },
    ])
    h.trailingAutoGreetings.mockResolvedValue([])
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
  })
})
