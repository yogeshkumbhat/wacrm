// ============================================================
// Shared types for the AI reply assistant (bring-your-own-key).
//
// One small provider-agnostic surface so the inbox draft route and the
// inbound auto-reply bot both talk to `generateReply` without caring
// whether the account is on OpenAI or Anthropic.
// ============================================================

export type AiProvider = 'openai' | 'anthropic' | 'gemini'

/**
 * Account AI setup, decrypted and ready to use. Produced by
 * `loadAiConfig` — `apiKey` is the plaintext BYO provider key
 * (stored AES-256-GCM-encrypted at rest).
 */
export interface AiConfig {
  provider: AiProvider
  model: string
  apiKey: string
  systemPrompt: string | null
  isActive: boolean
  autoReplyEnabled: boolean
  autoReplyMaxPerConversation: number
  /** Where auto-reply hands a conversation off when the model bails: an
   *  agent's `auth.users.id`, or null to leave it unassigned (drop into
   *  the shared queue). */
  handoffAgentId: string | null
  /** Optional OpenAI-compatible key for embeddings. When set, the
   *  knowledge base is embedded and semantic retrieval turns on; when
   *  null, retrieval falls back to lexical full-text search. */
  embeddingsApiKey: string | null
  /** When the account first configured AI (`ai_configs.created_at`). The
   *  coexistence audience gate treats contacts older than this as personal. */
  configuredAt?: string | null
  /** A second provider tried when the primary call fails (key, quota,
   *  outage, timeout). Null when none is configured. */
  fallback?: AiFallback | null
}

/** The decrypted fallback provider. */
export interface AiFallback {
  provider: AiProvider
  model: string
  apiKey: string
}

/** A photo the customer sent, already downloaded, ready for a vision model. */
export interface ChatImage {
  /** image/jpeg · image/png · image/gif · image/webp — what every provider accepts. */
  mediaType: string
  /** Base64 bytes. Sent inline because the stored URL may be a proxy only we can read. */
  data: string
}

/** A single conversation turn in the shape both providers accept. */
export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
  /** Customer photos in this turn. Only ever set on `user` turns. */
  images?: ChatImage[]
}

/**
 * Token counts for one provider call, normalized across OpenAI
 * (`prompt`/`completion`) and Anthropic (`input`/`output`). Null when
 * the provider didn't return usage. Logged to `ai_usage_log`.
 */
export interface AiUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

/** Raw text + usage a provider adapter returns before handoff parsing. */
export interface ProviderResult {
  text: string
  usage: AiUsage | null
}

/** Outcome of a generation call. */
export interface GenerateResult {
  /** The reply text, with any handoff sentinel stripped. */
  text: string
  /** True when the model asked to hand off to a human (auto-reply mode). */
  handoff: boolean
  /** The model judged the latest inbound an automatic reply from the
   *  other side's WhatsApp Business app: send nothing, change nothing. */
  ignore?: boolean
  /** Provider token usage for this call, or null when unavailable. */
  usage: AiUsage | null
  /** Which provider/model actually answered (the fallback's when the
   *  primary failed). Absent only from parseGeneration's direct callers. */
  provider?: AiProvider
  model?: string
}

/**
 * Typed error for every AI failure mode. `status` maps cleanly to an
 * HTTP response in the draft route; `code` lets the UI/tests branch
 * (invalid_key vs rate_limited vs timeout, etc.).
 */
export class AiError extends Error {
  readonly code: string
  readonly status: number
  constructor(message: string, opts: { code?: string; status?: number } = {}) {
    super(message)
    this.name = 'AiError'
    this.code = opts.code ?? 'ai_error'
    this.status = opts.status ?? 502
  }
}
