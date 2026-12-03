/**
 * Automatic replies from the OTHER side's WhatsApp Business app —
 * greeting and away messages ("Thanks for contacting X Studio, we will
 * get back to you shortly"). Cold outreach to photographers triggers
 * them constantly. They are not the person speaking, so the bot must
 * neither answer them nor read them as interest.
 *
 * Two layers: this cheap pattern check drops the obvious ones from the
 * model's context; the model itself answers `[[IGNORE]]` for the ones a
 * pattern misses (see IGNORE_SENTINEL).
 */
export const IGNORE_SENTINEL = '[[IGNORE]]'

const PATTERNS: RegExp[] = [
  /\bthanks? (you )?for (contacting|reaching( out)?|messaging|your (message|enquiry|inquiry)|getting in touch)\b/i,
  /\bwe('| wi)ll (get back|respond|reply|revert)\b/i,
  /\b(get|getting) back to you (shortly|soon|as soon as)/i,
  /\b(this is an )?auto(mated|matic)?[- ]?(reply|response|message)\b/i,
  /\b(currently|presently) (away|unavailable|closed|not available)\b/i,
  /\b(our )?(business|working|office) hours\b/i,
  /\bwe are (away|closed|offline) (right now|at the moment)\b/i,
  /\bhow can we help you( today)?\??\s*$/i,
  /\bview our catalog(ue)?\b/i,
]

export function looksAutomated(text: string): boolean {
  const t = text.trim()
  if (!t) return false
  return PATTERNS.some((p) => p.test(t))
}
