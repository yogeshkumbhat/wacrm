import { humanizeReply, onlyTheReply } from './plain-text'
import { dropLinkWarning, dropOneNightOffer, dropRepeatedKandyOffer, fixMoney, lostStopFault, nightsSumFault, passedStartFault, planDaysFault, smallHoldFault, templeFault } from './plan-days'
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
    const ask = (prompt: string) => callProvider(config.provider, config.model, config.apiKey, prompt, messages)
    let result = await ask(systemPrompt)
    const fault = [passedStartFault(result.text), nightsSumFault(result.text), planDaysFault(result.text), templeFault(result.text), lostStopFault(result.text, messages)].filter(Boolean).join('\n')
    const hold = smallHoldFault(result.text, messages)
    if (fault || hold) {
      // Written once more with what was wrong named. If that fails, the first answer still goes out.
      const again = await ask(`${systemPrompt}${fault ? `\n\nTHE DAYS OF THIS PLAN\nKeep the number of nights the customer asked for, and give every day line its right place.\n${fault}` : ''}${hold ? `\n\nYOUR LAST ANSWER\n${hold}` : ''}\nSay nothing about this check.`).catch(() => null)
      if (again) result = { text: again.text, usage: addUsage(result.usage, again.usage) }
    }
    return { ...parseGeneration([dropRepeatedKandyOffer, dropLinkWarning, dropOneNightOffer, fixMoney].reduce((t, check) => check(t, messages), result.text), result.usage), provider: config.provider, model: config.model }
  } catch (err) {
    // A declined request is not an outage: a person answers, not another model.
    if (err instanceof AiError && err.code === 'refusal') {
      console.warn(`[ai] ${config.provider}/${config.model}: ${err.message} Handing over to a person.`)
      return { text: '', handoff: true, usage: null, provider: config.provider, model: config.model }
    }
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

const addUsage = (a: AiUsage | null, b: AiUsage | null): AiUsage | null =>
  a && b
    ? {
        promptTokens: a.promptTokens + b.promptTokens,
        completionTokens: a.completionTokens + b.completionTokens,
        totalTokens: a.totalTokens + b.totalTokens,
      }
    : (a ?? b)

/**
 * The model's text exactly as written, for structured jobs (JSON) where
 * `humanizeReply` and the handoff sentinel must not touch the output.
 * Same provider and fallback rules as `generateReply`.
 */
export async function generateRaw(
  args: GenerateArgs & { maxTokens: number; timeoutMs: number },
): Promise<{ text: string; usage: AiUsage | null; provider: AiProvider; model: string }> {
  const { config, systemPrompt, messages, maxTokens, timeoutMs } = args
  const call = async (c: { provider: AiProvider; model: string; apiKey: string }) => ({
    ...(await callProvider(c.provider, c.model, c.apiKey, systemPrompt, messages, { maxTokens, timeoutMs })),
    provider: c.provider,
    model: c.model,
  })
  try {
    return await call(config)
  } catch (err) {
    if (!config.fallback || !(err instanceof AiError) || err.code === 'unsupported_provider' || err.code === 'refusal') throw err
    return call(config.fallback)
  }
}

async function callProvider(
  provider: AiProvider,
  model: string,
  apiKey: string,
  systemPrompt: string,
  messages: ChatMessage[],
  limits: { maxTokens?: number; timeoutMs?: number } = {},
): Promise<{ text: string; usage: AiUsage | null }> {
  const providerArgs = {
    apiKey,
    model,
    systemPrompt: provider === 'anthropic' ? systemPrompt : withoutCacheBreak(systemPrompt),
    messages,
    timeoutMs: limits.timeoutMs ?? aiRequestTimeoutMs(),
    maxTokens: limits.maxTokens,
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
  // "[[HANDOFF]] is not needed here." is the model talking about the marker, not using it.
  raw = raw.split('\n').filter((l) => !(l.includes(HANDOFF_SENTINEL) && /^[\s.,:]*(is |was )?not (needed|required|necessary)\b/i.test(l.split(HANDOFF_SENTINEL)[1]))).join('\n')
  const ignore = raw.includes(IGNORE_SENTINEL)
  const handoff = !ignore && raw.includes(HANDOFF_SENTINEL)
  const text = ignore ? '' : humanizeReply(onlyTheReply(raw.split(HANDOFF_SENTINEL).join('').trim()))
  return ignore ? { text, handoff, ignore, usage } : { text, handoff, usage }
}
