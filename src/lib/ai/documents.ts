/**
 * PDFs and videos in an AI reply go out as WhatsApp media, not as bare links.
 *
 * The model writes a line like "Your full proposal with photos: https://…/x.pdf" or
 * "Here's how it works for hosts: https://…/intro-host.mp4". A document arrives as a
 * file card (title, page count, preview) and a video as an inline player, both of
 * which read as far more trustworthy than a long URL, and a video plays without
 * leaving the chat.
 *
 * PDFs become documents when they live in this server's own public storage or in a
 * business's `/sales-kit/` folder (FotoLama's brochures, served from its portal);
 * .jpg/.png in a `/sales-kit/` folder become images (quality-comparison cards). Any
 * https .mp4 becomes a video: the model only ever has the URLs its prompt gives it,
 * and a URL Meta cannot fetch falls back to the plain link in auto-reply.ts.
 * WhatsApp refuses videos over 16 MB and images over 5 MB, so whatever a prompt
 * links must be encoded under that.
 */

export type ReplyMediaKind = 'document' | 'video' | 'image'

export interface ReplyDocument {
  kind: ReplyMediaKind
  url: string
  filename: string
  caption: string
}

const PDF_URL = /https?:\/\/[^\s<>()]+\/(?:storage\/v1\/object\/public|sales-kit)\/[^\s<>()]+\.pdf\b/i
const VIDEO_URL = /https:\/\/[^\s<>()]+\.mp4\b/i
const IMAGE_URL = /https:\/\/[^\s<>()]+\/sales-kit\/[^\s<>()]+\.(?:jpe?g|png)\b/i

/** Pulls each PDF / video / image line out of the text. The rest is kept as written. */
export function extractDocuments(text: string): { text: string; documents: ReplyDocument[] } {
  const documents: ReplyDocument[] = []
  const kept: string[] = []
  for (const line of text.split('\n')) {
    const hit = (
      [['document', PDF_URL], ['video', VIDEO_URL], ['image', IMAGE_URL]] as const
    ).map(([kind, re]) => ({ kind, m: line.match(re) })).find((h) => h.m)
    if (!hit?.m) {
      kept.push(line)
      continue
    }
    const url = hit.m[0]
    const label = line.replace(url, '').replace(/[\s:,-]+$/, '').trim()
    const filename = decodeURIComponent(url.split('/').pop() || 'file')
    documents.push({ kind: hit.kind, url, filename, caption: label })
  }
  return { text: kept.join('\n').replace(/\n{3,}/g, '\n\n').trim(), documents }
}

/** WhatsApp's caption limit for images, videos and documents. */
export const MEDIA_CAPTION_MAX = 1024

export type ReplySend =
  | { type: 'text'; text: string }
  | { type: 'media'; doc: ReplyDocument }

/**
 * What one AI reply becomes on WhatsApp, in order.
 *
 * One customer message should get one message back. When the reply carries
 * exactly ONE video, brochure or picture and its text fits a caption, the
 * text rides as that media's caption: one bubble, not a text and then a
 * file. (The label line before the link, e.g. "Here's the video", is dropped
 * then: the text already introduces it.) Two or more attachments, or a text
 * too long for a caption, keep the text first and each file after it.
 */
export function planReplySends(body: string, documents: ReplyDocument[]): ReplySend[] {
  if (documents.length === 1 && body && body.length <= MEDIA_CAPTION_MAX) {
    return [{ type: 'media', doc: { ...documents[0], caption: body } }]
  }
  const sends: ReplySend[] = []
  if (body) sends.push({ type: 'text', text: body })
  for (const doc of documents) sends.push({ type: 'media', doc })
  return sends
}
