import { beforeEach, describe, expect, it, vi } from 'vitest'

type R = { message_id: string; sender_type: string; content_type: string; content_text: string | null; media_url: null; created_at: string }
const h = vi.hoisted(() => ({
  rows: [] as unknown[],
  team: true,
  said: [] as string[],
  generateRaw: vi.fn(),
  hearVoice: vi.fn(),
}))
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from(table: string) {
      const data = table === 'messages' ? h.rows : table === 'ai_knowledge_documents' ? []
        : table === 'contact_tags' ? (h.team ? [{ tag_id: 't' }] : []) : { id: 't' }
      const c: Record<string, unknown> = {}
      for (const k of ['select', 'eq', 'order']) c[k] = () => c
      c.limit = async () => ({ data, error: null })
      c.maybeSingle = async () => ({ data, error: null })
      c.update = (v: { content_text: string }) => ({ eq: () => ({ eq: async (_k: string, id: string) => {
        Object.assign((h.rows as R[]).find((r) => r.message_id === id)!, v)
        return { error: null }
      } }) })
      return c
    },
  }),
}))
vi.mock('./config', () => ({ loadAiConfig: async () => ({ provider: 'anthropic', model: 'm', apiKey: 'k' }) }))
vi.mock('./usage', () => ({ logAiUsage: async () => {} }))
vi.mock('./generate', () => ({ generateRaw: h.generateRaw }))
vi.mock('./voice-note', async (orig) => ({ ...(await orig<typeof import('./voice-note')>()), hearVoice: h.hearVoice }))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: async (a: { text: string }) => { h.said.push(a.text); return {} },
  engineSendMedia: vi.fn(async () => ({})), engineShowTyping: async () => true,
}))

import { handleTeamItinerary, handleTeamVoice, HEARD, threadFrom } from './itinerary'

const LISTED = '911111111111'
let n = 0
const row = (sender: string, type: string, text: string | null, secsAgo: number): R => ({
  message_id: `v${++n}`, sender_type: sender, content_type: type, content_text: text, media_url: null,
  created_at: new Date(Date.now() - secsAgo * 1000).toISOString(),
})
const base = { accountId: 'acct', configOwnerUserId: 'u', contactId: 'c', debounceMs: 0 }
const download = vi.fn(async () => ({ buffer: Buffer.from('a'), mimeType: 'audio/ogg' }))
const voice = (r: R, conversationId = `vc-${n}`, phone = LISTED) =>
  handleTeamVoice({ ...base, conversationId, messageId: r.message_id, phone, download })
const transcript = () => h.generateRaw.mock.calls.at(-1)![0].messages[0].content as string

describe('a voice note from the team', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.said = []
    h.team = true
    vi.stubEnv('GEMINI_API_KEY', 'k')
    vi.stubEnv('VOICE_NOTE_NUMBERS', LISTED)
    vi.stubEnv('PAYLINK_ACCOUNT_ID', 'acct')
    vi.stubEnv('PAYLINK_API_SECRET', 's')
    vi.stubEnv('PAYLINK_API_URL', 'https://x.com/api/bot/payment-link')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ trips: [] }))))
    h.generateRaw.mockResolvedValue({ text: '{}', usage: null, provider: 'anthropic', model: 'm' })
  })

  it('starts a trip without the command being spoken, and says what was heard first', async () => {
    const r = row('customer', 'audio', null, 0)
    h.rows = [r]
    h.hearVoice.mockResolvedValue({ text: 'Rahul ke liye Sri Lanka 6 nights', asks: 'new_trip' })
    expect(await voice(r)).toBe(true)
    expect(r.content_text).toBe('/itinerary Rahul ke liye Sri Lanka 6 nights')
    expect(h.said[0]).toBe(`${HEARD}"Rahul ke liye Sri Lanka 6 nights"`)
    expect(transcript()).toContain('Rahul ke liye Sri Lanka 6 nights')
  })
  it('a number that is not listed is never downloaded or sent to Google', async () => {
    const r = row('customer', 'audio', null, 0)
    h.rows = [r]
    expect(await voice(r, 'x1', '913333333333')).toBe(false)
    expect(download).not.toHaveBeenCalled()
    expect(h.hearVoice).not.toHaveBeenCalled()
    expect(h.said).toEqual([])
  })
  it('a listed number without the Team tag is not listened to either', async () => {
    h.team = false
    const r = row('customer', 'audio', null, 0)
    h.rows = [r]
    expect(await voice(r)).toBe(false)
    expect(h.hearVoice).not.toHaveBeenCalled()
  })
  it('talk about something else is left alone and not kept', async () => {
    const r = row('customer', 'audio', null, 0)
    h.rows = [r]
    h.hearVoice.mockResolvedValue({ text: 'Lunch?', asks: 'other' })
    expect(await voice(r)).toBe(false)
    expect(r.content_text).toBeNull()
    expect(h.said).toEqual([])
  })
  it('with a draft open, a change is read as a change and told so to the listener', async () => {
    const r = row('customer', 'audio', null, 0)
    h.rows = [r, row('bot', 'text', '*Draft: x', 20), row('customer', 'text', '/itinerary Rahul Sri Lanka', 60)]
    h.hearVoice.mockResolvedValue({ text: 'Day 2 aur 3 swap karo', asks: 'other' })
    expect(await voice(r)).toBe(true)
    expect(h.hearVoice.mock.calls[0][1]).toBe(true)
    expect(transcript()).toContain('Day 2 aur 3 swap karo')
    expect(transcript()).not.toContain(HEARD)
  })
  it('an unclear note is said to be unclear, never guessed', async () => {
    const r = row('customer', 'audio', null, 0)
    h.rows = [r]
    h.hearVoice.mockResolvedValue({ text: '', asks: 'other' })
    expect(await voice(r)).toBe(true)
    expect(h.said).toEqual(['Sorry, I could not make out that voice note. Please send it again, or type it.'])
    expect(h.generateRaw).not.toHaveBeenCalled()
  })
  it('text typed while the note is still being heard waits for it, and both get one answer', async () => {
    const v = row('customer', 'audio', null, 2)
    const t = row('customer', 'text', '2 adults, 12 Feb', 0)
    h.rows = [v]
    h.hearVoice.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 40))
      return { text: 'Rahul Sri Lanka 6 nights', asks: 'new_trip' }
    })
    const a = voice(v, 'both')
    await new Promise((r) => setTimeout(r, 10))
    h.rows = [t, v]
    const b = handleTeamItinerary({ ...base, conversationId: 'both', messageId: t.message_id, text: t.content_text! })
    expect(await Promise.all([a, b])).toEqual([true, true])
    expect(h.said.filter((s) => s.startsWith(HEARD))).toHaveLength(1)
    expect(new Set(h.generateRaw.mock.calls.map((c) => c[0].messages[0].content)).size).toBe(1)
    expect(transcript()).toMatch(/Rahul Sri Lanka 6 nights[\s\S]*2 adults, 12 Feb/)
  })
  it('a voice note nobody wrote out is not part of the talk', () => {
    const rows = [row('customer', 'audio', null, 0), row('customer', 'text', '/itinerary a', 9)]
    expect(threadFrom(rows, new Date())?.map((l) => l.text)).toEqual(['/itinerary a'])
  })
})
