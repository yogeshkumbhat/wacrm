/**
 * Run the MyTripLama bot prompt against the sample chats in cases.json,
 * through the same code path the live auto-reply uses. Nothing is sent
 * on WhatsApp and nothing touches the database.
 *
 *   GEMINI_API_KEY=... npx tsx bots/mytriplama/simulate.ts [case-name-filter]
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { buildSystemPrompt } from '../../src/lib/ai/defaults'
import { tagPromptLines } from '../../src/lib/ai/contact-tags'
import { generateReply } from '../../src/lib/ai/generate'

type Case = { name: string; tags: string[]; expect: string; messages: ['user' | 'assistant', string][] }
const dir = __dirname
const ACCOUNT_TAGS = ['Customer', 'Vendor', 'Ad lead'] // what the live account has (besides Personal)

async function main() {
  const key = process.env.GEMINI_API_KEY
  if (!key) throw new Error('set GEMINI_API_KEY')
  const userPrompt = readFileSync(join(dir, 'system-prompt.txt'), 'utf8')
  const cases: Case[] = JSON.parse(readFileSync(join(dir, 'cases.json'), 'utf8'))
  const filter = process.argv[2]?.toLowerCase()
  for (const c of cases.filter((c) => !filter || c.name.toLowerCase().includes(filter))) {
    const state = {
      assignable: new Map(ACCOUNT_TAGS.map((n, i) => [n.toLowerCase(), { id: String(i), name: n }])),
      current: c.tags,
    }
    const systemPrompt = [buildSystemPrompt({ userPrompt, mode: 'auto_reply' }), tagPromptLines(state)].join('\n\n')
    try {
      const r = await generateReply({
        config: {
          provider: 'gemini', model: 'gemini-flash-latest', apiKey: key, systemPrompt: null,
          isActive: true, autoReplyEnabled: true, autoReplyMaxPerConversation: 12,
          handoffAgentId: null, embeddingsApiKey: null,
        },
        systemPrompt,
        messages: c.messages.map(([role, content]) => ({ role, content })),
      })
      console.log(`\n--- ${c.name}  (expect: ${c.expect})\n${r.text}${r.handoff ? '\n[hands off to a human]' : ''}`)
    } catch (err) {
      console.log(`\n--- ${c.name}\nERROR: ${err instanceof Error ? err.message : err}`)
    }
  }
}
main()
