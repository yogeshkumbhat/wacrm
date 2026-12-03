import { AiError, type ProviderResult } from '../types'
import type { ProviderArgs } from './shared'
import { generateOpenAiCompatible } from './openai'

/** Google's OpenAI-compatible Chat Completions endpoint for Gemini. The
 *  key is a Gemini API key from Google AI Studio, sent as a Bearer token. */
export const GEMINI_URL =
  'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'

/**
 * Used when the configured model is busy. Measured 2026-12-03: every
 * Flash model answered 503 "high demand" for minutes at a time while
 * Flash-Lite answered in about a second — and a customer waiting on
 * WhatsApp is better served by a quick good reply than by none.
 */
export const GEMINI_FALLBACK_MODEL = 'gemini-flash-lite-latest'

function call(args: ProviderArgs, model: string, timeoutMs: number) {
  return generateOpenAiCompatible(
    { ...args, model, timeoutMs },
    {
      url: GEMINI_URL,
      label: 'Gemini',
      tokenParam: 'max_tokens',
      // A chat reply needs little reasoning; Gemini's default thinking
      // budget made a single reply take over a minute.
      extraBody: { reasoning_effort: 'low' },
    },
  )
}

export async function generateGemini(args: ProviderArgs): Promise<ProviderResult> {
  if (args.model === GEMINI_FALLBACK_MODEL) return call(args, args.model, args.timeoutMs)
  // Leave the fallback half the budget.
  const firstBudget = Math.max(5_000, Math.floor(args.timeoutMs / 2))
  try {
    return await call(args, args.model, firstBudget)
  } catch (err) {
    // A wrong key fails the same way on every model — surface it.
    if (err instanceof AiError && err.code === 'invalid_key') throw err
    console.warn(
      `[ai gemini] ${args.model} failed (${err instanceof Error ? err.message.slice(0, 120) : 'error'}) — falling back to ${GEMINI_FALLBACK_MODEL}`,
    )
    return call(args, GEMINI_FALLBACK_MODEL, Math.max(5_000, args.timeoutMs - firstBudget))
  }
}
