-- Allow Google Gemini as a bring-your-own-key AI provider.
-- Widening only: every existing 'openai' / 'anthropic' row stays valid.
ALTER TABLE ai_configs DROP CONSTRAINT IF EXISTS ai_configs_provider_check;
ALTER TABLE ai_configs ADD CONSTRAINT ai_configs_provider_check
  CHECK (provider IN ('openai', 'anthropic', 'gemini'));

ALTER TABLE ai_usage_log DROP CONSTRAINT IF EXISTS ai_usage_log_provider_check;
ALTER TABLE ai_usage_log ADD CONSTRAINT ai_usage_log_provider_check
  CHECK (provider IN ('openai', 'anthropic', 'gemini'));

-- A sales conversation runs longer than a support answer: allow up to 50
-- bot replies per conversation (was 20). Widening only.
ALTER TABLE ai_configs DROP CONSTRAINT IF EXISTS ai_configs_auto_reply_max_per_conversation_check;
ALTER TABLE ai_configs ADD CONSTRAINT ai_configs_auto_reply_max_per_conversation_check
  CHECK (auto_reply_max_per_conversation BETWEEN 1 AND 50);
