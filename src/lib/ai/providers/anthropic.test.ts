import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateRaw, generateReply } from '../generate'
import type { AiConfig } from '../types'

const config = {
  provider: 'anthropic', model: 'claude-haiku-5-5', apiKey: 'x',
  fallback: { provider: 'gemini', model: 'g', apiKey: 'y' },
} as unknown as AiConfig
const args = { config, systemPrompt: 's', messages: [{ role: 'user' as const, content: 'Hi' }] }
const answer = (stop_reason: string, extra = {}) => {
  const fetch = vi.fn(async () => new Response(JSON.stringify({ stop_reason, content: [{ type: 'text', text: 'Ji haan, kyu' }], ...extra })))
  vi.stubGlobal('fetch', fetch)
  return fetch
}
afterEach(() => vi.unstubAllGlobals())

describe('an answer that stopped half way', () => {
  it('a refusal is never sent and goes to a person, not to another model', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetch = answer('refusal', { stop_details: { category: 'reasoning_extraction' } })
    expect(await generateReply(args)).toMatchObject({ text: '', handoff: true })
    await expect(generateRaw({ ...args, maxTokens: 10, timeoutMs: 100 })).rejects.toMatchObject({ code: 'refusal' })
    expect(fetch).toHaveBeenCalledTimes(2)
  })
  it('one cut at the token limit is an error, a finished one is sent', async () => {
    answer('max_tokens')
    await expect(generateReply({ ...args, config: { ...config, fallback: null } as unknown as AiConfig })).rejects.toMatchObject({ code: 'cut_off' })
    answer('end_turn')
    expect(await generateReply(args)).toMatchObject({ text: 'Ji haan, kyu', handoff: false })
  })
})
