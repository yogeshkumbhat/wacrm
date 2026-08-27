/**
 * VAPID configuration for Web Push.
 *
 * Keys are PER INSTANCE and generated once (`npx web-push generate-vapid-keys`).
 * They are an identity, not a rotation-friendly secret: every existing
 * subscription is bound to the public key it was created with, so
 * changing them silently invalidates every device already subscribed.
 * Generate once, keep them, and treat losing the private key as
 * "everyone re-enables notifications".
 *
 * 🔴 The PUBLIC key is NEXT_PUBLIC_ and therefore compiled in — a
 * change needs a full redeploy, not a restart. The private key is
 * runtime.
 *
 * Push is entirely optional: with no keys set, `pushConfigured()` is
 * false and every send path early-exits. An instance that never sets
 * them behaves exactly as it did before this feature.
 */

export const VAPID_PUBLIC_KEY = (
  process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ?? ""
).trim();

/** Server-only. Never referenced from a client component. */
export function vapidPrivateKey(): string {
  return (process.env.VAPID_PRIVATE_KEY ?? "").trim();
}

/**
 * `mailto:` or an https URL identifying the sender, per RFC 8292.
 * Push services use it to contact an operator whose sends are
 * misbehaving; a wrong value can get an instance rate-limited rather
 * than warned.
 */
export function vapidSubject(): string {
  const configured = (process.env.VAPID_SUBJECT ?? "").trim();
  return configured || "mailto:admin@example.com";
}

export function pushConfigured(): boolean {
  return Boolean(VAPID_PUBLIC_KEY && vapidPrivateKey());
}
