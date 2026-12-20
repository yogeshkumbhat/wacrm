import { looksAutomated } from './auto-message'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ChatImage, ChatMessage } from './types'
import { aiContextMessageLimit } from './defaults'

interface DbMessage {
  sender_type: 'customer' | 'agent' | 'bot'
  content_type?: string | null
  content_text: string | null
  media_url?: string | null
  media_type?: string | null
}

/** Only the newest few customer photos are sent: each costs ~1.5k input tokens. */
export const MAX_CONTEXT_IMAGES = 3
/** Anthropic's per-image ceiling; larger photos are described, not sent. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const VISION_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])

export const PHOTO_NOTE = '(The customer sent a photo.)'
export const PHOTO_UNREADABLE_NOTE = '(The customer sent a photo, but it could not be opened.)'
const OUR_IMAGE_NOTE = '(We sent an image.)'

/**
 * Rows the model reads. Besides text and photos: our own videos and
 * brochures (since 9408abb the reply text rides as their caption, so
 * leaving them out hid the bot's own answers from it, and it asked the
 * same question twice), and button questions with the customer's tap —
 * the ad Flows qualify with buttons, and the answers ("20 to 50") must
 * reach the model.
 */
const CONTEXT_TYPES = ['text', 'image', 'interactive', 'video', 'document']
const OUR_MEDIA_NOTE: Record<string, string> = {
  video: '(We sent a video.)',
  document: '(We sent a document.)',
}

type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<Response>

/**
 * Download a stored photo for the model. Only absolute http(s) URLs (the
 * mirrored `chat-media` copy) are fetched — the `/api/whatsapp/media/<id>`
 * fallback is a relative, session-gated proxy. Null on any failure.
 */
export async function loadImage(
  url: string | null | undefined,
  fetchImpl: FetchLike = fetch,
): Promise<ChatImage | null> {
  if (!url || !/^https?:\/\//i.test(url)) return null
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(8_000) })
    if (!res.ok) return null
    const mediaType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    if (!VISION_TYPES.has(mediaType)) return null
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) return null
    return { mediaType, data: buf.toString('base64') }
  } catch {
    return null
  }
}

/**
 * Fetch the last N text and image messages of a conversation and map
 * them to the provider-neutral chat shape. Customer messages become
 * `user`; agent and bot messages become `assistant`. Other media
 * (audio, video, documents, templates, interactive) is excluded.
 *
 * A customer photo is sent to the model as the picture itself (the
 * newest MAX_CONTEXT_IMAGES of them), with its caption as the text —
 * before this the bot never saw a photo and told people it could not
 * read images. A photo we could not load still leaves a note, so the
 * model knows something was sent rather than ignoring it.
 *
 * Ordered oldest-first (chronological) so the transcript reads
 * naturally and the most recent customer message lands last.
 */
export async function buildConversationContext(
  db: SupabaseClient,
  conversationId: string,
  limit: number = aiContextMessageLimit(),
  fetchImpl: FetchLike = fetch,
): Promise<ChatMessage[]> {
  const { data, error } = await db
    .from('messages')
    .select('sender_type, content_type, content_text, media_url, media_type')
    .eq('conversation_id', conversationId)
    .in('content_type', CONTEXT_TYPES)
    .order('created_at', { ascending: false })
    .limit(limit)

  if (error) throw error

  const rows = ((data ?? []) as DbMessage[]).reverse()

  // Which customer photos get sent: the newest few.
  const photoRows = rows.filter((m) => m.content_type === 'image' && m.sender_type === 'customer')
  const sendable = new Set(photoRows.slice(-MAX_CONTEXT_IMAGES))
  const loaded = new Map<DbMessage, ChatImage | null>()
  await Promise.all(
    [...sendable].map(async (m) => loaded.set(m, await loadImage(m.media_url, fetchImpl))),
  )

  const out: ChatMessage[] = []
  for (const m of rows) {
    const text = m.content_text?.trim() ?? ''
    const role = m.sender_type === 'customer' ? 'user' : 'assistant'
    if (m.content_type === 'image') {
      if (role === 'assistant') {
        out.push({ role, content: text || OUR_IMAGE_NOTE })
        continue
      }
      const img = loaded.get(m)
      if (img) {
        out.push({ role, content: text || PHOTO_NOTE, images: [img] })
      } else {
        const note = sendable.has(m) ? PHOTO_UNREADABLE_NOTE : PHOTO_NOTE
        out.push({ role, content: text ? `${note}\n${text}` : note })
      }
      continue
    }
    // A captioned video must still read as a video, or the model sends it again.
    const sentNote = role === 'assistant' ? OUR_MEDIA_NOTE[m.content_type ?? ''] : undefined
    if (text && sentNote) {
      out.push({ role, content: `${sentNote}\n${text}` })
      continue
    }
    if (!text) {
      const note = role === 'assistant' ? OUR_MEDIA_NOTE[m.content_type ?? ''] : undefined
      if (note) out.push({ role, content: note })
      continue
    }
    // A business's greeting/away auto-reply is not the person speaking.
    if (m.sender_type === 'customer' && looksAutomated(text)) continue
    out.push({ role, content: text })
  }
  return out
}
