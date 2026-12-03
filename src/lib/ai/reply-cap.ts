import { decrypt } from '@/lib/whatsapp/encryption'
import { verifyPhoneNumber } from '@/lib/whatsapp/meta-api'

/**
 * What the bot says when it has used up its replies in one conversation.
 * Going silent mid-chat reads as broken, so it closes with a way to reach
 * a person: the business's own WhatsApp number, written as plain digits
 * so WhatsApp makes it tappable (call or chat).
 */
export function capReachedMessage(displayNumber: string | null): string {
  return displayNumber
    ? `For further queries, call us on ${displayNumber}. Happy to help you on a call.`
    : 'For further queries, someone from our team will reach out to you shortly.'
}

/** The account's WhatsApp number as Meta displays it, e.g. "+91 92253 49113". */
export async function businessDisplayNumber(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
  accountId: string,
): Promise<string | null> {
  try {
    const { data } = await db
      .from('whatsapp_config')
      .select('phone_number_id, access_token')
      .eq('account_id', accountId)
      .maybeSingle()
    if (!data?.phone_number_id || !data?.access_token) return null
    const info = await verifyPhoneNumber({
      phoneNumberId: data.phone_number_id,
      accessToken: decrypt(data.access_token),
    })
    const n = (info as { display_phone_number?: string }).display_phone_number
    if (!n) return null
    return n.startsWith('+') ? n : `+${n}`
  } catch {
    return null
  }
}
