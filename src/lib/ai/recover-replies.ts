/**
 * Replies lost to a restart.
 *
 * The auto-reply runs inside the request that received the customer's
 * message. If the server restarts mid-reply (a deploy, or pm2's memory
 * limit), the reply is gone and the customer meets silence: on 2026-12-09
 * a MyTripLama lead's Sri Lanka question got a reply written by the model
 * and then lost to a restart in the same second.
 *
 * On boot (src/instrumentation.ts) we look for chats whose newest message
 * is a customer's, a few minutes old, with the bot still on and nobody
 * assigned, and hand each back to the normal dispatcher. Its own gates
 * (account config, audience, reply cap, "newest is the customer's")
 * decide whether to answer, exactly as for a fresh message.
 */
import { dispatchInboundToAiReply } from './auto-reply'
import { supabaseAdmin } from './admin-client'

/** Younger than this, the normal webhook dispatch may still be working on it. */
export const RECOVER_MIN_AGE_MS = 2 * 60_000
/** Older than this, a late reply would be odder than none; a person picks it up. */
export const RECOVER_MAX_AGE_MS = 30 * 60_000

export function replyLost(newest: { sender: string; at: Date } | null, now: Date): boolean {
  if (!newest || newest.sender !== 'customer') return false
  const age = now.getTime() - newest.at.getTime()
  return age >= RECOVER_MIN_AGE_MS && age <= RECOVER_MAX_AGE_MS
}

export async function recoverLostReplies(now: Date = new Date()): Promise<number> {
  const db = supabaseAdmin()
  const { data: convs } = await db
    .from('conversations')
    .select('id, account_id, contact_id')
    .eq('ai_autoreply_disabled', false)
    .is('assigned_agent_id', null)
    .gte('last_message_at', new Date(now.getTime() - RECOVER_MAX_AGE_MS).toISOString())
    .lte('last_message_at', new Date(now.getTime() - RECOVER_MIN_AGE_MS).toISOString())
    .limit(50)
  let sent = 0
  const owners = new Map<string, string | null>()
  for (const c of convs ?? []) {
    const { data: last } = await db
      .from('messages')
      .select('sender_type, created_at')
      .eq('conversation_id', c.id)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    const newest = last ? { sender: String(last.sender_type), at: new Date(last.created_at as string) } : null
    if (!replyLost(newest, now) || !c.contact_id) continue
    if (!owners.has(c.account_id)) {
      const { data: wa } = await db.from('whatsapp_config').select('user_id').eq('account_id', c.account_id).maybeSingle()
      owners.set(c.account_id, wa?.user_id ?? null)
    }
    const owner = owners.get(c.account_id)
    if (!owner) continue
    console.info(`[ai recover] answering ${c.id}, its reply was lost to a restart`)
    await dispatchInboundToAiReply({ accountId: c.account_id, conversationId: c.id, contactId: c.contact_id, configOwnerUserId: owner })
    sent++
  }
  return sent
}
