import { describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

// decrypt is identity in tests so we don't depend on real ciphertext.
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => `plain:${v}`,
}))

import { loadAiConfig } from './config'

function dbReturning(row: Record<string, unknown> | null): SupabaseClient {
  const chain = {
    from: () => chain,
    select: () => chain,
    eq: () => chain,
    maybeSingle: () => Promise.resolve({ data: row, error: null }),
  }
  return chain as unknown as SupabaseClient
}

const ROW = {
  provider: 'openai',
  model: 'gpt-x',
  api_key: 'enc-key',
  system_prompt: null,
  is_active: false,
  auto_reply_enabled: false,
  auto_reply_max_per_conversation: 3,
  embeddings_api_key: null,
}

describe('loadAiConfig requireActive', () => {
  it('returns null for an inactive config by default', async () => {
    expect(await loadAiConfig(dbReturning(ROW), 'acct')).toBeNull()
  })

  it('returns the config when requireActive is false (Playground path)', async () => {
    const config = await loadAiConfig(dbReturning(ROW), 'acct', {
      requireActive: false,
    })
    expect(config).not.toBeNull()
    expect(config!.provider).toBe('openai')
    expect(config!.apiKey).toBe('plain:enc-key')
  })

  it('returns null when there is no row', async () => {
    expect(
      await loadAiConfig(dbReturning(null), 'acct', { requireActive: false }),
    ).toBeNull()
  })
})

describe('loadAiConfig fallback', () => {
  const active = { ...ROW, is_active: true }

  it('is null when no fallback columns are set', async () => {
    expect((await loadAiConfig(dbReturning(active), 'acct'))!.fallback).toBeNull()
  })

  it('decrypts the fallback key alongside its provider and model', async () => {
    const c = await loadAiConfig(
      dbReturning({ ...active, fallback_provider: 'gemini', fallback_model: 'gemini-flash-latest', fallback_api_key: 'enc-g' }),
      'acct',
    )
    expect(c!.fallback).toEqual({ provider: 'gemini', model: 'gemini-flash-latest', apiKey: 'plain:enc-g' })
  })

  it('ignores a half-set fallback rather than calling a provider with no key', async () => {
    const c = await loadAiConfig(dbReturning({ ...active, fallback_provider: 'gemini', fallback_model: 'm' }), 'acct')
    expect(c!.fallback).toBeNull()
  })
})
