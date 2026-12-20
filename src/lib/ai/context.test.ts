import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { buildConversationContext, loadImage, MAX_CONTEXT_IMAGES, PHOTO_NOTE, PHOTO_UNREADABLE_NOTE } from './context'
import { mergeConsecutive } from './providers/shared'
import { anthropicMessage } from './providers/anthropic'
import { openAiMessage } from './providers/openai'

/** Minimal fake matching the query chain in buildConversationContext:
 *  from().select().eq().eq().order().limit() → { data, error }. */
function fakeDb(rows: unknown[]): SupabaseClient {
  const chain = {
    from: () => chain,
    select: () => chain,
    eq: () => chain,
    in: () => chain,
    order: () => chain,
    limit: () => Promise.resolve({ data: rows, error: null }),
  }
  return chain as unknown as SupabaseClient
}

describe('buildConversationContext', () => {
  it('maps sender_type to role and returns chronological order', async () => {
    // DB returns newest-first (created_at DESC); the fn reverses it.
    const rows = [
      { sender_type: 'customer', content_text: 'third' },
      { sender_type: 'agent', content_text: 'second' },
      { sender_type: 'customer', content_text: 'first' },
    ]
    const out = await buildConversationContext(fakeDb(rows), 'conv-1')
    expect(out).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'second' },
      { role: 'user', content: 'third' },
    ])
  })

  it('treats bot messages as assistant', async () => {
    const out = await buildConversationContext(
      fakeDb([{ sender_type: 'bot', content_text: 'auto reply' }]),
      'conv-1',
    )
    expect(out).toEqual([{ role: 'assistant', content: 'auto reply' }])
  })

  it('drops empty / whitespace-only messages', async () => {
    const out = await buildConversationContext(
      fakeDb([
        { sender_type: 'customer', content_text: '   ' },
        { sender_type: 'customer', content_text: null },
        { sender_type: 'customer', content_text: 'real' },
      ]),
      'conv-1',
    )
    expect(out).toEqual([{ role: 'user', content: 'real' }])
  })
})

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
function fakeFetch(map: Record<string, { status?: number; type?: string; body?: Uint8Array }>) {
  const calls: string[] = []
  const impl = async (url: string) => {
    calls.push(url)
    const r = map[url]
    if (!r) return new Response('nope', { status: 404 })
    return new Response((r.body ?? JPEG) as unknown as BodyInit, {
      status: r.status ?? 200,
      headers: { 'content-type': r.type ?? 'image/jpeg' },
    })
  }
  return { impl, calls }
}

describe('customer photos reach the model', () => {
  it('sends a captionless photo as the picture itself', async () => {
    const f = fakeFetch({ 'https://x/a.jpg': {} })
    const out = await buildConversationContext(
      fakeDb([{ sender_type: 'customer', content_type: 'image', content_text: null, media_url: 'https://x/a.jpg' }]),
      'c', 20, f.impl,
    )
    expect(out).toEqual([
      { role: 'user', content: PHOTO_NOTE, images: [{ mediaType: 'image/jpeg', data: Buffer.from(JPEG).toString('base64') }] },
    ])
  })

  it('keeps the caption as the turn text', async () => {
    const f = fakeFetch({ 'https://x/a.jpg': {} })
    const out = await buildConversationContext(
      fakeDb([{ sender_type: 'customer', content_type: 'image', content_text: 'is this quality ok?', media_url: 'https://x/a.jpg' }]),
      'c', 20, f.impl,
    )
    expect(out[0].content).toBe('is this quality ok?')
    expect(out[0].images).toHaveLength(1)
  })

  it('leaves a note when the photo cannot be loaded (proxy URL, 404, not an image)', async () => {
    const f = fakeFetch({ 'https://x/pdf': { type: 'application/pdf' } })
    const out = await buildConversationContext(
      fakeDb([
        { sender_type: 'customer', content_type: 'image', content_text: 'hi', media_url: 'https://x/pdf' },
        { sender_type: 'customer', content_type: 'image', content_text: null, media_url: 'https://x/missing' },
        { sender_type: 'customer', content_type: 'image', content_text: null, media_url: '/api/whatsapp/media/1' },
      ]),
      'c', 20, f.impl,
    )
    expect(out.map((m) => m.content)).toEqual([PHOTO_UNREADABLE_NOTE, PHOTO_UNREADABLE_NOTE, `${PHOTO_UNREADABLE_NOTE}\nhi`])
    expect(out.every((m) => !m.images)).toBe(true)
    expect(f.calls).not.toContain('/api/whatsapp/media/1')
  })

  it(`downloads only the newest ${MAX_CONTEXT_IMAGES} photos`, async () => {
    const rows = Array.from({ length: 5 }, (_, i) => ({
      sender_type: 'customer', content_type: 'image', content_text: null, media_url: `https://x/${i}.jpg`,
    }))
    const map = Object.fromEntries(rows.map((r) => [r.media_url, {}]))
    const f = fakeFetch(map)
    // DB order is newest-first: index 0 is the newest.
    const out = await buildConversationContext(fakeDb(rows), 'c', 20, f.impl)
    expect(f.calls.sort()).toEqual(['https://x/0.jpg', 'https://x/1.jpg', 'https://x/2.jpg'])
    expect(out.filter((m) => m.images).length).toBe(MAX_CONTEXT_IMAGES)
    expect(out[0]).toEqual({ role: 'user', content: PHOTO_NOTE })
  })

  it('an image WE sent is text only (assistant turns carry no pictures)', async () => {
    const f = fakeFetch({})
    const out = await buildConversationContext(
      fakeDb([{ sender_type: 'bot', content_type: 'image', content_text: 'Same photo, zoomed in', media_url: 'https://x/b.jpg' }]),
      'c', 20, f.impl,
    )
    expect(out).toEqual([{ role: 'assistant', content: 'Same photo, zoomed in' }])
    expect(f.calls).toEqual([])
  })

  it('refuses a photo over the size cap', async () => {
    const big = new Uint8Array(5 * 1024 * 1024 + 1)
    const f = fakeFetch({ 'https://x/big.jpg': { body: big } })
    expect(await loadImage('https://x/big.jpg', f.impl)).toBeNull()
  })

  it('merging keeps every photo, and both provider shapes carry them', () => {
    const img = { mediaType: 'image/png', data: 'AAAA' }
    const merged = mergeConsecutive([
      { role: 'user', content: 'look', images: [img] },
      { role: 'user', content: 'and this', images: [img] },
    ])
    expect(merged).toHaveLength(1)
    expect(merged[0].images).toHaveLength(2)

    expect(anthropicMessage(merged[0])).toEqual({
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        { type: 'text', text: 'look\n\nand this' },
      ],
    })
    const oa = openAiMessage(merged[0]) as { content: { type: string; image_url?: { url: string } }[] }
    expect(oa.content[0]).toEqual({ type: 'text', text: 'look\n\nand this' })
    expect(oa.content[1].image_url?.url).toBe('data:image/png;base64,AAAA')
    // Plain text turns are unchanged.
    expect(anthropicMessage({ role: 'user', content: 'hi' })).toEqual({ role: 'user', content: 'hi' })
    expect(openAiMessage({ role: 'user', content: 'hi' })).toEqual({ role: 'user', content: 'hi' })
  })
})

describe('the bot sees button answers and its own captioned media', () => {
  function capturingDb(rows: unknown[]) {
    const seen: { types?: string[] } = {}
    const chain = {
      from: () => chain,
      select: () => chain,
      eq: () => chain,
      in: (_col: string, types: string[]) => { seen.types = types; return chain },
      order: () => chain,
      limit: () => Promise.resolve({ data: rows, error: null }),
    }
    return { db: chain as unknown as SupabaseClient, seen }
  }

  it('asks the database for interactive, video and document rows too', async () => {
    const { db, seen } = capturingDb([])
    await buildConversationContext(db, 'conv-1')
    expect(seen.types).toEqual(expect.arrayContaining(['text', 'image', 'interactive', 'video', 'document']))
  })

  it('reads the Flow question, the tap, and our captioned brochure in order', async () => {
    const rows = [
      { sender_type: 'bot', content_type: 'document', content_text: 'Plans start at ₹2,500 + GST a quarter.' },
      { sender_type: 'customer', content_type: 'text', content_text: 'Charges?' },
      { sender_type: 'customer', content_type: 'interactive', content_text: '20 to 50' },
      { sender_type: 'bot', content_type: 'interactive', content_text: 'How many weddings do you shoot a year?' },
    ]
    const out = await buildConversationContext(fakeDb(rows), 'conv-1')
    expect(out).toEqual([
      { role: 'assistant', content: 'How many weddings do you shoot a year?' },
      { role: 'user', content: '20 to 50' },
      { role: 'user', content: 'Charges?' },
      { role: 'assistant', content: '(We sent a document.)\nPlans start at ₹2,500 + GST a quarter.' },
    ])
  })

  it('notes our caption-less video, and skips a customer video with no caption', async () => {
    const rows = [
      { sender_type: 'customer', content_type: 'video', content_text: null },
      { sender_type: 'bot', content_type: 'video', content_text: null },
    ]
    const out = await buildConversationContext(fakeDb(rows), 'conv-1')
    expect(out).toEqual([{ role: 'assistant', content: '(We sent a video.)' }])
  })
})
