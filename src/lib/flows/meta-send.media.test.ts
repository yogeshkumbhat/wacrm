import { describe, expect, it, vi, beforeEach } from 'vitest'

// The engine's DB + Meta calls, faked so we can read what gets stored.
const inserted: Record<string, unknown>[] = []
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from(table: string) {
      const chain: Record<string, unknown> = {}
      const self = new Proxy(chain, {
        get(_t, k: string) {
          if (k === 'insert') return (row: Record<string, unknown>) => { if (table === 'messages') inserted.push(row); return Promise.resolve({ error: null }) }
          if (k === 'maybeSingle' || k === 'single') {
            return () => Promise.resolve({
              data: table === 'contacts'
                ? { id: 'c1', phone: '919557660832' }
                : { phone_number_id: 'pn', access_token: 'enc', status: 'connected' },
              error: null,
            })
          }
          if (k === 'then') return undefined
          return () => self
        },
      })
      return self
    },
  }),
}))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'token' }))
vi.mock('@/lib/whatsapp/meta-api', async (orig) => ({
  ...(await orig<object>()),
  sendMediaMessage: async () => ({ messageId: 'wamid.v' }),
}))

describe('engineSendMedia stores what the inbox needs to show the file', () => {
  beforeEach(() => { inserted.length = 0 })

  it('saves the link and its type on the message row', async () => {
    const { engineSendMedia } = await import('./meta-send')
    await engineSendMedia({
      accountId: 'a', userId: 'u', conversationId: 'conv', contactId: 'c1',
      kind: 'video', link: 'https://dashboard.fotolama.com/tutorial-videos/intro.mp4', caption: 'How it works',
    })
    expect(inserted[0]).toMatchObject({
      content_type: 'video', media_url: 'https://dashboard.fotolama.com/tutorial-videos/intro.mp4',
      media_type: 'video/mp4', content_text: 'How it works', message_id: 'wamid.v',
    })
  })
})

describe('mediaTypeFor', () => {
  it('reads the extension, then falls back on the kind', async () => {
    const { mediaTypeFor } = await import('./meta-send')
    expect(mediaTypeFor('document', 'https://x/sales-kit/p.pdf')).toBe('application/pdf')
    expect(mediaTypeFor('image', 'https://x/sales-kit/q.png?v=2')).toBe('image/png')
    expect(mediaTypeFor('video', 'https://x/clip')).toBe('video/mp4')
    expect(mediaTypeFor('document', 'https://x/file')).toBeNull()
  })
})
