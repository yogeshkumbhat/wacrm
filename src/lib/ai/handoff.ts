import type { ChatMessage } from './types'

/** Longest the quoted customer message runs before we ellipsize it —
 *  keeps the internal note to a glanceable one-liner. */
const MAX_QUOTE_LEN = 160

/**
 * Build the short internal note the auto-reply bot leaves on a
 * conversation when it hands off to a human. Deterministic — composed
 * from context we already have (no extra LLM call / token spend), so it
 * can't fail or add latency to the handoff.
 *
 * Reads as, e.g.:
 *   "🤖 AI agent handed off after 2 replies. Last customer message:
 *    “can I speak to a manager about my refund?”"
 *
 * `replyCount` is the bot's auto-reply tally for the thread (0 when it
 * bailed on the very first inbound without answering).
 */
export function buildHandoffSummary(args: {
  messages: ChatMessage[]
  replyCount: number
}): string {
  const { messages, replyCount } = args

  const lastCustomer = [...messages]
    .reverse()
    .find((m) => m.role === 'user' && m.content.trim())

  const replies =
    replyCount === 0
      ? 'without replying'
      : `after ${replyCount} ${replyCount === 1 ? 'reply' : 'replies'}`

  const base = `🤖 AI agent handed off ${replies}.`

  if (!lastCustomer) return base

  const quote = truncate(lastCustomer.content.trim(), MAX_QUOTE_LEN)
  return `${base} Last customer message: “${quote}”`
}

function truncate(text: string, max: number): string {
  const collapsed = text.replace(/\s+/g, ' ')
  if (collapsed.length <= max) return collapsed
  return `${collapsed.slice(0, max - 1).trimEnd()}…`
}

/**
 * Sent when a customer writes again after the bot handed the chat to the
 * team and nobody from the team has replied yet. Without it the customer
 * meets silence: on 2026-12-09 a MyTripLama lead was handed off for a
 * Bhutan quote, asked "How long will it take", and got no answer.
 */
export const HOLDING_REPLY =
  'Thank you for your patience! 😊 Our team has your details and is working on it, and they will reply right here as soon as possible.'

/** Least time between two holding replies in one chat, so "hello?" x5 gets one answer, not five. */
export const HOLDING_REPLY_GAP_MS = 3 * 3600_000

/**
 * Should the bot send HOLDING_REPLY? Only for a chat the AI itself handed off
 * (not one a person paused, nor one that hit the reply cap), only while no
 * person from the team has written since, and at most once per gap.
 * `recent` is the chat newest first; sender is 'customer' | 'bot' | 'agent'.
 */
export function holdingReplyDue(args: {
  handoffSummary: string | null
  recent: { sender: string; text: string; at: Date }[]
  now: Date
}): boolean {
  if (!args.handoffSummary?.startsWith('🤖 AI agent handed off')) return false
  const [latest, ...older] = args.recent
  if (!latest || latest.sender !== 'customer') return false
  for (const m of older) {
    if (m.sender === 'agent') return false // a person has taken over
    if (m.sender === 'bot' && m.text === HOLDING_REPLY) {
      return args.now.getTime() - m.at.getTime() >= HOLDING_REPLY_GAP_MS
    }
  }
  return true
}
