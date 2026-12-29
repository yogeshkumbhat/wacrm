import { AiError, type ChatMessage, type ProviderResult } from '../types'
import { CACHE_BREAK, MAX_OUTPUT_TOKENS } from '../defaults'
import {
  mergeConsecutive,
  normalizeUsage,
  providerHttpError,
  toNetworkError,
  type ProviderArgs,
} from './shared'

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages'
const ANTHROPIC_VERSION = '2023-06-01'

interface AnthropicResponse {
  stop_reason?: string
  stop_details?: { category?: string | null } | null
  content?: { type?: string; text?: string }[]
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }
}

/**
 * Anthropic's Messages API requires strictly alternating roles that
 * begin with `user`. Merge consecutive turns, then drop any leading
 * assistant turns (an agent greeting before the customer said anything)
 * so the transcript always starts on the customer. Guarantees a valid,
 * non-empty payload.
 */
function normalizeForAnthropic(messages: ChatMessage[]): ChatMessage[] {
  const merged = mergeConsecutive(messages)
  while (merged.length > 0 && merged[0].role === 'assistant') {
    merged.shift()
  }
  if (merged.length === 0) {
    return [{ role: 'user', content: '(The customer has not sent a message yet.)' }]
  }
  return merged
}

/** One turn in Anthropic's shape: a plain string, or image blocks then the text. */
export function anthropicMessage(m: ChatMessage): { role: ChatMessage['role']; content: unknown } {
  if (!m.images?.length) return { role: m.role, content: m.content }
  return {
    role: m.role,
    content: [
      ...m.images.map((img) => ({
        type: 'image',
        source: { type: 'base64', media_type: img.mediaType, data: img.data },
      })),
      { type: 'text', text: m.content },
    ],
  }
}

/**
 * The system prompt as Anthropic blocks. The part before CACHE_BREAK (the business's
 * own long instructions, the same for every chat) is marked for prompt caching, so a
 * follow-up message within 5 minutes reads it at a tenth of the price; the rest (time,
 * tags, knowledge excerpts) changes per message and is sent as a plain block after it.
 */
export function anthropicSystem(systemPrompt: string): { type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }[] {
  const at = systemPrompt.indexOf(CACHE_BREAK)
  if (at < 0) return [{ type: 'text', text: systemPrompt }]
  const head = systemPrompt.slice(0, at).trim()
  const tail = systemPrompt.slice(at + CACHE_BREAK.length).trim()
  const blocks: { type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }[] = []
  if (head) blocks.push({ type: 'text', text: head, cache_control: { type: 'ephemeral' } })
  if (tail) blocks.push({ type: 'text', text: tail })
  return blocks.length ? blocks : [{ type: 'text', text: '' }]
}

/**
 * Sonnet 5.5 thinks before every answer by default at `high` effort, and that hidden
 * thinking is billed as output. A WhatsApp reply needs none of it: measured on the
 * FotoLama prompt, `between_tools` (no up-front thinking) at `low` effort cut output
 * tokens by ~58% with replies as good or better. Other models keep their defaults,
 * because `between_tools` is not a thinking type they all accept.
 */
export function anthropicReplyTuning(model: string): { thinking?: { type: 'between_tools' }; output_config?: { effort: 'low' } } {
  if (/^claude-sonnet-5-5(\b|$)/.test(model)) {
    return { thinking: { type: 'between_tools' }, output_config: { effort: 'low' } }
  }
  return {}
}

/**
 * Call Anthropic's Messages endpoint with the caller's own key.
 * Returns the raw assistant text + token usage (handoff parsing happens
 * in `generateReply`).
 */
export async function generateAnthropic(args: ProviderArgs): Promise<ProviderResult> {
  const { apiKey, model, systemPrompt, messages, timeoutMs } = args

  let res: Response
  try {
    res = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        system: anthropicSystem(systemPrompt),
        max_tokens: args.maxTokens ?? MAX_OUTPUT_TOKENS,
        messages: normalizeForAnthropic(messages).map(anthropicMessage),
        ...anthropicReplyTuning(model),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    throw toNetworkError(err)
  }

  if (!res.ok) {
    throw await providerHttpError('Anthropic', res)
  }

  const data = (await res.json().catch(() => null)) as AnthropicResponse | null
  // Both arrive as HTTP 200 with text that ends half way: never pass that on as a reply.
  if (data?.stop_reason === 'refusal') {
    throw new AiError(`Anthropic declined to answer (${data.stop_details?.category ?? 'no category'}).`, { code: 'refusal' })
  }
  if (data?.stop_reason === 'max_tokens') {
    throw new AiError('The answer was longer than the limit and was cut off.', { code: 'cut_off' })
  }
  const text = data?.content
    ?.filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
    .trim()
  if (!text) {
    throw new AiError('Anthropic returned an empty response.', {
      code: 'empty_response',
    })
  }
  // Anthropic reports input/output but no total — normalizeUsage sums.
  const usage = normalizeUsage({
    prompt: (data?.usage?.input_tokens ?? 0) + (data?.usage?.cache_read_input_tokens ?? 0) + (data?.usage?.cache_creation_input_tokens ?? 0),
    completion: data?.usage?.output_tokens,
  })
  if (data?.usage?.cache_read_input_tokens || data?.usage?.cache_creation_input_tokens) {
    console.info(`[ai anthropic] cache read ${data.usage.cache_read_input_tokens ?? 0}, written ${data.usage.cache_creation_input_tokens ?? 0}, uncached ${data.usage.input_tokens ?? 0}`)
  }
  return { text, usage }
}
