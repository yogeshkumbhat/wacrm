/**
 * Let the auto-reply bot sort a contact into one of the account's own
 * tags, by ending its reply with `[[TAG <name>]]`.
 *
 * Built for a number that serves two kinds of people: MyTripLama's
 * WhatsApp gets travellers (customers) and suppliers (hotels, drivers,
 * ticketing) on the same line. The bot greets an unknown "hi", works out
 * which one it is talking to, and tags them so the team can filter.
 *
 * The model can only pick a tag the account already has, and never one
 * that controls the bot itself (`Personal`, `AI lead`) or gives access (`Team`). An account with
 * no other tags gets no tagging instruction at all, so nothing changes
 * for it.
 */
import { AI_LEAD_TAG, PERSONAL_TAG, TEAM_TAG } from './audience'

/** Set by the webhook when the first message came from a click-to-WhatsApp ad. */
export const AD_LEAD_TAG = 'Ad lead'

const TAG_PATTERN = /\[\[TAG\s+([^\]]+?)\s*\]\]/gi
const RESERVED = new Set([PERSONAL_TAG, AI_LEAD_TAG, TEAM_TAG].map((t) => t.toLowerCase()))

export function parseTagMarkers(text: string): string[] {
  return [...text.matchAll(TAG_PATTERN)].map((m) => m[1].trim()).filter(Boolean)
}

export function stripTagMarkers(text: string): string {
  return text.replace(TAG_PATTERN, '').replace(/[ \t]+\n/g, '\n').trim()
}

export interface ContactTagState {
  /** Tags the model may apply: id by lower-cased name, original name kept. */
  assignable: Map<string, { id: string; name: string }>
  /** Names of the tags this contact already carries. */
  current: string[]
}

export async function loadContactTagState(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
  accountId: string,
  contactId: string,
): Promise<ContactTagState> {
  const [{ data: tags }, { data: links }] = await Promise.all([
    db.from('tags').select('id, name').eq('account_id', accountId),
    db.from('contact_tags').select('tag_id').eq('contact_id', contactId),
  ])
  const all = (tags ?? []) as { id: string; name: string }[]
  const mine = new Set(((links ?? []) as { tag_id: string }[]).map((l) => l.tag_id))
  const assignable = new Map<string, { id: string; name: string }>()
  for (const t of all) {
    if (!RESERVED.has(t.name.toLowerCase())) assignable.set(t.name.toLowerCase(), t)
  }
  return { assignable, current: all.filter((t) => mine.has(t.id)).map((t) => t.name) }
}

/** The prompt lines for tagging, or '' when the account has nothing to tag with. */
export function tagPromptLines(state: ContactTagState): string {
  const names = [...state.assignable.values()].map((t) => t.name)
  if (names.length === 0) return ''
  const lines = [
    `Contact tags: you may tag this person with one of the business's tags by ending your message with [[TAG <name>]], for example [[TAG ${names[0]}]]. Allowed tags: ${names.join(', ')}. Only tag once you are reasonably sure; the tag is never shown to the person.`,
  ]
  lines.push(
    state.current.length > 0
      ? `This person is already tagged: ${state.current.join(', ')}.`
      : 'This person has no tags yet.',
  )
  return lines.join('\n')
}

/** Attach the named tags (only assignable ones) to the contact. Never throws. */
export async function applyTagMarkers(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
  contactId: string,
  state: ContactTagState,
  names: string[],
): Promise<string[]> {
  const applied: string[] = []
  for (const name of names) {
    const tag = state.assignable.get(name.toLowerCase())
    if (!tag || state.current.includes(tag.name)) continue
    const { error } = await db
      .from('contact_tags')
      .upsert({ contact_id: contactId, tag_id: tag.id }, { onConflict: 'contact_id,tag_id', ignoreDuplicates: true })
    if (error) console.error('[ai auto-reply] could not tag contact:', error)
    else applied.push(tag.name)
  }
  return applied
}

/** Find or create a tag by name and attach it to a contact. Never throws. */
export async function attachNamedTag(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
  args: { accountId: string; ownerUserId: string; contactId: string; name: string; color: string },
): Promise<void> {
  try {
    const find = () =>
      db.from('tags').select('id').eq('account_id', args.accountId).eq('name', args.name).maybeSingle()
    let { data: tag } = await find()
    if (!tag) {
      const created = await db
        .from('tags')
        .insert({ account_id: args.accountId, user_id: args.ownerUserId, name: args.name, color: args.color })
        .select('id')
        .single()
      tag = created.data ?? (await find()).data
    }
    if (!tag) return
    await db
      .from('contact_tags')
      .upsert({ contact_id: args.contactId, tag_id: tag.id }, { onConflict: 'contact_id,tag_id', ignoreDuplicates: true })
  } catch (err) {
    console.error(`[tags] could not attach "${args.name}":`, err)
  }
}
