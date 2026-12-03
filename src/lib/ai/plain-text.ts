/**
 * Last-mile clean-up of a model reply before it goes out on WhatsApp, so
 * it reads like a person typed it on a phone. Deterministic — the prompt
 * asks for the same, but a model slips, and one em dash is enough to
 * make a message read as machine-written.
 */
export function humanizeReply(text: string): string {
  return (
    text
      // Em / en dashes and the spaced variants → a comma or a hyphen.
      .replace(/\s*[—―]\s*/g, ', ')
      .replace(/\s+–\s+/g, ', ')
      .replace(/–/g, '-')
      // Markdown emphasis doesn't render the same in WhatsApp (*x* is
      // bold there), and **x** shows the asterisks.
      .replace(/\*\*(.+?)\*\*/g, '$1')
      .replace(/__(.+?)__/g, '$1')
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
