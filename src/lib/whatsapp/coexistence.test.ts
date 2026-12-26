import { describe, it, expect, beforeEach } from 'vitest'
import {
  handleCoexistenceChange,
  isCoexistenceField,
  textOf,
  isAutomaticEcho,
  contentTypeOf,
  type CoexDeps,
  type CoexMessage,
} from './coexistence'

// A tiny in-memory stand-in for the two tables these handlers write.
function makeDeps() {
  const messages: Record<string, unknown>[] = []
  const convUpdates: { id: string; patch: Record<string, unknown> }[] = []
  const contacts: { phone: string; name: string }[] = []
  const personal: string[] = []
  const db = {
    from(table: string) {
      if (table === 'messages') {
        return {
          upsert(row: Record<string, unknown>) {
            const dup = messages.some(
              (m) => m.conversation_id === row.conversation_id && m.message_id === row.message_id,
            )
            if (!dup) messages.push(row)
            return { select: () => Promise.resolve({ data: dup ? [] : [{ id: 'm' }], error: null }) }
          },
          // messages.update(patch).eq(conv).eq(message_id).in('content_text', list).select()
          update(patch: Record<string, unknown>) {
            const where: Record<string, unknown> = {}
            let allowed: unknown[] | null = null
            const chain = {
              eq(k: string, v: unknown) { where[k] = v; return chain },
              in(_k: string, list: unknown[]) { allowed = list; return chain },
              select() {
                const hit = messages.filter(
                  (m) => m.conversation_id === where.conversation_id && m.message_id === where.message_id &&
                    (!allowed || allowed.includes(m.content_text)),
                )
                hit.forEach((m) => Object.assign(m, patch))
                return Promise.resolve({ data: hit.map(() => ({ id: 'm' })), error: null })
              },
            }
            return chain
          },
        }
      }
      // conversations.update(...).eq(...)[.or(...)]
      return {
        update(patch: Record<string, unknown>) {
          return {
            eq(_c: string, id: string) {
              convUpdates.push({ id, patch })
              const p = Promise.resolve({ error: null })
              return Object.assign(p, { or: () => Promise.resolve({ error: null }) })
            },
          }
        },
      }
    },
  }
  const deps: CoexDeps = {
    db,
    accountId: 'acc',
    configOwnerUserId: 'owner',
    normalizePhone: (p) => p.replace(/\D/g, ''),
    findOrCreateContact: async (_a, _u, phone, name) => {
      contacts.push({ phone, name })
      return { contact: { id: `c-${phone}` } }
    },
    tagPersonal: async (_db, _a, _u, contactId) => {
      personal.push(contactId)
    },
    findOrCreateConversation: async (_a, _u, contactId) => ({ conversation: { id: `conv-${contactId}` } }),
  }
  return { deps, messages, convUpdates, contacts, personal }
}

const meta = { display_phone_number: '919225349113', phone_number_id: 'pn1' }

describe('coexistence webhook fields', () => {
  let t: ReturnType<typeof makeDeps>
  beforeEach(() => {
    t = makeDeps()
  })

  it('recognises exactly the three coexistence fields', () => {
    expect(isCoexistenceField('smb_message_echoes')).toBe(true)
    expect(isCoexistenceField('history')).toBe(true)
    expect(isCoexistenceField('smb_app_state_sync')).toBe(true)
    expect(isCoexistenceField('messages')).toBe(false)
  })

  it('hands a new phone text to the team command once, and never history', async () => {
    const seen: unknown[] = []
    t.deps.onEchoText = async (m) => { seen.push(m) }
    const echo = { id: 'wamid.t', from: '910000000000', to: '911', timestamp: '1764750000', type: 'text', text: { body: '/itinerary x' } }
    await handleCoexistenceChange('smb_message_echoes', t.deps, { metadata: meta, message_echoes: [echo] })
    await handleCoexistenceChange('smb_message_echoes', t.deps, { metadata: meta, message_echoes: [echo] })
    await handleCoexistenceChange('history', t.deps, { metadata: meta, history: [{ threads: [{ id: '912', messages: [{ ...echo, id: 'wamid.h' }] }] }] })
    expect(seen).toEqual([{ contactId: 'c-911', conversationId: 'conv-c-911', messageId: 'wamid.t', text: '/itinerary x' }])
  })

  it('stores a phone-app echo as an agent message and pauses the AI on that thread', async () => {
    const n = await handleCoexistenceChange('smb_message_echoes', t.deps, {
      metadata: meta,
      message_echoes: [
        { id: 'wamid.1', from: '919225349113', to: '919557660832', timestamp: '1764750000', type: 'text', text: { body: 'Sure, sending the link' } },
      ],
    })
    expect(n).toBe(1)
    expect(t.messages[0]).toMatchObject({ sender_type: 'agent', content_text: 'Sure, sending the link', message_id: 'wamid.1', status: 'sent' })
    expect(t.convUpdates[0].patch).toMatchObject({ ai_autoreply_disabled: true })
    // An echo alone doesn't make someone personal — the owner may be
    // replying to a lead.
    expect(t.personal).toEqual([])
  })

  it("keeps the AI on when the echo is the phone app's own greeting", async () => {
    const seen: { conversationId: string; text: string; sentAt: string }[] = []
    t.deps.isAutomaticEcho = async (x) => { seen.push(x); return true }
    await handleCoexistenceChange('smb_message_echoes', t.deps, {
      metadata: meta,
      message_echoes: [
        { id: 'wamid.g', from: '919225349113', to: '919557660832', timestamp: '1764750000', type: 'text', text: { body: 'Hi 👋 Thanks for reaching out' } },
      ],
    })
    expect(seen[0]).toMatchObject({ conversationId: 'conv-c-919557660832', text: 'Hi 👋 Thanks for reaching out' })
    expect(t.messages[0]).toMatchObject({ sender_type: 'agent' })
    expect(t.convUpdates[0].patch).not.toHaveProperty('ai_autoreply_disabled')
  })

  it('still pauses the AI when the greeting check fails', async () => {
    t.deps.isAutomaticEcho = async () => { throw new Error('db down') }
    await handleCoexistenceChange('smb_message_echoes', t.deps, {
      metadata: meta,
      message_echoes: [{ id: 'wamid.x', from: '919225349113', to: '919557660832', timestamp: '1764750000', type: 'text', text: { body: 'ok' } }],
    })
    expect(t.convUpdates[0].patch).toMatchObject({ ai_autoreply_disabled: true })
  })

  it('ignores a redelivered echo without touching the conversation again', async () => {
    const echo = { id: 'wamid.1', from: '919225349113', to: '919557660832', timestamp: '1764750000', type: 'text', text: { body: 'hi' } }
    await handleCoexistenceChange('smb_message_echoes', t.deps, { metadata: meta, message_echoes: [echo] })
    const n = await handleCoexistenceChange('smb_message_echoes', t.deps, { metadata: meta, message_echoes: [echo] })
    expect(n).toBe(0)
    expect(t.messages).toHaveLength(1)
    expect(t.convUpdates).toHaveLength(1)
  })

  it('replaces a placeholder when the real message arrives later, never real text', async () => {
    const base = { from: '919557660832', timestamp: '1764750000' }
    const history = (messages: CoexMessage[]) => ({ metadata: meta, history: [{ threads: [{ id: '919557660832', messages }] }] })
    await handleCoexistenceChange('history', t.deps, history([{ ...base, id: 'w1', type: 'errors' }]))
    expect(t.messages[0].content_text).not.toBe('hello')
    const n = await handleCoexistenceChange('history', t.deps, history([{ ...base, id: 'w1', type: 'text', text: { body: 'hello' } }]))
    expect(n).toBe(1)
    expect(t.messages).toHaveLength(1)
    expect(t.messages[0].content_text).toBe('hello')
    await handleCoexistenceChange('history', t.deps, history([{ ...base, id: 'w1', type: 'text', text: { body: 'other' } }]))
    expect(t.messages[0].content_text).toBe('hello')
  })

  it('stores the file of a photo the team sent from the phone', async () => {
    const fetched: string[] = []
    t.deps.fetchMedia = async ({ id }) => { fetched.push(id); return `https://cdn/${id}.jpg` }
    const echo = { id: 'wamid.p', from: '919225349113', to: '919557660832', timestamp: '1764750000', type: 'image', image: { id: 'media-1', mime_type: 'image/jpeg' } }
    await handleCoexistenceChange('smb_message_echoes', t.deps, { metadata: meta, message_echoes: [echo] })
    expect(fetched).toEqual(['media-1'])
    expect(t.messages[0]).toMatchObject({ content_type: 'image', media_url: 'https://cdn/media-1.jpg', media_type: 'image/jpeg' })
  })

  it('backfills history with the right side on each message and never pauses the AI', async () => {
    const n = await handleCoexistenceChange('history', t.deps, {
      metadata: meta,
      history: [
        {
          metadata: { phase: 0, chunk_order: 1, progress: 100 },
          threads: [
            {
              id: '919557660832',
              messages: [
                { id: 'h1', from: '919557660832', timestamp: '1764000000', type: 'text', text: { body: 'price?' } },
                { id: 'h2', from: '919225349113', timestamp: '1764000100', type: 'text', text: { body: '₹6,999 a year' } },
              ],
            },
          ],
        },
      ],
    })
    expect(n).toBe(2)
    expect(t.messages.map((m) => m.sender_type)).toEqual(['customer', 'agent'])
    expect(t.convUpdates.every((u) => !('ai_autoreply_disabled' in u.patch))).toBe(true)
    expect(t.convUpdates[0].patch.last_message_text).toBe('₹6,999 a year')
    expect(t.personal).toEqual(['c-919557660832'])
  })

  it('skips a history chunk that carries errors (history not shared)', async () => {
    const n = await handleCoexistenceChange('history', t.deps, {
      metadata: meta,
      history: [{ errors: [{ code: 2593109, title: 'history sharing declined' }] }],
    })
    expect(n).toBe(0)
    expect(t.messages).toHaveLength(0)
  })

  it('adds phone contacts and ignores removals', async () => {
    const n = await handleCoexistenceChange('smb_app_state_sync', t.deps, {
      metadata: meta,
      state_sync: [
        { type: 'contact', action: 'add', contact: { full_name: 'Asha', phone_number: '+91 98765 43210' } },
        { type: 'contact', action: 'remove', contact: { phone_number: '919999999999' } },
      ],
    })
    expect(n).toBe(1)
    expect(t.contacts).toEqual([{ phone: '919876543210', name: 'Asha' }])
    expect(t.personal).toEqual(['c-919876543210'])
  })

  it('keeps media threads readable without fetching bytes', () => {
    expect(textOf({ id: 'x', from: '1', timestamp: '1', type: 'image', image: { caption: 'haldi' } })).toBe('haldi')
    expect(textOf({ id: 'x', from: '1', timestamp: '1', type: 'audio' })).toBe('Voice note')
    expect(contentTypeOf('sticker')).toBe('image')
    expect(contentTypeOf('reaction')).toBe('text')
  })
})

// isAutomaticEcho reads two things: the customer's latest message in this
// thread, and whether the same text went out from the phone in another thread.
function echoDb(lastCustomerAt: string | null, seenElsewhere: boolean) {
  return {
    from() {
      const q: Record<string, unknown> = {}
      const chain = {
        select(cols: string) { q.cols = cols; return chain },
        eq(k: string, v: unknown) { q[k] = v; return chain },
        neq() { return chain },
        order() { return chain },
        limit() {
          if (String(q.cols).includes('conversations')) {
            return Promise.resolve({ data: seenElsewhere ? [{ id: 'm' }] : [], error: null })
          }
          return Promise.resolve({ data: lastCustomerAt ? [{ created_at: lastCustomerAt }] : [], error: null })
        },
      }
      return chain
    },
  }
}

describe('isAutomaticEcho', () => {
  const at = (s: number) => new Date(Date.UTC(2026, 11, 12, 16, 49, s)).toISOString()
  const args = { conversationId: 'c1', text: 'Hi 👋 Thanks for reaching out to FotoLama.', sentAt: at(3) }

  it('is the greeting: repeated text, seconds after the customer wrote', async () => {
    expect(await isAutomaticEcho(echoDb(at(0), true), 'acc', args)).toBe(true)
  })
  it('is a person: text never sent from the phone before', async () => {
    expect(await isAutomaticEcho(echoDb(at(0), false), 'acc', args)).toBe(false)
  })
  it('is a person: a repeated text sent long after the customer wrote', async () => {
    expect(await isAutomaticEcho(echoDb(at(0), true), 'acc', { ...args, sentAt: new Date(Date.parse(at(0)) + 5 * 60_000).toISOString() })).toBe(false)
  })
  it('is a person: the owner wrote first, no customer message yet', async () => {
    expect(await isAutomaticEcho(echoDb(null, true), 'acc', args)).toBe(false)
  })
  it('never treats a media placeholder as a greeting', async () => {
    expect(await isAutomaticEcho(echoDb(at(0), true), 'acc', { ...args, text: '[image]' })).toBe(false)
  })
})
