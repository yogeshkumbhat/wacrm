/**
 * What the inbox shows for a WhatsApp message that carries no text we can
 * display. Before this, the raw Meta type was printed in brackets, so a
 * Business App number's history import filled threads with "[errors]" and
 * "[media_placeholder]", which read as a CRM fault rather than as what they
 * are: content WhatsApp did not hand over. Each label says where the
 * original is, because for a Coexistence number it is always still on the
 * phone.
 */

export interface MetaMessageError {
  code?: number
  title?: string
  message?: string
}

const LABELS: Record<string, string> = {
  // History item Meta could not share (e.g. 131060 "currently unavailable").
  errors: 'Message not available here. WhatsApp did not share it; open the chat on the phone to read it.',
  // History media: Meta sends files only for the last 14 days before onboarding.
  media_placeholder: 'Photo, video or voice note. WhatsApp did not share the file; it is on the phone.',
  audio: 'Voice note',
  sticker: 'Sticker',
  gif: 'GIF',
  contacts: 'Shared a contact card',
  poll_creation: 'Created a poll',
  poll_update: 'Voted in a poll',
  group_invite: 'Sent a group invite',
  order: 'Sent an order',
  product: 'Shared a product',
  pin: 'Pinned a message',
  keep_in_chat: 'Kept a disappearing message',
  link_preview: 'Shared a link',
  edit: 'Edited an earlier message',
  revoke: 'This message was deleted',
}

export const DELETED_TEXT = LABELS.revoke

export function placeholderText(type: string, errors?: MetaMessageError[] | null): string {
  if (type === 'unsupported' && errors?.length) {
    const e = errors[0]
    if (e.code === 131060) return LABELS.errors
    return `Message type WhatsApp does not pass to the CRM${e.title ? ` (${e.title})` : ''}. It is on the phone.`
  }
  return LABELS[type] ?? `Message type WhatsApp does not pass to the CRM (${type}). It is on the phone.`
}
