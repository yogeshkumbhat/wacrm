/**
 * Last-mile clean-up of a model reply before it goes out on WhatsApp, so
 * it reads like a person typed it on a phone. Deterministic — the prompt
 * asks for the same, but a model slips, and one em dash is enough to
 * make a message read as machine-written.
 */
export function humanizeReply(text: string): string {
  return (
    withoutOpeningThoughts(text)
      // Em / en dashes and the spaced variants → a comma or a hyphen.
      .replace(/\s*[—―]\s*/g, ', ')
      .replace(/\s+–\s+/g, ', ')
      .replace(/–/g, '-')
      // Markdown emphasis doesn't render the same in WhatsApp (*x* is
      // bold there), and **x** shows the asterisks.
      .replace(/\*\*(.+?)\*\*/g, '$1')
      .replace(/__(.+?)__/g, '$1')
      // "karti/karte hain": one form, the one that fits "hum".
      .replace(/(?<![\w/.:-])([a-z]{2,}?)[aie]\/\1[aie](?![\w/.-])(\s+hoon\b)?/g, (_m, stem, hoon) => `${stem}e${hoon ? ' hain' : ''}`)
      // Curly quotes and the ellipsis character → what a phone keyboard types.
      .replace(/[“”]/g, '"')
      .replace(/[‘’]/g, "'")
      .replace(/…/g, '...')
      // Tidy what the replacements can leave behind.
      .replace(/,\s*,/g, ',')
      .replace(/\s+,/g, ',')
      .replace(/,\s*([.!?])/g, '$1')
      .replace(/^,\s*/gm, '')
      .replace(/[ \t]{2,}/g, ' ')
      .trim()
  )
}

/**
 * A small model now and then opens with its own thinking ("This is a vendor, so per the
 * rules: ...") and writes the real message in the next paragraph. Only the second part is
 * for the person. Left alone when there is nothing after it.
 */
export function withoutOpeningThoughts(text: string): string {
  const parts = text.trim().split(/\n+/)
  const thinking = /^(this (is|looks like) an? (vendor|customer)\b|(the )?(person|customer|user|sender|vendor) (is|has|wants|asks|asked|shared)\b|(per|following|according to) the (vendor|customer|guidelines|rules|instructions)\b|they (have|haven't|has) (not )?(shared|given|told)\b)/i
  let i = 0
  while (i < parts.length - 1 && thinking.test(parts[i].trim())) i++
  return i ? text.trim().slice(text.trim().indexOf(parts[i])) : text
}

/**
 * Added last to the prompt of an account with place knowledge: what a reply must fit, and
 * the tags that mark it. It must never ask for notes or working in the answer: the API ends
 * such replies with stop_reason "refusal" (category reasoning_extraction).
 */
export const REPLY_FORMAT_PROMPT = `HOW TO WRITE YOUR ANSWER, every time
Write only the message for the person, between <reply> and </reply>, with markers in double square brackets inside, after the message. Nothing before or after these tags.
The message fits: the language of their newest message; everyone who travels, with ages, from the whole chat; their dates and nights; every part of what they ask now; and whether they said they are only asking.`

/** The part between <reply> tags, plus any marker the model left outside. All of it when there are none. */
export function onlyTheReply(text: string): string {
  const open = text.lastIndexOf('<reply>')
  if (open < 0) return text.replace(/<\/reply>/g, '').trim()
  const rest = text.slice(open + '<reply>'.length)
  const close = rest.indexOf('</reply>')
  const inside = (close < 0 ? rest : rest.slice(0, close)).trim()
  const after = close < 0 ? '' : rest.slice(close + '</reply>'.length)
  const markers = (after.match(/\[\[[\s\S]*?\]\]/g) ?? []).filter((m) => !inside.includes(m))
  return [inside, ...markers].join('\n').trim()
}
