/**
 * People text in bursts: sometimes one message, sometimes an answer and
 * then a question as two. The model marks a split with [[NEXT]]; we send
 * each part as its own WhatsApp message with a short, length-scaled pause
 * between them, the way a person types the second line.
 */

export const MAX_BUBBLES = 3

const NEXT = /\s*\[\[NEXT\]\]\s*/g

/** The reply's parts, at most MAX_BUBBLES (overflow joins the last). */
export function splitBubbles(text: string, max = MAX_BUBBLES): string[] {
  const parts = text.split(NEXT).map((p) => p.trim()).filter(Boolean)
  if (parts.length <= max) return parts
  return [...parts.slice(0, max - 1), parts.slice(max - 1).join('\n\n')]
}

/** One message's text with any split markers turned into paragraph breaks. */
export function joinBubbles(text: string): string {
  return splitBubbles(text, Number.MAX_SAFE_INTEGER).join('\n\n')
}

/** How long a person would take to type `next`: 1.2–4 s. */
export function typingPauseMs(next: string): number {
  return Math.min(4_000, Math.max(1_200, 600 + next.length * 30))
}

export const BUBBLES_PROMPT =
  'Text like a person on WhatsApp. Most replies are ONE short message. When a reply naturally has two parts, such as an answer and then a question, you may send it as two (at most three) separate messages by putting [[NEXT]] between them, e.g. "Yes, guests download in full quality 👍 [[NEXT]] How many guests are you expecting?". Never split a single thought, and never split just to add filler.'
