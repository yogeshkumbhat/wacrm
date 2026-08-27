/**
 * What a push notification says, and where tapping it goes.
 *
 * Kept pure and free of any Supabase or web-push import so the part
 * that is easy to get subtly wrong — truncation, media labels, the
 * deep link, the collapse key — is testable without a browser, a
 * database or a push service.
 */

/** The JSON the service worker receives in its `push` event. */
export interface PushPayload {
  title: string;
  body: string;
  /** In-app path to open on tap. */
  url: string;
  /**
   * Collapse key. Two messages from the same conversation REPLACE each
   * other on the lock screen rather than stacking, so a customer
   * sending six lines produces one notification, not six.
   */
  tag: string;
}

/**
 * Lock screens truncate anyway, and a long body pushes the sender's
 * name out of view on Android. Cut it ourselves so the ellipsis is
 * deliberate rather than the OS's.
 */
const MAX_BODY = 120;

/**
 * Non-text messages have no text to show. A label beats an empty body,
 * which several platforms render as a blank notification.
 */
const MEDIA_LABELS: Record<string, string> = {
  image: "📷 Photo",
  video: "🎥 Video",
  audio: "🎤 Voice message",
  document: "📎 Document",
  sticker: "🏷️ Sticker",
  location: "📍 Location",
  contacts: "👤 Contact card",
  interactive: "💬 Reply",
  button: "💬 Reply",
  order: "🛒 Order",
  unknown: "New message",
};

export function truncate(text: string, max = MAX_BODY): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  // Break on a word boundary when one is close to the limit, so we
  // don't cut mid-word for the sake of three characters.
  const cut = clean.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace >= max - 20 ? cut.slice(0, lastSpace) : cut).trimEnd() + "…";
}

/**
 * A phone number is a poor notification title but it is better than
 * "Unknown". Kept as-is rather than reformatted: the number the CRM
 * stored is the number the user will recognise from the Inbox list.
 */
export function displayName(
  contactName: string | null | undefined,
  contactPhone: string | null | undefined,
): string {
  const name = contactName?.trim();
  if (name) return name;
  const phone = contactPhone?.trim();
  if (phone) return phone.startsWith("+") ? phone : `+${phone}`;
  return "New message";
}

export function buildInboundPayload(input: {
  contactName?: string | null;
  contactPhone?: string | null;
  contentType?: string | null;
  text?: string | null;
  conversationId: string;
}): PushPayload {
  const { contactName, contactPhone, contentType, text, conversationId } = input;

  const trimmed = text?.trim();
  const body = trimmed
    ? truncate(trimmed)
    : (MEDIA_LABELS[contentType ?? "unknown"] ?? MEDIA_LABELS.unknown);

  return {
    title: displayName(contactName, contactPhone),
    body,
    // The Inbox reads `?c=<id>` as its deep link (inbox/page.tsx).
    url: `/inbox?c=${encodeURIComponent(conversationId)}`,
    tag: `conversation-${conversationId}`,
  };
}
