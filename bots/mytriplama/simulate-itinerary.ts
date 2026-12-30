/**
 * Plays a team member against the real /itinerary code and the real model. The PDFs are
 * really made by the site it points at; nothing is sent on WhatsApp or written to the CRM.
 *
 *   bash bots/mytriplama/simulate-itinerary-on-box.sh [name-filter]
 *
 * Our knowledge base is private (this repository is not): SIM_KB is its path, SIM_MARGIN the margin.
 * 🔴 Each team turn is one to three paid calls on the live AI key. The total is printed at the end.
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { askModel, itineraryTurn, doneText, PDF_SENT, type SiteTrip, type ThreadLine } from '../../src/lib/ai/itinerary'
import { costRates } from '../../src/lib/ai/itinerary-cost'
import { decrypt } from '../../src/lib/whatsapp/encryption'
import type { AiConfig } from '../../src/lib/ai/types'

interface Turn { say: string; kind?: 'pdf' | 'draft' | 'text' | 'none'; has?: string[]; not?: string[] }
const cases = JSON.parse(readFileSync(join(__dirname, 'itinerary-cases.json'), 'utf8')) as { name: string; margin?: number; turns: Turn[] }[]
const filter = (process.argv[2] ?? '').toLowerCase()
const url = process.env.SIM_SITE!
const headers = { Authorization: `Bearer ${process.env.SIM_SECRET}`, 'Content-Type': 'application/json' }
const model = process.env.SIM_MODEL || 'claude-haiku-5-5'
const knowledge = process.env.SIM_KB ? [{ place: 'Sri Lanka', text: readFileSync(process.env.SIM_KB, 'utf8') }] : []
const config = { provider: 'anthropic', model, apiKey: decrypt(process.env.SIM_ENCRYPTED_KEY!) } as AiConfig

async function main() {
  const { trips } = (await (await fetch(url, { headers })).json()) as { trips: SiteTrip[] }
  let input = 0, output = 0, calls = 0, turns = 0, failed = 0
  const ask = askModel(config, (x) => { calls++; input += x.usage?.promptTokens ?? 0; output += x.usage?.completionTokens ?? 0 })
  const run = async (c: (typeof cases)[number]) => {
    const out = [`\n=== ${c.name}`]
    const thread: ThreadLine[] = []
    for (const t of c.turns) {
      turns++
      thread.push({ who: 'team', text: t.say })
      let body: unknown = null
      const edits: string[] = []
      const at = Date.now()
      const r = await itineraryTurn(thread, {
        ask: async (sys, chat) => {
          const raw = await ask(sys, chat)
          // The edit reply explains most misses: shown under a failed turn.
          if (sys.startsWith('You edit')) edits.push(raw.replace(/\s+/g, ' ').slice(0, 1500))
          if (sys.startsWith('You keep')) edits.push(`extras ${raw.replace(/\s+/g, ' ')}`)
          if (sys.startsWith('You plan')) edits.push(`plan of ${raw.length} characters, ends ${JSON.stringify(raw.slice(-160))}`)
          return raw
        },
        trips: async () => trips,
        knowledge: async () => knowledge,
        margin: c.margin ?? 0,
        rates: (place) => costRates(place),
        make: async (b) => {
          body = b
          const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(b) })
          const j = await res.json()
          if (!res.ok) throw new Error(`site ${res.status} ${JSON.stringify(j)}`)
          return j
        },
      }).catch((e) => ({ kind: 'error' as const, text: String(e) }))
      const reply = r.kind === 'pdf' ? doneText(r.result, r.changed, r.childPrice, r.look) : r.kind === 'draft' ? `${r.text}\n\n[to TEAM only]\n${r.note}` : 'text' in r ? r.text : ''
      if (r.kind === 'draft') body = r.sent
      const all = `${reply}\n${JSON.stringify(body)}`
      const bad = [
        ...(t.kind && t.kind !== r.kind ? [`wanted ${t.kind}, got ${r.kind}`] : []),
        ...(r.kind === 'error' ? ['error'] : []),
        ...(t.has ?? []).filter((x) => !new RegExp(x, 'i').test(all)).map((x) => `missing /${x}/`),
        ...(t.not ?? []).filter((x) => new RegExp(x, 'i').test(all)).map((x) => `has /${x}/`),
        ...(/[—–]/.test(reply) ? ['long dash'] : []),
      ]
      if (bad.length) failed++
      out.push(`TEAM: ${t.say}`, `BOT (${r.kind}, ${((Date.now() - at) / 1000).toFixed(1)}s): ${reply}`)
      if (r.kind === 'pdf') { out.push(`  pdf ${r.result.url}`, `  sent ${JSON.stringify(body)}`); thread.push({ who: 'bot', text: PDF_SENT, sent: r.sent }) }
      if (r.kind === 'draft') thread.push({ who: 'bot', text: r.text, sent: r.sent }, { who: 'bot', text: r.note })
      else if (reply) thread.push({ who: 'bot', text: reply })
      out.push(bad.length ? `  ✗ ${bad.join('; ')}` : '  ✓', ...(bad.length || Date.now() - at > 45_000 ? edits.map((e) => `  edit reply: ${e}`) : []))
    }
    return out.join('\n')
  }
  // "17,20,17" plays those, one of them twice.
  const wanted = filter.split(',').flatMap((f) => cases.filter((c) => c.name.toLowerCase().includes(f.trim())))
  // Eight chats at a time: quick, and gentle on the box and the key's rate limit.
  for (let i = 0; i < wanted.length; i += 8) (await Promise.all(wanted.slice(i, i + 8).map(run))).forEach((o) => console.log(o))
  console.log(`\n${turns - failed}/${turns} turns ok. ${calls} model calls on ${model}, ${input} tokens in, ${output} out.`)
}
void main()
