import { AiError, type ChatMessage, type ProviderResult } from '../types'
import { MAX_OUTPUT_TOKENS } from '../defaults'
import {
  mergeConsecutive,
  normalizeUsage,
  providerHttpError,
  toNetworkError,
  type ProviderArgs,
} from './shared'

const OPENAI_URL = 'https://api.openai.com/v1/chat/completions'

interface OpenAiResponse {
  choices?: { message?: { content?: string }; finish_reason?: string }[]
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
  }
}

/**
 * Call OpenAI's Chat Completions endpoint with the caller's own key.
 * Returns the raw assistant text + token usage (handoff parsing happens
 * in `generateReply`).
 */
export async function generateOpenAi(args: ProviderArgs): Promise<ProviderResult> {
  return generateOpenAiCompatible(args, {
    url: OPENAI_URL,
    label: 'OpenAI',
    tokenParam: 'max_completion_tokens',
  })
}

/** One turn in Chat Completions shape; photos become data-URL `image_url` parts. */
export function openAiMessage(m: ChatMessage): { role: ChatMessage['role']; content: unknown } {
  if (!m.images?.length) return { role: m.role, content: m.content }
  return {
    role: m.role,
    content: [
      { type: 'text', text: m.content },
      ...m.images.map((img) => ({
        type: 'image_url',
        image_url: { url: `data:${img.mediaType};base64,${img.data}` },
      })),
    ],
  }
}

/** Anything that speaks OpenAI's Chat Completions shape (OpenAI itself,
 *  Gemini's OpenAI-compatible endpoint). `tokenParam` differs: OpenAI's
 *  newer models want `max_completion_tokens`, Gemini wants `max_tokens`. */
export async function generateOpenAiCompatible(
  args: ProviderArgs,
  opts: {
    url: string
    label: string
    tokenParam: 'max_completion_tokens' | 'max_tokens'
    /** Provider-specific request fields (e.g. Gemini's `reasoning_effort`). */
    extraBody?: Record<string, unknown>
  },
): Promise<ProviderResult> {
  const { apiKey, model, systemPrompt, messages, timeoutMs } = args

  let res: Response
  try {
    res = await fetch(opts.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          ...mergeConsecutive(messages).map(openAiMessage),
        ],
        [opts.tokenParam]: args.maxTokens ?? MAX_OUTPUT_TOKENS,
        ...(opts.extraBody ?? {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    throw toNetworkError(err)
  }

  if (!res.ok) {
    throw await providerHttpError(opts.label, res)
  }

  const data = (await res.json().catch(() => null)) as OpenAiResponse | null
  const raw = data?.choices?.[0]?.message?.content
  const text =
    typeof raw === 'string' && data?.choices?.[0]?.finish_reason === 'length' ? dropCutLine(raw) : raw
  if (!text || typeof text !== 'string' || !text.trim()) {
    throw new AiError(`${opts.label} returned an empty response.`, {
      code: 'empty_response',
    })
  }
  const usage = normalizeUsage({
    prompt: data?.usage?.prompt_tokens,
    completion: data?.usage?.completion_tokens,
    total: data?.usage?.total_tokens,
  })
  return { text, usage }
}

/**
 * A reply cut off by the token limit ends mid-sentence, once mid-link
 * (2026-12-08: a proposal URL sent as "https://crm.fotolama.com/supabase/storage/v").
 * Keep only the complete lines; a reply with no complete line stays empty
 * and is refused as an empty response. Exported for tests.
 */
export function dropCutLine(text: string): string {
  const i = text.trimEnd().lastIndexOf('\n')
  return i < 0 ? '' : text.slice(0, i).trimEnd()
}
