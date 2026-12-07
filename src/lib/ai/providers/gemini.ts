import { AiError, type ProviderResult } from '../types'
import type { ProviderArgs } from './shared'
import { generateOpenAiCompatible } from './openai'

/** Google's OpenAI-compatible Chat Completions endpoint for Gemini. The
 *  key is a Gemini API key from Google AI Studio, sent as a Bearer token. */
export const GEMINI_URL =
  'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'

/**
 * Used when the configured model is busy or out of quota, in this order.
 * Measured 2026-12-03: Flash answered 503 "high demand" for minutes while
 * Flash-Lite answered in about a second. Measured 2026-12-08: on the free
 * tier each model has its OWN daily request quota (Flash 20, Flash-Lite 500),
 * and when both "latest" aliases ran out the bot fell silent for half a day
 * while gemini-3.5-flash and gemini-3.1-flash-lite still answered. So the
 * fallback is a chain of models with separate quotas, not one model.
 */
export const GEMINI_FALLBACK_MODEL = 'gemini-flash-lite-latest'
export const GEMINI_FALLBACK_CHAIN = [
  GEMINI_FALLBACK_MODEL,
  'gemini-3.5-flash',
  'gemini-3.1-flash-lite',
  'gemini-3.1-flash-lite-preview',
]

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
  const chain = [args.model, ...GEMINI_FALLBACK_CHAIN.filter((m) => m !== args.model)]
  const started = Date.now()
  // The configured model gets half the budget, the chain shares the rest.
  const firstBudget = chain.length > 1 ? Math.max(5_000, Math.floor(args.timeoutMs / 2)) : args.timeoutMs
  let lastErr: unknown
  for (let i = 0; i < chain.length; i++) {
    const left = args.timeoutMs - (Date.now() - started)
    if (i > 0 && left < 3_000) break
    if (i > 1) await new Promise((r) => setTimeout(r, GEMINI_RETRY_PAUSE_MS))
    try {
      return await call(args, chain[i], i === 0 ? firstBudget : Math.max(3_000, left))
    } catch (err) {
      // A wrong key fails the same way on every model: surface it.
      if (err instanceof AiError && err.code === 'invalid_key') throw err
      lastErr = err
      if (i + 1 < chain.length) {
        console.warn(
          `[ai gemini] ${chain[i]} failed (${err instanceof Error ? err.message.slice(0, 120) : 'error'}), trying ${chain[i + 1]}`,
        )
      }
    }
  }
  throw lastErr
}

/** Pause between fallback tries after the first. Exported for tests. */
export let GEMINI_RETRY_PAUSE_MS = 2_000
export function setGeminiRetryPauseForTests(ms: number) {
  GEMINI_RETRY_PAUSE_MS = ms
}
