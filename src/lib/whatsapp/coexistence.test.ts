import { describe, it, expect, beforeEach } from 'vitest'
import {
  handleCoexistenceChange,
  isCoexistenceField,
  textOf,
  contentTypeOf,
  type CoexDeps,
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

  it('ignores a redelivered echo without touching the conversation again', async () => {
    const echo = { id: 'wamid.1', from: '919225349113', to: '919557660832', timestamp: '1764750000', type: 'text', text: { body: 'hi' } }
    await handleCoexistenceChange('smb_message_echoes', t.deps, { metadata: meta, message_echoes: [echo] })
    const n = await handleCoexistenceChange('smb_message_echoes', t.deps, { metadata: meta, message_echoes: [echo] })
    expect(n).toBe(0)
    expect(t.messages).toHaveLength(1)
    expect(t.convUpdates).toHaveLength(1)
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
