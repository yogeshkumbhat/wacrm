/**
 * PDFs in an AI reply go out as WhatsApp documents, not as bare links.
 *
 * The model writes a line like "Your full proposal with photos: https://…/x.pdf".
 * A document arrives as a file card (title, page count, preview) that opens inside
 * WhatsApp, which reads as far more trustworthy than a long storage URL. Only PDFs in
 * this server's own public storage are converted: anything else stays as text.
 */

export interface ReplyDocument {
  url: string
  filename: string
  caption: string
}

const PDF_URL = /https?:\/\/[^\s<>()]+\/storage\/v1\/object\/public\/[^\s<>()]+\.pdf\b/i

/** Pulls each own-storage PDF line out of the text. The rest of the text is kept as written. */
export function extractDocuments(text: string): { text: string; documents: ReplyDocument[] } {
  const documents: ReplyDocument[] = []
  const kept: string[] = []
  for (const line of text.split('\n')) {
    const m = line.match(PDF_URL)
    if (!m) {
      kept.push(line)
      continue
    }
    const url = m[0]
    const label = line.replace(url, '').replace(/[\s:,-]+$/, '').trim()
    const filename = decodeURIComponent(url.split('/').pop() ?? 'document.pdf')
    documents.push({ url, filename, caption: label })
  }
  return { text: kept.join('\n').replace(/\n{3,}/g, '\n\n').trim(), documents }
}
