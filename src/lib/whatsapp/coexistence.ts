/**
 * WhatsApp Business app coexistence — the three webhook fields Meta adds
 * when a number lives on the WhatsApp Business app AND the Cloud API at
 * once (docs/whatsapp-coexistence.md).
 *
 *   smb_message_echoes   a message the business typed IN THE PHONE APP
 *   history              the one-time backfill of past chats (≤ 6 months)
 *   smb_app_state_sync   the phone's contacts (add / remove)
 *
 * Everything here only WRITES what already happened. Nothing in this file
 * sends a message, fires an automation, runs a flow or calls the AI — a
 * backfill that replayed greetings at months of old contacts, or a bot
 * that answered a message the owner just typed, are the two failures
 * this module exists to make impossible. The one exception is handed in by
 * the route as `onEchoText`: a team command typed on the phone, live only.
 *
 * Rows reuse the existing schema (no migration — the Supabase is shared
 * with another CRM instance): an echo or a business-side history message
 * is `sender_type: 'agent'`, a customer-side one `'customer'`, and the
 * (conversation_id, message_id) unique index from migration 037 makes
 * every write idempotent against Meta's redeliveries.
 */

import { tagPersonal } from '@/lib/ai/audience'
import { placeholderText, DELETED_TEXT, type MetaMessageError } from './placeholder'

export const COEXISTENCE_FIELDS = new Set([
  'smb_message_echoes',
  'history',
  'smb_app_state_sync',
])

export function isCoexistenceField(field: string): boolean {
  return COEXISTENCE_FIELDS.has(field)
}

/** Meta's media handle. Echoes carry one; history only for the last 14 days. */
export interface CoexMedia {
  id?: string
  mime_type?: string
}

/** A message as it appears inside an echo or a history thread. */
export interface CoexMessage {
  id: string
  from: string
  to?: string
  timestamp: string
  type: string
  text?: { body: string }
  image?: CoexMedia & { caption?: string }
  video?: CoexMedia & { caption?: string }
  document?: CoexMedia & { caption?: string; filename?: string }
  audio?: CoexMedia
  sticker?: CoexMedia
  location?: { name?: string; address?: string }
  history_context?: { status?: string }
  errors?: MetaMessageError[]
  /** An edit carries the new content as a nested message, keyed by its type. */
  edit?: { original_message_id?: string; message?: Omit<CoexMessage, 'id' | 'from' | 'timestamp'> & { type: string } }
  revoke?: { original_message_id?: string }
}

export interface CoexValue {
  metadata?: { display_phone_number?: string; phone_number_id?: string }
  message_echoes?: CoexMessage[]
  history?: Array<{
    metadata?: { phase?: number; chunk_order?: number; progress?: number }
    threads?: Array<{ id: string; messages?: CoexMessage[] }>
    errors?: Array<{ code?: number; title?: string; message?: string }>
  }>
  state_sync?: Array<{
    type?: string
    action?: string
    contact?: { full_name?: string; first_name?: string; phone_number?: string }
  }>
}

/** What the handlers need from the webhook route — injected so the route
 *  keeps owning contact/conversation resolution and this stays testable. */
export interface CoexDeps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any
  accountId: string
  configOwnerUserId: string
  normalizePhone: (p: string) => string
  findOrCreateContact: (
    accountId: string,
    ownerUserId: string,
    phone: string,
    name: string,
  ) => Promise<{ contact: { id: string; name?: string | null } } | null>
  /** Injected in tests; defaults to the real `tagPersonal`. */
  tagPersonal?: (db: unknown, accountId: string, ownerUserId: string, contactId: string) => Promise<void>
  /**
   * Download a media id into the CRM's storage and return the URL to show.
   * Optional so tests and callers without a token still store the text.
   */
  fetchMedia?: (media: { id: string; mimeType?: string | null; fileName?: string | null; timestamp?: string }) => Promise<string | null>
  findOrCreateConversation: (
    accountId: string,
    ownerUserId: string,
    contactId: string,
  ) => Promise<{ conversation: { id: string } } | null>
  /** Called once per NEW text typed on the phone (never for history): the team's
   *  /itinerary command. It decides for itself whether the text concerns it. */
  onEchoText?: (args: { contactId: string; conversationId: string; messageId: string; text: string }) => Promise<void>
  /** Injected in tests; defaults to `isAutomaticEcho` against `db`. */
  isAutomaticEcho?: (args: { conversationId: string; text: string; sentAt: string }) => Promise<boolean>
}

/** How soon after the customer's message an automatic greeting/away echo lands. */
export const AUTO_ECHO_WINDOW_MS = 30_000

/**
 * Was this phone-app echo sent by the WhatsApp Business app ITSELF (its
 * greeting or away message) rather than typed by a person?
 *
 * Meta's echo payload does not say. Both of these must hold:
 *  - the same text has already gone out from the phone in ANOTHER thread
 *    of this account (a greeting is one fixed text, repeated per new chat);
 *  - it landed within AUTO_ECHO_WINDOW_MS of the customer's latest message
 *    here (the app fires in ~3 s; a person replying later stays a takeover).
 *
 * Why it matters: an echo pauses the AI on the thread. On 2026-12-12 the
 * phone's greeting paused Lama on every new ad lead, so the lead's next
 * "Hi" got silence. A person who answers with a quick reply inside 30 s
 * would also pass, and then Lama keeps answering; that is the cheaper miss.
 */
export async function isAutomaticEcho(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
  accountId: string,
  args: { conversationId: string; text: string; sentAt: string },
): Promise<boolean> {
  const text = args.text.trim()
  if (!text || text.startsWith('[')) return false
  const { data: last, error: lastErr } = await db
    .from('messages')
    .select('created_at')
    .eq('conversation_id', args.conversationId)
    .eq('sender_type', 'customer')
    .order('created_at', { ascending: false })
    .limit(1)
  if (lastErr || !last?.length) return false
  const gap = Date.parse(args.sentAt) - Date.parse(last[0].created_at)
  if (!(gap >= -5_000 && gap <= AUTO_ECHO_WINDOW_MS)) return false
  const { data: seen, error: seenErr } = await db
    .from('messages')
    .select('id, conversations!inner(account_id)')
    .eq('conversations.account_id', accountId)
    .eq('sender_type', 'agent')
    .eq('content_text', args.text)
    .neq('conversation_id', args.conversationId)
    .limit(1)
  if (seenErr) return false
  return Array.isArray(seen) && seen.length > 0
}

const ALLOWED_CONTENT_TYPES = new Set([
  'text', 'image', 'document', 'audio', 'video', 'location', 'template', 'interactive',
])

export function contentTypeOf(type: string): string {
  if (ALLOWED_CONTENT_TYPES.has(type)) return type
  if (type === 'sticker') return 'image'
  if (type === 'button') return 'interactive'
  return 'text'
}

/** Best-effort text for a message. Media bytes are not fetched for echoes
 *  or history — the caption (or a `[type]` marker) keeps the thread
 *  readable, and the phone still holds the original. */
export function textOf(m: CoexMessage): string {
  if (m.text?.body) return m.text.body
  if (m.type === 'edit' && m.edit?.message) {
    return textOf({ id: m.id, from: m.from, timestamp: m.timestamp, ...m.edit.message })
  }
  const caption = m.image?.caption ?? m.video?.caption ?? m.document?.caption
  if (caption) return caption
  if (m.document?.filename) return `[document] ${m.document.filename}`
  if (m.location) return `[location] ${m.location.name ?? m.location.address ?? ''}`.trim()
  return placeholderText(m.type, m.errors)
}

/**
 * Edits and deletes change a message that is already in the thread; they
 * are not new messages. Returns true when the change was applied (or the
 * original is not ours to change), false when the caller should store it
 * as a message after all because the original never reached the CRM.
 */
export async function applyEditOrRevoke(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
  conversationId: string,
  m: Pick<CoexMessage, 'type' | 'edit' | 'revoke'>,
): Promise<boolean> {
  const originalId = m.type === 'edit' ? m.edit?.original_message_id : m.revoke?.original_message_id
  if (!originalId) return false
  const nested = m.edit?.message
  const text = m.type === 'edit'
    ? (nested ? textOf({ id: originalId, from: '', timestamp: '0', ...nested }) : null)
    : DELETED_TEXT
  if (!text) return false
  const { data, error } = await db
    .from('messages')
    .update({ content_text: text })
    .eq('conversation_id', conversationId)
    .eq('message_id', originalId)
    .select('id')
  if (error) {
    console.error('[coexistence] edit/revoke update failed:', originalId, error)
    return false
  }
  return Array.isArray(data) && data.length > 0
}

function isoOf(ts: string): string {
  const n = parseInt(ts, 10)
  return Number.isFinite(n) ? new Date(n * 1000).toISOString() : new Date().toISOString()
}

/** Texts that stand in for content WhatsApp did not send: the raw
 *  `[type]` markers stored before placeholder.ts, and its labels. A row
 *  holding one is replaced when the real message turns up later. */
const REPLACEABLE_TEXTS = [
  '[errors]', '[media_placeholder]', '[unsupported]',
  placeholderText('errors'), placeholderText('media_placeholder'),
]

function mediaOf(m: CoexMessage): { media: CoexMedia; fileName?: string } | null {
  const media = m.image ?? m.video ?? m.document ?? m.audio ?? m.sticker
  if (!media?.id) return null
  return { media, fileName: m.document?.filename }
}

/**
 * Insert one message idempotently. Returns true on a first insert, or when
 * it filled in a row that so far held only a placeholder (history re-sent,
 * or a file Meta shared after the text).
 */
async function insertMessage(
  deps: CoexDeps,
  conversationId: string,
  m: CoexMessage,
  senderType: 'agent' | 'customer',
): Promise<boolean> {
  const found = mediaOf(m)
  let mediaUrl: string | null = null
  if (found && deps.fetchMedia) {
    try {
      mediaUrl = await deps.fetchMedia({
        id: found.media.id!, mimeType: found.media.mime_type, fileName: found.fileName, timestamp: m.timestamp,
      })
    } catch (err) {
      console.error('[coexistence] media fetch failed:', m.id, err)
    }
  }
  const content = {
    content_type: contentTypeOf(m.type),
    content_text: textOf(m),
    ...(mediaUrl ? { media_url: mediaUrl, media_type: found?.media.mime_type ?? null } : {}),
  }
  const { data, error } = await deps.db
    .from('messages')
    .upsert(
      {
        conversation_id: conversationId,
        sender_type: senderType,
        ...content,
        message_id: m.id,
        status: senderType === 'agent' ? 'sent' : 'delivered',
        created_at: isoOf(m.timestamp),
      },
      { onConflict: 'conversation_id,message_id', ignoreDuplicates: true },
    )
    .select('id')
  if (error) {
    console.error('[coexistence] message insert failed:', m.id, error)
    return false
  }
  if (Array.isArray(data) && data.length > 0) return true

  // Already stored. Overwrite only a placeholder, never real content.
  if (m.type === 'errors' || m.type === 'media_placeholder') return false
  const { data: filled, error: fillError } = await deps.db
    .from('messages')
    .update(content)
    .eq('conversation_id', conversationId)
    .eq('message_id', m.id)
    .in('content_text', REPLACEABLE_TEXTS)
    .select('id')
  if (fillError) {
    console.error('[coexistence] placeholder fill failed:', m.id, fillError)
    return false
  }
  return Array.isArray(filled) && filled.length > 0
}

async function resolveThread(deps: CoexDeps, customerPhone: string, name = '') {
  const phone = deps.normalizePhone(customerPhone)
  const c = await deps.findOrCreateContact(deps.accountId, deps.configOwnerUserId, phone, name)
  if (!c) return null
  const conv = await deps.findOrCreateConversation(deps.accountId, deps.configOwnerUserId, c.contact.id)
  if (!conv) return null
  return { contactId: c.contact.id, conversationId: conv.conversation.id }
}

/**
 * The owner typed a message in the WhatsApp Business app. Store it in the
 * thread as an agent message and PAUSE the AI on that conversation: a
 * person has taken the chat, and a bot answering over them is the worst
 * thing this integration could do. The inbox's existing toggle resumes it.
 */
export async function handleMessageEchoes(deps: CoexDeps, value: CoexValue): Promise<number> {
  let stored = 0
  for (const m of value.message_echoes ?? []) {
    if (!m.to) continue
    const t = await resolveThread(deps, m.to)
    if (!t) continue
    if ((m.type === 'edit' || m.type === 'revoke') && (await applyEditOrRevoke(deps.db, t.conversationId, m))) continue
    const first = await insertMessage(deps, t.conversationId, m, 'agent')
    if (!first) continue
    stored++
    const sentAt = isoOf(m.timestamp)
    const check = deps.isAutomaticEcho ?? ((x) => isAutomaticEcho(deps.db, deps.accountId, x))
    const automatic = await check({ conversationId: t.conversationId, text: textOf(m), sentAt }).catch(() => false)
    if (automatic) console.info(`[coexistence] phone greeting/away echo in ${t.conversationId}: AI stays on`)
    await deps.db
      .from('conversations')
      .update({
        ...(automatic ? {} : { ai_autoreply_disabled: true }),
        last_message_text: textOf(m),
        last_message_at: sentAt,
        updated_at: new Date().toISOString(),
      })
      .eq('id', t.conversationId)
    if (deps.onEchoText && m.type === 'text' && m.text?.body) {
      await deps.onEchoText({ ...t, messageId: m.id, text: m.text.body }).catch((err) =>
        console.error('[coexistence] phone command failed:', err),
      )
    }
  }
  return stored
}

/**
 * One chunk of the one-time history backfill. A thread's `id` is the
 * customer's number; a message is the business's when `from` is the
 * business number. Never bumps unread, never fires anything.
 */
export async function handleHistory(
  deps: CoexDeps,
  value: CoexValue,
  businessPhone: string,
): Promise<number> {
  const biz = deps.normalizePhone(businessPhone || value.metadata?.display_phone_number || '')
  let stored = 0
  for (const chunk of value.history ?? []) {
    if (chunk.errors?.length) {
      // e.g. the owner declined to share history at sign-up.
      console.warn('[coexistence] history chunk carried errors:', JSON.stringify(chunk.errors))
      continue
    }
    for (const thread of chunk.threads ?? []) {
      const t = await resolveThread(deps, thread.id)
      if (!t) continue
      // Someone the owner already chatted with is the owner's, not the bot's.
      await (deps.tagPersonal ?? tagPersonal)(deps.db, deps.accountId, deps.configOwnerUserId, t.contactId)
      let latest: CoexMessage | null = null
      for (const m of thread.messages ?? []) {
        if ((m.type === 'edit' || m.type === 'revoke') && (await applyEditOrRevoke(deps.db, t.conversationId, m))) continue
        const fromBiz = biz !== '' && deps.normalizePhone(m.from || '') === biz
        if (await insertMessage(deps, t.conversationId, m, fromBiz ? 'agent' : 'customer')) stored++
        if (!latest || parseInt(m.timestamp, 10) > parseInt(latest.timestamp, 10)) latest = m
      }
      if (latest) {
        // Only move the summary forward — a history chunk arriving after a
        // live message must not make the thread look older than it is.
        await deps.db
          .from('conversations')
          .update({ last_message_text: textOf(latest), last_message_at: isoOf(latest.timestamp) })
          .eq('id', t.conversationId)
          .or(`last_message_at.is.null,last_message_at.lt.${isoOf(latest.timestamp)}`)
      }
    }
  }
  return stored
}

/** The phone's address book. Adds become contacts; removals are ignored —
 *  deleting a CRM contact (and its history) because it left a phone's
 *  address book would destroy data the owner never asked to lose. */
export async function handleStateSync(deps: CoexDeps, value: CoexValue): Promise<number> {
  let added = 0
  for (const s of value.state_sync ?? []) {
    if (s.type !== 'contact' || s.action !== 'add' || !s.contact?.phone_number) continue
    const phone = deps.normalizePhone(s.contact.phone_number)
    const name = s.contact.full_name || s.contact.first_name || ''
    const c = await deps.findOrCreateContact(deps.accountId, deps.configOwnerUserId, phone, name)
    if (c) {
      added++
      await (deps.tagPersonal ?? tagPersonal)(deps.db, deps.accountId, deps.configOwnerUserId, c.contact.id)
    }
  }
  return added
}

export async function handleCoexistenceChange(
  field: string,
  deps: CoexDeps,
  value: CoexValue,
): Promise<number> {
  switch (field) {
    case 'smb_message_echoes':
      return handleMessageEchoes(deps, value)
    case 'history':
      return handleHistory(deps, value, value.metadata?.display_phone_number ?? '')
    case 'smb_app_state_sync':
      return handleStateSync(deps, value)
    default:
      return 0
  }
}
