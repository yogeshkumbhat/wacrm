import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { generateReply, parseGeneration } from './generate'
import { AiError, type AiConfig } from './types'
import { HANDOFF_SENTINEL } from './defaults'

function config(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    apiKey: 'sk-test',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: false,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  }
}

function okResponse(json: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => json,
  } as unknown as Response
}

function errResponse(status: number, json: unknown): Response {
  return {
    ok: false,
    status,
    json: async () => json,
  } as unknown as Response
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn())
})
afterEach(() => vi.unstubAllGlobals())

describe('parseGeneration', () => {
  it('returns text with no handoff', () => {
    expect(parseGeneration('Hello there')).toEqual({
      text: 'Hello there',
      handoff: false,
      usage: null,
    })
  })

  it('detects + strips the handoff sentinel', () => {
    expect(parseGeneration('[[HANDOFF]]')).toEqual({
      text: '',
      handoff: true,
      usage: null,
    })
    expect(parseGeneration('Let me get a human [[HANDOFF]]')).toEqual({
      text: 'Let me get a human',
      handoff: true,
      usage: null,
    })
  })

  it('passes usage straight through', () => {
    const usage = { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
    expect(parseGeneration('Hi', usage)).toEqual({
      text: 'Hi',
      handoff: false,
      usage,
    })
  })
})

describe('generateReply: a safari on the wrong day', () => {
  const plan = (day: number) => `Kandy 2N · Yala 1N · Mirissa 2N\nDay 1-2: Kandy\nDay 3: Drive to Yala\nDay 4: Mirissa\nDay ${day}: Dawn Yala safari\nDay 5-6: Mirissa`
  const answer = (content: string) =>
    okResponse({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })

  it('asks once more, with the right day, and counts both calls', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(answer(plan(3))).mockResolvedValueOnce(answer(plan(4)))
    const res = await generateReply({ config: config(), systemPrompt: 'sys', messages: [{ role: 'user', content: 'plan' }] })
    expect(res.text).toContain('Day 4: Dawn')
    expect(res.usage?.totalTokens).toBe(30)
    expect(String(vi.mocked(fetch).mock.calls[1][1]?.body)).toContain('safari is on Day 4')
  })
  it('sends the first answer when the second call fails, and calls once when the day is right', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(answer(plan(3))).mockResolvedValueOnce(errResponse(500, {}))
    expect((await generateReply({ config: config(), systemPrompt: 'sys', messages: [] })).text).toContain('Day 3: Dawn')
    vi.mocked(fetch).mockClear().mockResolvedValueOnce(answer(plan(4)))
    await generateReply({ config: config(), systemPrompt: 'sys', messages: [] })
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})

describe('generateReply — OpenAI', () => {
  it('calls the chat completions endpoint and returns the reply', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        choices: [{ message: { content: 'Sure — happy to help!' } }],
        usage: { prompt_tokens: 42, completion_tokens: 8, total_tokens: 50 },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const res = await generateReply({
      config: config({ provider: 'openai' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })

    expect(res).toEqual({
      text: 'Sure, happy to help!', // the em dash is rewritten (humanizeReply)
      handoff: false,
      usage: { promptTokens: 42, completionTokens: 8, totalTokens: 50 },
      provider: 'openai',
      model: 'gpt-test',
    })
    const [url, opts] = fetchMock.mock.calls[0]
    expect(url).toContain('api.openai.com')
    expect(opts.headers.Authorization).toBe('Bearer sk-test')
  })

  it('maps a 401 to an invalid_key AiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        errResponse(401, { error: { message: 'Incorrect API key' } }),
      ),
    )

    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toMatchObject({ code: 'invalid_key', status: 401 })
  })

  it('throws on an empty completion', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(okResponse({ choices: [{ message: { content: '' } }] })),
    )
    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toBeInstanceOf(AiError)
  })
})

describe('generateReply — Anthropic', () => {
  it('calls the messages endpoint with the version header and parses text blocks', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        content: [{ type: 'text', text: 'Hi there!' }],
        usage: { input_tokens: 30, output_tokens: 6 },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const res = await generateReply({
      config: config({ provider: 'anthropic', apiKey: 'sk-ant-x' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hello' }],
    })

    // Anthropic reports input/output only — total is summed by normalizeUsage.
    expect(res).toEqual({
      text: 'Hi there!',
      handoff: false,
      usage: { promptTokens: 30, completionTokens: 6, totalTokens: 36 },
      provider: 'anthropic',
      model: 'gpt-test',
    })
    const [url, opts] = fetchMock.mock.calls[0]
    expect(url).toContain('api.anthropic.com')
    expect(opts.headers['x-api-key']).toBe('sk-ant-x')
    expect(opts.headers['anthropic-version']).toBeTruthy()
  })

  it('detects handoff in the model output', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        okResponse({ content: [{ type: 'text', text: '[[HANDOFF]]' }] }),
      ),
    )
    const res = await generateReply({
      config: config({ provider: 'anthropic' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'I want to speak to a person' }],
    })
    expect(res.handoff).toBe(true)
    expect(res.text).toBe('')
  })

  it('drops a leading assistant turn so the payload starts on the customer', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(okResponse({ content: [{ type: 'text', text: 'ok' }] }))
    vi.stubGlobal('fetch', fetchMock)

    await generateReply({
      config: config({ provider: 'anthropic' }),
      systemPrompt: 'sys',
      messages: [
        { role: 'assistant', content: 'Welcome!' },
        { role: 'user', content: 'Hi' },
      ],
    })

    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.messages[0].role).toBe('user')
    expect(body.messages).toHaveLength(1)
  })
})

describe('generateReply — fallback provider', () => {
  const anthropicOk = () =>
    okResponse({ content: [{ type: 'text', text: 'from claude' }], usage: { input_tokens: 3, output_tokens: 2 } })
  const geminiOk = () =>
    okResponse({ choices: [{ message: { content: 'from gemini' } }], usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 } })
  const withFallback = config({
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    apiKey: 'sk-ant-primary',
    fallback: { provider: 'gemini', model: 'gemini-flash-latest', apiKey: 'g-key' },
  })
  const args = { config: withFallback, systemPrompt: 'sys', messages: [{ role: 'user' as const, content: 'Hi' }] }

  it('answers from the primary and never calls the fallback when the primary works', async () => {
    const fetchMock = vi.fn().mockResolvedValue(anthropicOk())
    vi.stubGlobal('fetch', fetchMock)
    const res = await generateReply(args)
    expect(res).toMatchObject({ text: 'from claude', provider: 'anthropic', model: 'claude-sonnet-5-5' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a rejected key', 401],
    ['a rate limit', 429],
    ['an outage', 529],
  ])('falls back to Gemini on %s and reports Gemini as the provider that answered', async (_label, status) => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errResponse(status, { error: { message: 'nope' } }))
      .mockResolvedValueOnce(geminiOk())
    vi.stubGlobal('fetch', fetchMock)
    const res = await generateReply(args)
    expect(res).toMatchObject({ text: 'from gemini', provider: 'gemini', model: 'gemini-flash-latest' })
    expect(fetchMock.mock.calls[0][0]).toContain('api.anthropic.com')
    expect(fetchMock.mock.calls[1][0]).toContain('generativelanguage.googleapis.com')
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe('Bearer g-key')
  })

  it('falls back when the primary cannot be reached at all', async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(geminiOk())
    vi.stubGlobal('fetch', fetchMock)
    expect((await generateReply(args)).provider).toBe('gemini')
  })

  it('keeps the handoff sentinel working on the fallback answer', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(errResponse(500, {}))
        .mockResolvedValueOnce(okResponse({ choices: [{ message: { content: '[[HANDOFF]]' } }] })),
    )
    expect((await generateReply(args)).handoff).toBe(true)
  })

  it('throws the primary error when no fallback is configured', async () => {
    const fetchMock = vi.fn().mockResolvedValue(errResponse(401, { error: { message: 'bad key' } }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(
      generateReply({ ...args, config: { ...withFallback, fallback: null } }),
    ).rejects.toBeInstanceOf(AiError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('prompt caching', () => {
  it('Claude gets the business prompt as a cached block, others get plain text', async () => {
    const { anthropicSystem } = await import('./providers/anthropic')
    const { buildSystemPrompt, withoutCacheBreak, CACHE_BREAK } = await import('./defaults')
    const sys = buildSystemPrompt({ userPrompt: 'We sell trips.', mode: 'auto_reply', knowledge: ['fact'] }) + '\n\nNow: 12:00'
    const blocks = anthropicSystem(sys)
    expect(blocks).toHaveLength(2)
    expect(blocks[0].cache_control).toEqual({ type: 'ephemeral' })
    expect(blocks[0].text).toContain('We sell trips.')
    expect(blocks[1].text).toContain('fact')
    expect(blocks[1].text).toContain('Now: 12:00')
    expect(blocks[1].cache_control).toBeUndefined()
    const plain = withoutCacheBreak(sys)
    expect(plain).not.toContain(CACHE_BREAK)
    expect(plain).toContain('We sell trips.')
    expect(plain).toContain('Now: 12:00')
  })
})

describe('reply tuning', () => {
  it('Sonnet 5.5 skips up-front thinking at low effort; other models are left alone', async () => {
    const { anthropicReplyTuning } = await import('./providers/anthropic')
    expect(anthropicReplyTuning('claude-sonnet-5-5')).toEqual({
      thinking: { type: 'between_tools' },
      output_config: { effort: 'low' },
    })
    expect(anthropicReplyTuning('claude-haiku-5-5')).toEqual({})
    expect(anthropicReplyTuning('claude-sonnet-5')).toEqual({})
  })
})

describe('the handoff marker', () => {
  it('counts when used, not when the model says it is not needed', () => {
    expect(parseGeneration(`Dates?\n\n${HANDOFF_SENTINEL} is not needed here.`)).toMatchObject({ text: 'Dates?', handoff: false })
    expect(parseGeneration(`Our team will call.\n${HANDOFF_SENTINEL}`)).toMatchObject({ text: 'Our team will call.', handoff: true })
  })
})
