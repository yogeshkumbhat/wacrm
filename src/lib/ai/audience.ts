/**
 * Who the AI auto-reply may answer, on a number shared with the WhatsApp
 * Business app (coexistence).
 *
 * A coexistence number brings the owner's whole phone with it — family,
 * friends, past chats. A sales bot that answered all of them would pitch
 * the product to the owner's relatives. So once an account has a
 * `Personal` tag (the coexistence contact/history sync creates it), the
 * bot answers only:
 *
 *   1. anyone tagged `AI lead`  — always (testers, or a person the owner
 *      hands to the bot on purpose);
 *   2. never anyone tagged `Personal`;
 *   3. otherwise only contacts created AFTER the AI was configured —
 *      i.e. people who reached the number for the first time since, such
 *      as ad leads. Everyone already in the CRM before that is treated as
 *      personal, which also covers the phone contacts imported before
 *      this rule existed.
 *
 * An account with no `Personal` tag (no coexistence) keeps the original
 * behaviour: the bot may answer anyone.
 */
export const PERSONAL_TAG = 'Personal'
export const AI_LEAD_TAG = 'AI lead'
/** Our own people: may use /itinerary (./itinerary.ts). Set by hand in the CRM, never by the model. */
export const TEAM_TAG = 'Team'

export type AudienceDecision =
  | { allowed: true; reason: 'no_gate' | 'ai_lead' | 'new_contact' }
  | { allowed: false; reason: 'personal' | 'known_before_ai' | 'lookup_failed' }

export async function aiAudienceDecision(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
  accountId: string,
  contactId: string,
  aiConfiguredAt: string | null,
): Promise<AudienceDecision> {
  const { data: tags, error: tagErr } = await db
    .from('tags')
    .select('id, name')
    .eq('account_id', accountId)
    .in('name', [PERSONAL_TAG, AI_LEAD_TAG])
  if (tagErr) return { allowed: false, reason: 'lookup_failed' }

  const byName = new Map<string, string>(
    (tags ?? []).map((t: { id: string; name: string }) => [t.name, t.id]),
  )
  const personalId = byName.get(PERSONAL_TAG)
  if (!personalId) return { allowed: true, reason: 'no_gate' }

  const { data: links, error: linkErr } = await db
    .from('contact_tags')
    .select('tag_id')
    .eq('contact_id', contactId)
  if (linkErr) return { allowed: false, reason: 'lookup_failed' }
  const tagIds = new Set((links ?? []).map((l: { tag_id: string }) => l.tag_id))

  const leadId = byName.get(AI_LEAD_TAG)
  if (leadId && tagIds.has(leadId)) return { allowed: true, reason: 'ai_lead' }
  if (tagIds.has(personalId)) return { allowed: false, reason: 'personal' }

  const { data: contact, error: cErr } = await db
    .from('contacts')
    .select('created_at')
    .eq('id', contactId)
    .maybeSingle()
  if (cErr || !contact) return { allowed: false, reason: 'lookup_failed' }
  if (!aiConfiguredAt || !contact.created_at) return { allowed: false, reason: 'known_before_ai' }
  return new Date(contact.created_at) > new Date(aiConfiguredAt)
    ? { allowed: true, reason: 'new_contact' }
    : { allowed: false, reason: 'known_before_ai' }
}

/** Find or create the `Personal` tag for an account and attach it to a
 *  contact. Used by the coexistence sync so phone contacts and past-chat
 *  partners are kept away from the bot from the moment they arrive. */
export async function tagPersonal(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
  accountId: string,
  ownerUserId: string,
  contactId: string,
): Promise<void> {
  let { data: tag } = await db
    .from('tags')
    .select('id')
    .eq('account_id', accountId)
    .eq('name', PERSONAL_TAG)
    .maybeSingle()
  if (!tag) {
    const created = await db
      .from('tags')
      .insert({ account_id: accountId, user_id: ownerUserId, name: PERSONAL_TAG, color: '#64748b' })
      .select('id')
      .single()
    tag = created.data
    if (!tag) {
      // Lost a race with a concurrent chunk — read the winner.
      const again = await db
        .from('tags')
        .select('id')
        .eq('account_id', accountId)
        .eq('name', PERSONAL_TAG)
        .maybeSingle()
      tag = again.data
    }
  }
  if (!tag) return
  await db
    .from('contact_tags')
    .upsert({ contact_id: contactId, tag_id: tag.id }, { onConflict: 'contact_id,tag_id', ignoreDuplicates: true })
}
