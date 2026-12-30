/**
 * Lets a tester (a person or an agent) chat live with both bots, through the real code and
 * the real model. Nothing is sent on WhatsApp or written to the CRM. PDFs are really made.
 *
 *   SIM_SCRIPT=chat-server.ts bash bots/mytriplama/simulate-itinerary-on-box.sh
 *   ask() { curl -s "127.0.0.1:4455/$1" -H "X-Sim-Token: $(cat "${TMPDIR:-/tmp}/wsim-token")" -H 'Content-Type: application/json' -d "$2"; }
 *   ask team     '{"chat":"a","text":"/itinerary Sri Lanka 6N"}'
 *   ask customer '{"chat":"b","text":"Hi"}'
 *   ask stop     '{}'                # prints what it used and ends
 *
 * Every call needs the token of this run: a web page or another program must not spend the key.
 *
 * It runs on the server by itself, so a laptop that sleeps loses nothing: send the same message
 * again and you get the same reply, without another paid call.
 *
 * 🔴 Every new message is a paid call on the live AI key. It ends by itself after 3 hours or
 * 250 calls.
 */
import { timingSafeEqual } from 'crypto'
import { createServer, type IncomingMessage } from 'http'
import { readFileSync } from 'fs'
import { join } from 'path'
import { askModel, doneText, draftParts, handlesCommand, itineraryTurn, PDF_SENT, tripsText, USAGE_TEXT, type SiteTrip, type ThreadLine } from '../../src/lib/ai/itinerary'
import { REPLY_FORMAT_PROMPT } from '../../src/lib/ai/plain-text'
import { customerFacts } from '../../src/lib/ai/itinerary-plan'
import { buildSystemPrompt } from '../../src/lib/ai/defaults'
import { nowLineForPrompt } from '../../src/lib/ai/demo-booking'
import { tagPromptLines } from '../../src/lib/ai/contact-tags'
import { confirmBeforeLink, needsPerson, parsePayLink, PAYLINK_FALLBACK_TEXT, PAYLINK_PROMPT, tripYearLine } from '../../src/lib/ai/payment-link'
import { generateReply } from '../../src/lib/ai/generate'
import { costRates } from '../../src/lib/ai/itinerary-cost'
import { decrypt } from '../../src/lib/whatsapp/encryption'
import type { AiConfig, ChatMessage } from '../../src/lib/ai/types'

const MAX_CALLS = 250
const site = process.env.SIM_SITE!
const headers = { Authorization: `Bearer ${process.env.SIM_SECRET}`, 'Content-Type': 'application/json' }
const model = process.env.SIM_MODEL || 'claude-haiku-5-5'
const config = { provider: 'anthropic', model, apiKey: decrypt(process.env.SIM_ENCRYPTED_KEY!), systemPrompt: null, isActive: true } as AiConfig
const knowledge = [{ place: 'Sri Lanka', text: readFileSync(process.env.SIM_KB!, 'utf8') }]
const prompt = readFileSync(join(__dirname, 'system-prompt.txt'), 'utf8')
const margin = Number(process.env.SIM_MARGIN) || 3000
const used = { calls: 0, input: 0, output: 0 }
const count = (u?: { promptTokens: number; completionTokens: number } | null) => {
  used.calls++; used.input += u?.promptTokens ?? 0; used.output += u?.completionTokens ?? 0
}
const teams = new Map<string, ThreadLine[]>()
const customers = new Map<string, ChatMessage[]>()

async function team(chat: string, text: string): Promise<string[]> {
  const trips = async () => ((await (await fetch(site, { headers })).json()) as { trips: SiteTrip[] }).trips
  const command = handlesCommand(text)
  if (command === 'trips') return [tripsText(await trips())]
  if (command === 'usage') return [USAGE_TEXT]
  const old = command === 'itinerary' ? [] : teams.get(chat)
  if (!old) return ['(no reply: the chat has no /itinerary yet)']
  const thread = [...old, { who: 'team' as const, text }]
  teams.set(chat, thread)
  const r = await itineraryTurn(thread, {
    ask: askModel({ ...config, fallback: { provider: config.provider, model: config.model, apiKey: config.apiKey } }, (x) => count(x.usage)), trips, margin, rates: (place) => costRates(place), knowledge: async () => knowledge,
    make: async (b) => {
      const res = await fetch(site, { method: 'POST', headers, body: JSON.stringify(b) })
      if (!res.ok) throw new Error(`site ${res.status} ${await res.text()}`)
      return res.json()
    },
  })
  if (r.kind === 'none') return ['(no reply)']
  if (r.kind === 'text') { thread.push({ who: 'bot', text: r.text }); return [r.text] }
  if (r.kind === 'draft') { thread.push({ who: 'bot', text: r.text, sent: r.sent }, { who: 'bot', text: r.note }); return [...draftParts(r.text), r.note] }
  const done = doneText(r.result, r.changed, r.childPrice, r.look)
  thread.push({ who: 'bot', text: PDF_SENT, sent: r.sent }, { who: 'bot', text: done })
  return [`(PDF file ${r.result.filename}) ${r.result.url}`, done]
}

async function customer(chat: string, text: string): Promise<string[]> {
  const messages: ChatMessage[] = [...(customers.get(chat) ?? []), { role: 'user', content: text }]
  customers.set(chat, messages)
  const facts = customerFacts(knowledge, messages.map((m) => m.content).join('\n'))
  const tags = ['Customer', 'Vendor', 'Ad lead']
  const r = await generateReply({
    // The live account falls back to a second model when the first does not answer.
    config: { ...config, fallback: { provider: config.provider, model: config.model, apiKey: config.apiKey } }, messages,
    systemPrompt: [
      buildSystemPrompt({ userPrompt: [prompt, facts].filter(Boolean).join('\n\n'), mode: 'auto_reply' }),
      nowLineForPrompt(), tagPromptLines({ assignable: new Map(tags.map((n, i) => [n.toLowerCase(), { id: String(i), name: n }])), current: [] }), tripYearLine(), PAYLINK_PROMPT, REPLY_FORMAT_PROMPT,
    ].join('\n\n'),
  })
  count(r.usage)
  // As the live bot does before it sends a payment link.
  const pay = parsePayLink(r.text)
  if (pay && needsPerson(pay)) Object.assign(r, { text: PAYLINK_FALLBACK_TEXT, handoff: true })
  else r.text = (pay && confirmBeforeLink(pay, messages)) || r.text
  messages.push({ role: 'assistant', content: r.text })
  return [r.text, ...(r.handoff ? ['(the bot stops here and a person takes over)'] : [])]
}

/** The last message of each chat and its reply, also while it is still being written. */
const latest = new Map<string, { text: string; reply: Promise<string[]> }>()

const token = Buffer.from(readFileSync(process.env.SIM_TOKEN_FILE ?? '', 'utf8').trim())
if (token.length < 32) throw new Error('SIM_TOKEN_FILE must hold a random token')

/** Only the tester's own calls: the token, no browser page (Origin), no other host name (DNS rebinding). */
function allowed(req: IncomingMessage): boolean {
  const given = Buffer.from(String(req.headers['x-sim-token'] ?? ''))
  return req.method === 'POST' && req.headers.origin === undefined
    && ['127.0.0.1:4455', 'localhost:4455'].includes(req.headers.host ?? '')
    && /^application\/json\b/i.test(req.headers['content-type'] ?? '')
    && given.length === token.length && timingSafeEqual(given, token)
}

const server = createServer((req, res) => {
  if (!allowed(req)) { res.statusCode = 403; return void res.end('no\n') }
  let raw = ''
  req.on('data', (d) => { raw += d })
  req.on('end', async () => {
    const send = (o: unknown) => { res.setHeader('Content-Type', 'application/json'); res.end(`${JSON.stringify(o, null, 1)}\n`) }
    if (req.url === '/stop') { send(used); console.log(JSON.stringify(used)); return void setTimeout(() => process.exit(0), 200) }
    try {
      if (used.calls >= MAX_CALLS) return send({ error: 'the limit of paid calls for this session is reached' })
      const { chat, text } = JSON.parse(raw) as { chat: string; text: string }
      const run = req.url === '/team' ? team : req.url === '/customer' ? customer : null
      const at = Date.now()
      if (run && chat && text) {
        const key = `${req.url} ${chat}`
        if (latest.get(key)?.text !== text) {
          latest.set(key, { text, reply: run(chat, text) })
          latest.get(key)!.reply.catch(() => latest.delete(key))
        }
        return send({ replies: await latest.get(key)!.reply, seconds: Math.round((Date.now() - at) / 1000) })
      }
      send({ error: 'post {chat, text} to /team or /customer' })
    } catch (err) {
      console.error(err)
      send({ error: String(err) })
    }
  })
})
server.listen(4455, '127.0.0.1', () => console.log('ready on 4455'))
setTimeout(() => { console.log(JSON.stringify(used)); process.exit(0) }, 180 * 60_000)
