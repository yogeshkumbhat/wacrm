/**
 * The phone app's automatic greeting must not silence the bot.
 *
 * On a coexistence number the WhatsApp Business app sends its own
 * greeting ~3 s after a new contact's first message, and it is stored as
 * an agent message. The bot waits 5 s of quiet (the burst debounce) before
 * answering, so by then the newest row in the thread is OUR greeting and
 * the "is there anything to reply to?" check went quiet. Every new lead's
 * first message got the canned greeting and nothing else — including a
 * choreographer pitching a collaboration on 2026-12-16.
 *
 * `isAutomaticEcho` (coexistence.ts) already decides whether an echo was
 * the app's own greeting rather than a person typing; this reuses it for
 * the rows that came after the customer's latest message.
 */
import { isAutomaticEcho } from '@/lib/whatsapp/coexistence'
import type { ChatMessage } from './types'

/**
 * Texts of the agent rows after the customer's newest message, when EVERY
 * one of them is the phone app's automatic greeting/away message. Empty
 * when there are none, or when any of them was typed by a person (then a
 * human has spoken and the bot must stay out).
 */
export async function trailingAutoGreetings(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
  accountId: string,
  conversationId: string,
  check: typeof isAutomaticEcho = isAutomaticEcho,
): Promise<string[]> {
  const { data, error } = await db
    .from('messages')
    .select('sender_type, content_text, created_at')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: false })
    .limit(10)
  if (error || !Array.isArray(data)) return []
  const trailing: { text: string; at: string }[] = []
  let sawCustomer = false
  for (const row of data) {
    if (row.sender_type === 'customer') { sawCustomer = true; break }
    if (row.sender_type !== 'agent') return [] // the bot already answered
    trailing.push({ text: String(row.content_text ?? ''), at: String(row.created_at) })
  }
  if (!sawCustomer || trailing.length === 0) return []
  for (const t of trailing) {
    const auto = await check(db, accountId, { conversationId, text: t.text, sentAt: t.at }).catch(() => false)
    if (!auto) return []
  }
  return trailing.map((t) => t.text.trim())
}

/** Drop the trailing assistant turns that are these greetings. */
export function withoutTrailingGreetings(messages: ChatMessage[], greetings: string[]): ChatMessage[] {
  const set = new Set(greetings)
  const out = [...messages]
  while (out.length > 0 && out[out.length - 1].role === 'assistant' && set.has(String(out[out.length - 1].content).trim())) {
    out.pop()
  }
  return out
}

export function greetingPromptLine(greetings: string[]): string {
  if (greetings.length === 0) return ''
  return `The WhatsApp app has already sent this person its automatic greeting: "${greetings.join(' / ')}". Do not repeat it or greet them again with the same pitch; answer what they actually wrote.`
}
