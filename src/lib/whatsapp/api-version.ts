/**
 * Graph API version, from the environment.
 *
 * Was hard-coded as `v21.0` in meta-api.ts. Meta deprecates versions on
 * a rolling ~2-year schedule, and the failure when one lapses is every
 * call returning an error at once — a thing you want to fix by editing
 * an env var and restarting, not by editing source and redeploying.
 *
 * Server-side only: this is not NEXT_PUBLIC_, so it is read at runtime
 * and a change needs a restart rather than a rebuild.
 */

const DEFAULT_VERSION = 'v21.0'

/**
 * Meta versions are always `v<major>.<minor>`. Anything else is a typo
 * (`21.0`, `v21`, a trailing slash), and silently building a URL from
 * it produces 404s from Graph that look like a permissions problem.
 * Reject it here and fall back, loudly.
 */
export function normalizeApiVersion(raw: string | undefined): string {
  const trimmed = raw?.trim()
  if (!trimmed) return DEFAULT_VERSION
  if (!/^v\d+\.\d+$/.test(trimmed)) {
    console.warn(
      `[whatsapp] WHATSAPP_GRAPH_API_VERSION="${trimmed}" is not a Meta version ` +
        `(expected e.g. "v21.0") — falling back to ${DEFAULT_VERSION}`
    )
    return DEFAULT_VERSION
  }
  return trimmed
}

export const GRAPH_API_VERSION = normalizeApiVersion(
  process.env.WHATSAPP_GRAPH_API_VERSION
)

export const GRAPH_API_BASE = `https://graph.facebook.com/${GRAPH_API_VERSION}`
