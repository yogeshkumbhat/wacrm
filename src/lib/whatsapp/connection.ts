/**
 * Is this account's WhatsApp connection usable, and what may we say
 * about it?
 *
 * Exists because of a real failure: the account's `phone_number_id`
 * pointed at a Cloud API registration that had been removed on Meta's
 * side. The row still said `status: connected`, so every send dialled
 * Meta with a dead id and got a 400 back — once per attempt, per
 * automation, per broadcast recipient. The config being *present* is
 * not the same as the connection being *live*.
 *
 * Kept free of Supabase and fetch imports so the rules are testable
 * without a database or a network.
 */

/** The subset of `whatsapp_config` these checks need. */
export interface ConnectionRow {
  phone_number_id: string | null
  waba_id: string | null
  status: string | null
  access_token: string | null
  verify_token: string | null
  registered_at: string | null
  connected_at: string | null
}

export type NotSendableReason =
  | 'not_configured'
  | 'disconnected'
  | 'missing_phone_number_id'
  | 'missing_access_token'

/** Thrown by `assertSendable`. Carries a machine-readable reason. */
export class WhatsAppNotConnectedError extends Error {
  readonly reason: NotSendableReason
  constructor(reason: NotSendableReason, message: string) {
    super(message)
    this.name = 'WhatsAppNotConnectedError'
    this.reason = reason
  }
}

const MESSAGES: Record<NotSendableReason, string> = {
  not_configured:
    'WhatsApp is not configured for this account. Connect a number in Settings → WhatsApp.',
  disconnected:
    'The WhatsApp Cloud API connection is disconnected. Its phone number is no longer registered with Meta, so sending is disabled until it is reconnected.',
  missing_phone_number_id:
    'The stored WhatsApp configuration has no phone number ID.',
  missing_access_token:
    'The stored WhatsApp configuration has no access token.',
}

/**
 * Why this config cannot send, or null if it can.
 *
 * Deliberately does NOT call Meta. The point is to fail locally and
 * instantly rather than discover a dead number one 400 at a time — a
 * broadcast to 500 contacts should stop at the first check, not make
 * 500 doomed round trips.
 */
export function notSendableReason(
  config: ConnectionRow | null | undefined
): NotSendableReason | null {
  if (!config) return 'not_configured'
  if (config.status !== 'connected') return 'disconnected'
  if (!config.phone_number_id?.trim()) return 'missing_phone_number_id'
  if (!config.access_token?.trim()) return 'missing_access_token'
  return null
}

/** Human-readable explanation for a reason code. */
export function describeNotSendable(reason: NotSendableReason): string {
  return MESSAGES[reason]
}

export function isSendable(config: ConnectionRow | null | undefined): boolean {
  return notSendableReason(config) === null
}

/** Throws `WhatsAppNotConnectedError` unless the connection can send. */
export function assertSendable(
  config: ConnectionRow | null | undefined
): asserts config is ConnectionRow {
  const reason = notSendableReason(config)
  if (reason) throw new WhatsAppNotConnectedError(reason, MESSAGES[reason])
}

// ============================================================
// Status, for the settings UI and GET /api/whatsapp/status
// ============================================================

export type TokenStatus = 'present' | 'missing'
export type CoexistenceStatus = 'not_active' | 'active'

export interface ConnectionStatus {
  /** True only when Cloud API can actually send right now. */
  connected: boolean
  cloudApiConnected: boolean
  /**
   * 🔴 Always 'not_active' today, and it is NOT a guess about the
   * phone: coexistence state is only knowable once onboarded through
   * Embedded Signup, which requires Tech Provider status we do not
   * have. See `blocker`.
   */
  coexistenceActive: boolean
  phoneNumber: string | null
  displayName: string | null
  wabaId: string | null
  phoneNumberId: string | null
  /** Whether a verify token is stored — NOT whether Meta can reach us. */
  webhookConfigured: boolean
  tokenStatus: TokenStatus
  /** Populated only when something blocks the connection. */
  blocker: string | null
  /**
   * The WhatsApp Business *app* is not queryable through any API we
   * hold, so this is never inferred — it is whatever an operator
   * recorded, and 'unknown' until then.
   */
  businessAppState: 'unknown' | 'manually_recorded_active'
}

export interface StatusInput extends ConnectionRow {
  /** From Meta, when a live lookup succeeded. Never invented. */
  phoneNumber?: string | null
  displayName?: string | null
  businessAppState?: ConnectionStatus['businessAppState']
  /** Set when a known external prerequisite blocks progress. */
  blocker?: string | null
}

export function describeConnection(
  config: StatusInput | null | undefined
): ConnectionStatus {
  const reason = notSendableReason(config)
  const cloudApiConnected = reason === null

  return {
    connected: cloudApiConnected,
    cloudApiConnected,
    coexistenceActive: false,
    phoneNumber: config?.phoneNumber ?? null,
    displayName: config?.displayName ?? null,
    wabaId: config?.waba_id ?? null,
    phoneNumberId: config?.phone_number_id ?? null,
    webhookConfigured: Boolean(config?.verify_token?.trim()),
    tokenStatus: config?.access_token?.trim() ? 'present' : 'missing',
    blocker: config?.blocker ?? (reason ? MESSAGES[reason] : null),
    businessAppState: config?.businessAppState ?? 'unknown',
  }
}
