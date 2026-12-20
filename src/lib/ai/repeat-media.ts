import type { SupabaseClient } from '@supabase/supabase-js'
import type { ReplyDocument } from './documents'

/**
 * The same video, brochure or picture goes to a customer once per chat.
 *
 * The prompt says so too, but on 2026-12-18 a photographer got the intro
 * video from the ad Flow and the same file again from the model seven
 * minutes later. A rule that must always hold lives in code.
 */

/** They asked to see it again ("video nahi khula", "send the pdf again"), so a repeat is right. */
const ASKED = /\b(video|vedio|clip|pdf|brochure|catalog(?:ue)?|rate ?card|image|photo quality|again|resend|dobara|dubara|phir se|fir se|wapas)\b|वीडियो|दोबारा|फिर से/i

export function asksForMediaAgain(latest: string): boolean {
  return ASKED.test(latest)
}

/** Every media URL we have already sent in this conversation. A failed send does not count. */
export async function sentMediaUrls(db: SupabaseClient, conversationId: string): Promise<Set<string>> {
  const { data, error } = await db
    .from('messages')
    .select('media_url')
    .eq('conversation_id', conversationId)
    .in('sender_type', ['bot', 'agent'])
    .in('status', ['sending', 'sent', 'delivered', 'read'])
    .not('media_url', 'is', null)
  if (error) throw error
  return new Set((data ?? []).map((m) => m.media_url as string))
}

/** Drops repeats. When one goes, so does the line that introduced it ("Here's the video:"). */
export function dropRepeatedMedia(
  body: string,
  documents: ReplyDocument[],
  sent: ReadonlySet<string>,
): { body: string; documents: ReplyDocument[] } {
  const fresh = documents.filter((d) => !sent.has(d.url))
  if (fresh.length === documents.length) return { body, documents }
  return { body: body.replace(/(?:^|\n)[^\n]*[:👇]\s*$/u, '').trim(), documents: fresh }
}

/** The notes are for the model only: drop any it copies into a reply. */
export function stripMediaNotes(text: string): string {
  return text.replace(/^\((?:We sent an? (?:video|document|image)|The customer sent a photo[^)]*)\.?\)[ \t]*\n?/gm, '')
}
