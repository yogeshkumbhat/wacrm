import { humanizeReply } from './plain-text'
import { IGNORE_SENTINEL } from './auto-message'
import {
  AiError,
  type AiConfig,
  type AiProvider,
  type AiUsage,
  type ChatMessage,
  type GenerateResult,
} from './types'
import { HANDOFF_SENTINEL, aiRequestTimeoutMs, withoutCacheBreak } from './defaults'
import { generateOpenAi } from './providers/openai'
import { generateAnthropic } from './providers/anthropic'
import { generateGemini } from './providers/gemini'

export interface GenerateArgs {
  config: AiConfig
  /** Fully-built system prompt (see `buildSystemPrompt`). */
  systemPrompt: string
  /** Recent conversation turns, oldest first. */
  messages: ChatMessage[]
}

/**
 * Generate the next reply from the account's configured provider.
 * Dispatches to the right adapter, then parses the handoff sentinel out
 * of the raw text. Throws `AiError` on any provider/network failure.
 */
export async function generateReply(args: GenerateArgs): Promise<GenerateResult> {
  const { config, systemPrompt, messages } = args
  try {
    const result = await callProvider(config.provider, config.model, config.apiKey, systemPrompt, messages)
    return { ...parseGeneration(result.text, result.usage), provider: config.provider, model: config.model }
  } catch (err) {
    const fb = config.fallback
    // Only a provider failure falls back; a config mistake on our side
    // (unsupported provider) would fail the same way twice.
    if (!fb || !(err instanceof AiError) || err.code === 'unsupported_provider') throw err
    console.warn(
      `[ai] ${config.provider}/${config.model} failed (${err.code}: ${err.message}); falling back to ${fb.provider}/${fb.model}`,
    )
    const result = await callProvider(fb.provider, fb.model, fb.apiKey, systemPrompt, messages)
    return { ...parseGeneration(result.text, result.usage), provider: fb.provider, model: fb.model }
  }
}

async function callProvider(
  provider: AiProvider,
  model: string,
  apiKey: string,
  systemPrompt: string,
  messages: ChatMessage[],
): Promise<{ text: string; usage: AiUsage | null }> {
  const providerArgs = {
    apiKey,
    model,
    systemPrompt: provider === 'anthropic' ? systemPrompt : withoutCacheBreak(systemPrompt),
    messages,
    timeoutMs: aiRequestTimeoutMs(),
  }
  let result: { text: string; usage: AiUsage | null }
  switch (provider) {
    case 'openai':
      result = await generateOpenAi(providerArgs)
      break
    case 'anthropic':
      result = await generateAnthropic(providerArgs)
      break
    case 'gemini':
      result = await generateGemini(providerArgs)
      break
    default:
      throw new AiError(`Unsupported AI provider: ${provider}`, {
        code: 'unsupported_provider',
        status: 400,
      })
  }
  return result
}

/**
 * Split the raw model output into `{ text, handoff, usage }`. The
 * sentinel can appear alone or trailing a partial reply; either way we
 * treat the turn as a handoff and strip the marker from any remaining
 * text. `usage` is passed straight through (null when the provider
 * didn't report it).
 */
export function parseGeneration(
  raw: string,
  usage: AiUsage | null = null,
): GenerateResult {
  const ignore = raw.includes(IGNORE_SENTINEL)
  const handoff = !ignore && raw.includes(HANDOFF_SENTINEL)
  const text = ignore ? '' : humanizeReply(raw.split(HANDOFF_SENTINEL).join('').trim())
  return ignore ? { text, handoff, ignore, usage } : { text, handoff, usage }
}
