import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { generateGemini, GEMINI_FALLBACK_CHAIN, GEMINI_FALLBACK_MODEL, GEMINI_URL, setGeminiRetryPauseForTests } from './gemini'

setGeminiRetryPauseForTests(0)

const ok = (text: string) =>
  new Response(JSON.stringify({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), { status: 200 })
const args = { apiKey: 'k', model: 'gemini-flash-latest', systemPrompt: 's', messages: [{ role: 'user' as const, content: 'hi' }], timeoutMs: 30_000 }

describe('generateGemini', () => {
  const calls: { url: string; body: Record<string, unknown> }[] = []
  beforeEach(() => {
    calls.length = 0
  })
  afterEach(() => vi.unstubAllGlobals())

  function stub(responses: Response[]) {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
      calls.push({ url, body: JSON.parse(init.body) })
      return responses.shift()!
    }))
  }

  it('calls the OpenAI-compatible endpoint with low reasoning and max_tokens', async () => {
    stub([ok('hello')])
    const r = await generateGemini(args)
    expect(r.text).toBe('hello')
    expect(calls[0].url).toBe(GEMINI_URL)
    expect(calls[0].body).toMatchObject({ model: 'gemini-flash-latest', reasoning_effort: 'low', max_tokens: 4096 })
  })

  it('falls back to Flash-Lite when the main model is overloaded', async () => {
    stub([new Response('[{"error":{"code":503}}]', { status: 503 }), ok('quick reply')])
    const r = await generateGemini(args)
    expect(r.text).toBe('quick reply')
    expect(calls.map((c) => c.body.model)).toEqual(['gemini-flash-latest', GEMINI_FALLBACK_MODEL])
  })

  it('walks the chain of models with their own quotas when the first ones are out of quota', async () => {
    const out = () => new Response('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}', { status: 429 })
    stub([out(), out(), ok('got there')])
    const r = await generateGemini(args)
    expect(r.text).toBe('got there')
    expect(calls.map((c) => c.body.model)).toEqual(['gemini-flash-latest', ...GEMINI_FALLBACK_CHAIN.slice(0, 2)])
  })

  it('gives up with the last error when every model fails', async () => {
    stub(Array.from({ length: 10 }, () => new Response('[{"error":{"code":503}}]', { status: 503 })))
    await expect(generateGemini(args)).rejects.toBeTruthy()
    expect(calls).toHaveLength(1 + GEMINI_FALLBACK_CHAIN.length)
  })

  it('does not try the configured model twice when it is in the chain', async () => {
    stub([new Response('[{"error":{"code":503}}]', { status: 503 }), ok('fine')])
    await generateGemini({ ...args, model: GEMINI_FALLBACK_MODEL })
    expect(calls.map((c) => c.body.model)).toEqual([GEMINI_FALLBACK_MODEL, GEMINI_FALLBACK_CHAIN[1]])
  })

  it('drops the unfinished last line of a reply cut off by the token limit', async () => {
    stub([new Response(JSON.stringify({ choices: [{ message: { content: 'Price: Rs 1,13,000.\nProposal: https://crm.fotolama.com/supabase/storage/v' }, finish_reason: 'length' }] }), { status: 200 })])
    const r = await generateGemini(args)
    expect(r.text).toBe('Price: Rs 1,13,000.')
  })

  it('does not retry a rejected key', async () => {
    stub([new Response('{"error":{"message":"bad key"}}', { status: 401 })])
    await expect(generateGemini(args)).rejects.toMatchObject({ code: 'invalid_key' })
    expect(calls).toHaveLength(1)
  })
})
