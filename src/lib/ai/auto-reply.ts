import { supabaseAdmin } from './admin-client'
import { loadAiConfig } from './config'
import { buildConversationContext } from './context'
import { retrieveKnowledge } from './knowledge'
import { customerFacts, loadPlaceKnowledge } from './itinerary-plan'
import { REPLY_FORMAT_PROMPT } from './plain-text'
import { generateReply } from './generate'
import { buildSystemPrompt } from './defaults'
import { buildHandoffSummary, holdingReplyDue, HOLDING_REPLY } from './handoff'
import { logAiUsage } from './usage'
import { latestUserMessage } from './query'
import { greetingPromptLine, trailingAutoGreetings, withoutTrailingGreetings } from './greeting'
import { engineSendMedia, engineSendText, engineShowTyping } from '@/lib/flows/meta-send'
import { BUBBLES_PROMPT, joinBubbles, splitBubbles, typingPauseMs } from './bubbles'
import { asksForMediaAgain, dropRepeatedMedia, sentMediaUrls, stripMediaNotes } from './repeat-media'
import { extractDocuments, planReplySends } from './documents'
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'
import { aiAudienceDecision } from './audience'
import {
  applyTagMarkers,
  loadContactTagState,
  parseTagMarkers,
  stripTagMarkers,
  tagPromptLines,
} from './contact-tags'
import {
  PAYLINK_PROMPT,
  confirmBeforeLink,
  needsPerson,
  parsePayLink,
  tripYearLine,
  payLinkEnabledFor,
  payLinkMessage,
  requestPayLink,
  stripPayLink,
  PAYLINK_FALLBACK_TEXT,
} from './payment-link'
import { businessDisplayNumber, capReachedMessage } from './reply-cap'
import {
  bookDemo,
  bookingEnabledFor,
  cancelDemo,
  demoStatusLine,
  findUpcomingDemo,
  nowLineForPrompt,
  parseBooking,
  parseCancel,
  stripBooking,
} from './demo-booking'

interface DispatchArgs {
  /** Tenancy key — drives config, contact, and whatsapp_config lookups. */
  accountId: string
  conversationId: string
  contactId: string
  /** The account's WhatsApp config owner, used for the outbound send's
   *  audit columns (mirrors how the flow runner passes it through). */
  configOwnerUserId: string
  /** WhatsApp id of the inbound that triggered this dispatch. When set,
   *  the bot waits a moment and answers only if this is still the
   *  newest customer message — people send "Am a photographer" and
   *  "Looking into your platform" ten seconds apart, and two separate
   *  replies read like a bot. The dispatch for the LAST message answers
   *  them all. */
  inboundMessageId?: string
  /** Test seam; defaults to AI_REPLY_DEBOUNCE_MS or 5 s. */
  debounceMs?: number
  /** Test seam: the pause before a follow-up message of a split reply. */
  bubblePauseMs?: (next: string) => number
}

// The founder's rule (2026-12-17): reply after 5 s of quiet; every new
// message restarts the 5 s (each inbound's dispatch waits, and stands down
// when a newer customer message exists), so the last dispatch answers the
// whole burst together, like a person who waits for you to finish typing.
const DEFAULT_DEBOUNCE_MS = 5_000

function debounceMs(override?: number): number {
  if (override !== undefined) return override
  const raw = Number(process.env.AI_REPLY_DEBOUNCE_MS)
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_DEBOUNCE_MS
}

/** True when a newer customer message has landed since `inboundMessageId`. */
async function supersededBy(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
  conversationId: string,
  inboundMessageId: string,
): Promise<boolean> {
  const { data } = await db
    .from('messages')
    .select('message_id')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .order('created_at', { ascending: false })
    .limit(1)
  const latest = Array.isArray(data) && data[0]?.message_id
  return Boolean(latest) && latest !== inboundMessageId
}

/**
 * AI auto-reply for a freshly-arrived inbound message.
 *
 * Invoked from the WhatsApp webhook's `after()` block, only when no
 * deterministic flow consumed the message (flows win). Mirrors the flow
 * runner's contract: it owns its try/catch and NEVER throws — a failing
 * or slow LLM call must not affect the webhook's 200 to Meta.
 *
 * Eligibility gates (any → silent no-op):
 *   - AI off / auto-reply disabled for the account
 *   - a human agent is assigned (they own the thread)
 *   - auto-reply was disabled for this conversation (prior handoff)
 *   - the per-conversation reply cap is reached
 *   - there's nothing to reply to
 *
 * The 24h WhatsApp session window is inherently open here — we're
 * reacting to a customer message that just landed — so no separate
 * window check is needed.
 */
export async function dispatchInboundToAiReply(
  args: DispatchArgs,
): Promise<void> {
  const { accountId, conversationId, contactId, configOwnerUserId } = args

  try {
    const db = supabaseAdmin()

    if (args.inboundMessageId) {
      const wait = debounceMs(args.debounceMs)
      if (wait > 0) await new Promise((r) => setTimeout(r, wait))
      if (await supersededBy(db, conversationId, args.inboundMessageId)) return
    }

    const config = await loadAiConfig(db, accountId)
    if (!config || !config.autoReplyEnabled) return

    // Deterministic, user-configured responders win over the LLM — the
    // caller already excludes messages a Flow consumed. Message-level
    // automations (`new_message_received` / `keyword_match`) are
    // dispatched independently for this same inbound and may send their
    // own reply, so if the account has any active one we stand down to
    // avoid double-texting the customer. (Relationship triggers like
    // `first_inbound_message` don't count — they're not per-message
    // auto-responders.)
    const { data: autoResponders } = await db
      .from('automations')
      .select('id')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .in('trigger_type', ['new_message_received', 'keyword_match'])
      .limit(1)
    if (autoResponders && autoResponders.length > 0) return

    const { data: conv, error: convErr } = await db
      .from('conversations')
      .select('assigned_agent_id, ai_autoreply_disabled, ai_reply_count, ai_handoff_summary')
      .eq('id', conversationId)
      .maybeSingle()
    if (convErr || !conv) return
    if (conv.assigned_agent_id) return // a human owns this thread
    if (conv.ai_autoreply_disabled) {
      // Handed off / turned off here. If the AI handed it off and nobody from
      // the team has answered yet, a customer writing again gets a short
      // holding line instead of silence (see holdingReplyDue).
      const { data: rows } = await db
        .from('messages')
        .select('sender_type, content_text, created_at')
        .eq('conversation_id', conversationId)
        .order('created_at', { ascending: false })
        .limit(30)
      const recent = (rows ?? []).map((r) => ({
        sender: String(r.sender_type),
        text: String(r.content_text ?? ''),
        at: new Date(r.created_at as string),
      }))
      if (holdingReplyDue({ handoffSummary: conv.ai_handoff_summary ?? null, recent, now: new Date() })) {
        await engineSendText({ accountId, userId: configOwnerUserId, conversationId, contactId, text: HOLDING_REPLY, aiGenerated: true })
      }
      return
    }

    // On a coexistence number, never answer the owner's own people
    // (family, friends, past chats) — only leads. See ./audience.ts.
    const audience = await aiAudienceDecision(db, accountId, contactId, config.configuredAt ?? null)
    if (!audience.allowed) {
      console.info(`[ai auto-reply] skipped contact ${contactId}: ${audience.reason}`)
      return
    }
    // Cheap early-out; the authoritative cap check is the atomic claim
    // below (this read can race a concurrent inbound).
    if (conv.ai_reply_count >= config.autoReplyMaxPerConversation) {
      // Out of replies: close the conversation gracefully instead of
      // going silent, then pause the bot here so it says this once.
      const number = await businessDisplayNumber(db, accountId)
      await db
        .from('conversations')
        .update({
          ai_autoreply_disabled: true,
          ai_handoff_summary: `🤖 AI agent reached its ${config.autoReplyMaxPerConversation}-reply limit and asked the customer to call.`,
        })
        .eq('id', conversationId)
      await engineSendText({
        accountId,
        userId: configOwnerUserId,
        conversationId,
        contactId,
        text: capReachedMessage(number),
        aiGenerated: true,
      })
      return
    }

    let messages = await buildConversationContext(db, conversationId)
    if (messages.length === 0) return
    // The phone app's own greeting lands ~3 s after the customer's message,
    // inside the debounce wait, so it can be the newest row. It is not a
    // reply from us: drop it and answer the person (see ./greeting.ts).
    let greetings: string[] = []
    if (messages[messages.length - 1].role === 'assistant') {
      greetings = await trailingAutoGreetings(db, accountId, conversationId)
      if (greetings.length > 0) messages = withoutTrailingGreetings(messages, greetings)
    }
    // The newest inbound was dropped as an automatic business reply, so
    // the person hasn't actually said anything new — stay quiet.
    if (messages.length === 0 || messages[messages.length - 1].role !== 'user') return

    // Per-thread throttle on GENERATIONS, not sends: a draft dropped
    // because the customer kept typing claims no reply slot, so without
    // this one sender timing messages just past the 5 s window could run
    // the model on every message. A person needs at most a few a minute.
    // Checked BEFORE the account bucket, so a throttled thread never
    // spends the shared allowance other customers' replies need.
    const convLimit = checkRateLimit(
      `ai-autoreply-conv:${conversationId}`,
      RATE_LIMITS.aiAutoReplyConversation,
    )
    if (!convLimit.success) {
      console.warn(`[ai auto-reply] conversation ${conversationId} hit the generation limit — skipping.`)
      return
    }

    // Account-wide throttle on the shared BYO key. The per-conversation
    // cap bounds one thread; this bounds a burst across many threads (a
    // marketing blast landing 200 replies at once) so we never run the
    // owner's key past the provider's rate limit. Over the limit → skip
    // the auto-reply; the inbound still sits in the inbox for a human.
    const acctLimit = checkRateLimit(
      `ai-autoreply:${accountId}`,
      RATE_LIMITS.aiAutoReplyAccount,
    )
    if (!acctLimit.success) {
      console.warn(
        `[ai auto-reply] account ${accountId} hit the per-account rate limit — skipping this inbound.`,
      )
      return
    }
    // Ground the reply in the account's knowledge base (best-effort).
    // A chat about a place we have a knowledge base for gets all of its facts.
    const facts = await loadPlaceKnowledge(db, accountId)
      .then((all) => customerFacts(all, messages.map((m) => m.content).join('\n')))
      .catch((err) => {
        console.error('[ai auto-reply] place knowledge not loaded:', err)
        return ''
      })
    const knowledge = facts ? [] : await retrieveKnowledge(
      db,
      accountId,
      config,
      latestUserMessage(messages),
    )

    const canBook = await bookingEnabledFor(db, accountId)
    // Who the calendar knows this customer as, and what they have booked,
    // so the model never claims a booking (or a cancellation) it can't see.
    let contact: { name: string | null; phone: string | null } | null = null
    let demoLine = ''
    if (canBook) {
      const { data } = await db.from('contacts').select('name, phone').eq('id', contactId).maybeSingle()
      contact = data ?? null
      const upcoming = contact?.phone ? await findUpcomingDemo(contact.phone) : 'unavailable'
      if (upcoming !== 'unavailable') demoLine = demoStatusLine(upcoming)
    }
    // Customer / vendor (or whatever tags the account keeps): the model
    // may sort the person into one. Best-effort, never blocks a reply.
    const tagState = await loadContactTagState(db, accountId, contactId).catch(() => null)
    const canPay = payLinkEnabledFor(accountId)
    const systemPrompt = [
      buildSystemPrompt({
        userPrompt: [config.systemPrompt, facts].filter(Boolean).join('\n\n'),
        mode: 'auto_reply',
        knowledge,
      }),
      // The model has no clock; "tomorrow 5pm" needs one.
      nowLineForPrompt(),
      greetingPromptLine(greetings),
      canBook
        ? 'Demo booking is automatic: once the customer agrees a specific day and time for a demo call, end your message with [[BOOK YYYY-MM-DD HH:MM]] in India time (24-hour), e.g. [[BOOK 2026-12-04 17:00]]. Demos last 30 minutes, any day, starting between 09:00 and 17:30 IST; when you ask for a time, say "between 9 am and 5:30 pm". The system checks the calendar and sends the Google Meet link itself, so do not invent a link or confirm the booking yourself.'
        : '',
      demoLine,
      tagState ? tagPromptLines(tagState) : '',
      canPay ? `${tripYearLine()}\n${PAYLINK_PROMPT}` : '',
      BUBBLES_PROMPT,
      facts ? REPLY_FORMAT_PROMPT : '',
    ]
      .filter(Boolean)
      .join('\n\n')

    // Blue ticks + "typing…" while the model writes (best-effort).
    if (args.inboundMessageId) {
      void engineShowTyping({ accountId, messageId: args.inboundMessageId })
    }

    const generated = await generateReply({
      config,
      systemPrompt,
      messages,
    })
    const { ignore, usage } = generated
    let { text, handoff } = generated

    const tagNames = text ? parseTagMarkers(text) : []
    if (tagNames.length > 0) {
      text = stripTagMarkers(text)
      if (tagState) {
        const applied = await applyTagMarkers(db, contactId, tagState, tagNames)
        if (applied.length > 0) console.info(`[ai auto-reply] tagged ${contactId}: ${applied.join(', ')}`)
      }
    }

    // Record token spend on the account's BYO key. Fire-and-forget so it
    // never adds latency to the customer-facing send: `logAiUsage`
    // swallows its own errors, so the floating promise can't reject.
    // Logged regardless of handoff — the provider call happened either
    // way.
    void logAiUsage(db, {
      accountId,
      conversationId,
      mode: 'auto_reply',
      provider: generated.provider ?? config.provider,
      model: generated.model ?? config.model,
      usage,
    })

    // They kept typing while the model wrote: drop this draft. The newer
    // message's own dispatch (already waiting its 5 s) answers everything,
    // so the customer gets one reply to the whole burst, not two.
    if (args.inboundMessageId && (await supersededBy(db, conversationId, args.inboundMessageId))) {
      console.info(`[ai auto-reply] newer message arrived while writing in ${conversationId}; deferring`)
      return
    }

    // Payment link: the customer agreed to book. The business's site opens the
    // booking and a Razorpay link for the advance; we send it with the reply.
    // Another account's model emitting the marker is stripped, never acted on.
    const payReq = text ? parsePayLink(text) : null
    const confirm = canPay && payReq ? confirmBeforeLink(payReq, messages) : null
    if (text && text.includes('[[PAYLINK')) text = stripPayLink(text)
    if (confirm) {
      text = confirm
    } else if (canPay && payReq) {
      try {
        const why = needsPerson(payReq)
        if (why) throw new Error(why)
        const { data: who } = await db.from('contacts').select('phone').eq('id', contactId).maybeSingle()
        const link = await requestPayLink(payReq, { phone: who?.phone ?? '', conversationId })
        await engineSendText({
          accountId,
          userId: configOwnerUserId,
          conversationId,
          contactId,
          text: [joinBubbles(text), payLinkMessage(link, payReq.start)].filter(Boolean).join('\n\n'),
          aiGenerated: true,
        })
        await db
          .from('conversations')
          .update({
            ai_handoff_summary: `💳 Payment link sent by the AI agent: ${link.bookingCode}, Rs ${link.amountInr} advance of Rs ${link.totalInr}.`,
          })
          .eq('id', conversationId)
        return
      } catch (err) {
        console.error('[ai auto-reply] payment link failed:', err)
        // The model's text promises a link "below" that is not coming: never send it.
        // Same rule when the site says the trip needs a person (children, unusual length).
        text = PAYLINK_FALLBACK_TEXT
        handoff = true
      }
    }

    // Demo cancel: the model asked the server to cancel this customer's demo.
    if (canBook && text && parseCancel(text)) {
      const outcome = await cancelDemo(contact?.phone ?? '')
      if (outcome.kind !== 'unavailable') {
        await engineSendText({
          accountId,
          userId: configOwnerUserId,
          conversationId,
          contactId,
          text: outcome.message,
          aiGenerated: true,
        })
        if (outcome.kind === 'cancelled') {
          await db
            .from('conversations')
            .update({ ai_handoff_summary: `❌ Demo cancelled by the AI agent: ${outcome.message}` })
            .eq('id', conversationId)
        }
        return
      }
      text = stripBooking(text) || 'Let me sort that out with the team and get back to you shortly.'
      handoff = true
    }

    // Demo booking: the model asked the server to book a slot.
    // Another account's model emitting the marker is stripped, never acted on.
    const booking = canBook && text ? parseBooking(text) : null
    if (booking) {
      const outcome = await bookDemo(booking, {
        name: contact?.name ?? null,
        phone: contact?.phone ?? '',
      })
      if (outcome.kind !== 'unavailable') {
        await engineSendText({
          accountId,
          userId: configOwnerUserId,
          conversationId,
          contactId,
          text: outcome.message,
          aiGenerated: true,
        })
        if (outcome.kind === 'booked') {
          await db
            .from('conversations')
            .update({ ai_handoff_summary: `📅 Demo booked by the AI agent: ${outcome.message}` })
            .eq('id', conversationId)
        }
        return
      }
      // Calendar unavailable: fall through to a human handoff with the
      // model's own words (minus the booking marker) as the holding line.
      text = stripBooking(text) || 'Let me confirm that time with the team and get back to you shortly.'
      handoff = true
    }

    if (ignore) {
      console.info(`[ai auto-reply] ignored an automatic reply in ${conversationId}`)
      return
    }

    if (handoff || !text) {
      // The model can't (or shouldn't) answer — stop auto-replying on
      // this thread and hand it to a human. We (a) pause the bot here
      // (sticky until re-enabled), (b) route the conversation to the
      // configured handoff agent — null leaves it in the shared queue —
      // and (c) leave a short internal note so whoever picks it up has
      // context. Assigning fires the `on_conversation_assigned` trigger,
      // which notifies the agent.
      const summary = buildHandoffSummary({
        messages,
        replyCount: conv.ai_reply_count ?? 0,
      })
      const update: Record<string, unknown> = {
        ai_autoreply_disabled: true,
        ai_handoff_summary: summary,
      }
      // Only set the assignee when a target is configured AND the thread
      // isn't already owned — never stomp an existing human assignment.
      if (config.handoffAgentId && !conv.assigned_agent_id) {
        update.assigned_agent_id = config.handoffAgentId
      }
      await db.from('conversations').update(update).eq('id', conversationId)
      // A handoff must not look like being ignored: if the model wrote a
      // short holding line alongside the sentinel ("let me check with the
      // team"), send it before going quiet.
      if (handoff && text) {
        await engineSendText({
          accountId,
          userId: configOwnerUserId,
          conversationId,
          contactId,
          text: joinBubbles(text),
          aiGenerated: true,
        })
      }
      return
    }

    // Atomically claim a reply slot: the cap check + increment happen in
    // one UPDATE, so concurrent inbounds can never overshoot the cap. If
    // another inbound just took the last slot, `claimed` is false and we
    // skip the send. (We consume a slot slightly before the send lands —
    // fail-safe: under-reply rather than over-reply.)
    const { data: claimed, error: claimErr } = await db.rpc(
      'claim_ai_reply_slot',
      {
        conversation_id: conversationId,
        max_replies: config.autoReplyMaxPerConversation,
      },
    )
    if (claimErr) {
      // A real error here (vs. losing the cap race) is almost always a
      // deploy issue — e.g. `claim_ai_reply_slot` not EXECUTE-able by the
      // service role, or the migration not applied. Log it loudly: a
      // silent return makes "auto-reply never fires" undiagnosable.
      console.error('[ai auto-reply] claim_ai_reply_slot failed:', claimErr)
      return
    }
    if (claimed !== true) return // lost the per-conversation cap race

    // One reply may be one to three WhatsApp messages ([[NEXT]] splits),
    // sent with a typing pause between them. If the customer writes while
    // we are mid-way, the rest is dropped: their new message is answered
    // by its own dispatch, with what we already sent in context.
    const bubbles = splitBubbles(stripBooking(text))
    // One video per chat, unless they ask for it again. If the lookup fails the
    // reply still goes: a repeat is better than silence.
    const alreadySent: Set<string> = asksForMediaAgain(latestUserMessage(messages))
      ? new Set()
      : await sentMediaUrls(db, conversationId).catch((err) => {
          console.error('[ai auto-reply] sent-media lookup failed:', err)
          return new Set<string>()
        })
    const pause = args.bubblePauseMs ?? typingPauseMs
    for (let i = 0; i < bubbles.length; i += 1) {
      if (i > 0) {
        if (args.inboundMessageId) {
          if (await supersededBy(db, conversationId, args.inboundMessageId)) return
          void engineShowTyping({ accountId, messageId: args.inboundMessageId })
        }
        const wait = pause(bubbles[i])
        if (wait > 0) await new Promise((r) => setTimeout(r, wait))
      }
      await sendOneBubble(bubbles[i])
    }
    return

    async function sendOneBubble(part: string) {
    // Belt and braces: no control marker ever reaches a customer.
    const clean = stripMediaNotes(part.replace(/\[\[[A-Z]+[^\]]*\]\]/g, '')).trim()
    if (!clean) return
    // Proposal PDFs go as WhatsApp documents (a file card) and tutorial videos as
    // WhatsApp videos (an inline player), after the text.
    const found = extractDocuments(clean)
    const { body, documents } = dropRepeatedMedia(found.text, found.documents, alreadySent)
    for (const d of documents) alreadySent.add(d.url)
    // One bubble when one attachment can carry the text (planReplySends).
    for (const send of planReplySends(body, documents)) {
      if (send.type === 'text') {
        await engineSendText({ accountId, userId: configOwnerUserId, conversationId, contactId, text: send.text, aiGenerated: true })
        continue
      }
      const doc = send.doc
      try {
        await engineSendMedia({
          accountId, userId: configOwnerUserId, conversationId, contactId,
          kind: doc.kind, link: doc.url,
          // WhatsApp shows a filename only on documents; a video carries its caption.
          filename: doc.kind === 'document' ? doc.filename : undefined,
          caption: doc.caption || undefined,
        })
      } catch (err) {
        console.error(`[ai auto-reply] ${doc.kind} send failed, sending the link:`, err)
        await engineSendText({
          accountId, userId: configOwnerUserId, conversationId, contactId,
          text: doc.caption ? `${doc.caption}\n\n${doc.url}` : doc.url, aiGenerated: true,
        })
      }
    }
    }
  } catch (err) {
    console.error('[ai auto-reply] dispatch failed:', err)
  }
}
