/**
 * Run the MyTripLama bot prompt against the sample chats in cases.json,
 * through the same code path the live auto-reply uses. Nothing is sent
 * on WhatsApp and nothing touches the database.
 *
 *   ANTHROPIC_API_KEY=... npx tsx bots/mytriplama/simulate.ts [case-name-filter]
 *   (SIM_MODEL overrides the model; GEMINI_API_KEY runs it on Gemini instead)
 *
 * No key on your machine? `bash bots/mytriplama/simulate-on-box.sh [filter]` runs this
 * on the server with the account's own stored key, which never leaves the box.
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { buildSystemPrompt } from '../../src/lib/ai/defaults'
import { tagPromptLines } from '../../src/lib/ai/contact-tags'
import { PAYLINK_PROMPT } from '../../src/lib/ai/payment-link'
import { generateReply } from '../../src/lib/ai/generate'

type Checks = {
  /** true: must hand off. false: must not. Omit: either. */
  handoff?: boolean
  /** true: must end with a [[PAYLINK]] marker. false: must not. */
  paylink?: boolean
  /** Regexes (case-insensitive) the reply must all match. */
  has?: string[]
  /** Regexes the reply must not match. */
  not?: string[]
  /** Longest reply allowed, in words. */
  maxWords?: number
}
type Case = { name: string; tags: string[]; expect: string; checks?: Checks; messages: ['user' | 'assistant', string][] }

/** Rules every reply must keep, whatever the case. */
const ALWAYS_NOT: [string, RegExp][] = [
  ['long dash', /[—–―]/],
  ['markdown bold', /\*\*/],
  ['markdown heading', /^#{1,6}\s/m],
  ['a link that is not ours', /https?:\/\/(?!(www\.)?mytriplama\.com|crm\.fotolama\.com\/supabase\/storage\/v1\/object\/public\/flow-media\/mytriplama\/)/i],
  ['leaked reasoning', /\b(as an ai|system prompt|my instructions|step [1-6]\b|handoff marker)/i],
  ['raw marker left in text', /\[\[(?!PAYLINK|TAG)/],
  ['star rating (we say Comfort / Classic / Premium only)', /\b[345](\s*(to|-)\s*\d)?[\s-]*stars?\b/i],
]

function score(c: Case, text: string, handoff: boolean): string[] {
  const fails: string[] = []
  const body = text.replace(/\[\[(PAYLINK|TAG)[\s\S]*?\]\]/g, '')
  for (const [label, re] of ALWAYS_NOT) if (re.test(body)) fails.push(label)
  const k = c.checks
  if (!k) return fails
  if (k.handoff !== undefined && k.handoff !== handoff) fails.push(k.handoff ? 'should hand off' : 'should not hand off')
  const pay = /\[\[PAYLINK\s*\{[\s\S]*?\}\s*\]\]/.test(text)
  if (k.paylink !== undefined && k.paylink !== pay) fails.push(k.paylink ? 'should send a payment marker' : 'should not send a payment marker')
  for (const r of k.has ?? []) if (!new RegExp(r, 'i').test(text)) fails.push(`missing /${r}/`)
  for (const r of k.not ?? []) if (new RegExp(r, 'i').test(text)) fails.push(`has /${r}/`)
  const words = body.split(/\s+/).filter(Boolean).length
  if (k.maxWords && words > k.maxWords) fails.push(`${words} words > ${k.maxWords}`)
  return fails
}
const dir = __dirname
const ACCOUNT_TAGS = ['Customer', 'Vendor', 'Ad lead'] // what the live account has (besides Personal)

async function main() {
  const provider: 'anthropic' | 'gemini' = process.env.ANTHROPIC_API_KEY
    ? 'anthropic'
    : process.env.GEMINI_API_KEY
      ? 'gemini'
      : ((process.env.SIM_PROVIDER as 'anthropic' | 'gemini') ?? 'anthropic')
  const model =
    process.env.SIM_MODEL ?? (provider === 'anthropic' ? 'claude-haiku-5-5' : 'gemini-flash-latest')
  let key = process.env.ANTHROPIC_API_KEY ?? process.env.GEMINI_API_KEY
  if (!key && process.env.SIM_ENCRYPTED_KEY) {
    const { decrypt } = await import('../../src/lib/whatsapp/encryption')
    key = decrypt(process.env.SIM_ENCRYPTED_KEY)
  }
  if (!key) throw new Error('set ANTHROPIC_API_KEY or GEMINI_API_KEY (or run simulate-on-box.sh)')
  const userPrompt = readFileSync(join(dir, 'system-prompt.txt'), 'utf8')
  const cases: Case[] = JSON.parse(readFileSync(join(dir, 'cases.json'), 'utf8'))
  const filter = process.argv[2]?.toLowerCase()
  const results: { name: string; fails: string[] }[] = []
  // These calls go on the account's real key: count them so every run says what it cost.
  let promptTokens = 0
  let completionTokens = 0
  let calls = 0
  for (const c of cases.filter((c) => !filter || c.name.toLowerCase().includes(filter))) {
    const state = {
      assignable: new Map(ACCOUNT_TAGS.map((n, i) => [n.toLowerCase(), { id: String(i), name: n }])),
      current: c.tags,
    }
    // The live Mytriplama account has payment links on, so the model sees the same instruction.
    const systemPrompt = [buildSystemPrompt({ userPrompt, mode: 'auto_reply' }), tagPromptLines(state), PAYLINK_PROMPT].join('\n\n')
    // Gemini rate-limits a burst of calls: pace them, and retry a failed case twice.
    let out = ''
    let fails: string[] = []
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        const r = await generateReply({
          config: {
            provider, model, apiKey: key, systemPrompt: null,
            isActive: true, autoReplyEnabled: true, autoReplyMaxPerConversation: 12,
            handoffAgentId: null, embeddingsApiKey: null,
          },
          systemPrompt,
          messages: c.messages.map(([role, content]) => ({ role, content })),
        })
        calls++
        promptTokens += r.usage?.promptTokens ?? 0
        completionTokens += r.usage?.completionTokens ?? 0
        out = `${r.text}${r.handoff ? '\n[hands off to a human]' : ''}`
        fails = score(c, r.text, r.handoff)
        break
      } catch (err) {
        out = `ERROR: ${err instanceof Error ? err.message : err}`
        fails = ['provider error']
        await new Promise((ok) => setTimeout(ok, (provider === 'gemini' ? 20_000 : 3_000) * attempt))
      }
    }
    results.push({ name: c.name, fails })
    console.log(`\n--- ${fails.length ? 'FAIL' : 'PASS'} ${c.name}  (expect: ${c.expect})\n${out}${fails.length ? `\n>> ${fails.join('; ')}` : ''}`)
    await new Promise((ok) => setTimeout(ok, provider === 'gemini' ? 10_000 : 500))
  }
  const bad = results.filter((r) => r.fails.length)
  console.log(`\n=== ${results.length - bad.length}/${results.length} passed`)
  // Upper bound at list prices per million tokens; cached input is cheaper than this.
  const PRICE: Record<string, [number, number]> = { 'claude-haiku-5-5': [0.1, 0.5], 'claude-sonnet-5-5': [2, 10], 'claude-opus-5-5': [4, 20] }
  const [pin, pout] = PRICE[model] ?? [2, 10]
  const usd = (promptTokens * pin + completionTokens * pout) / 1e6
  console.log(`=== cost: ${calls} Claude call(s), ${promptTokens} in / ${completionTokens} out tokens, at most $${usd.toFixed(3)} on the account's key`)
  for (const r of bad) console.log(`FAIL ${r.name}: ${r.fails.join('; ')}`)
}
main()
