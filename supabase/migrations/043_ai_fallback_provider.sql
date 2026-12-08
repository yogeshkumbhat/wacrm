-- A second provider the bot falls back to when the primary fails (bad key,
-- rate limit, outage, timeout), so a customer is never left unanswered.
-- All three are null together (no fallback) or set together. Additive only.
ALTER TABLE ai_configs ADD COLUMN IF NOT EXISTS fallback_provider TEXT
  CHECK (fallback_provider IS NULL OR fallback_provider IN ('openai', 'anthropic', 'gemini'));
ALTER TABLE ai_configs ADD COLUMN IF NOT EXISTS fallback_model TEXT;
-- AES-256-GCM, same ENCRYPTION_KEY as api_key.
ALTER TABLE ai_configs ADD COLUMN IF NOT EXISTS fallback_api_key TEXT;
