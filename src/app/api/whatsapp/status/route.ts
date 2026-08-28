import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { describeConnection } from '@/lib/whatsapp/connection'

// GET /api/whatsapp/status — safe connection state for the settings UI.
//
// 🔴 Returns NO secrets. Not the access token, not the verify token,
// not even their lengths. `describeConnection` reduces the row to
// booleans and public identifiers, and a test asserts the ciphertext
// never appears in the output.
//
// Deliberately does not call Meta. This is the endpoint a settings
// page polls; making it a Graph round trip would put an external
// dependency (and Meta's rate limits) on rendering a page. Live
// verification stays where it belongs — the explicit "Verify with
// Meta" action.

/** Known external prerequisite blocking WhatsApp Business App Coexistence. */
const COEXISTENCE_BLOCKER =
  'WhatsApp Business App Coexistence requires Meta Tech Provider or Solution Partner status, ' +
  'which this app does not yet have. Until then the number cannot be onboarded through ' +
  'Embedded Signup without deregistering it from the WhatsApp Business app.'

export async function GET() {
  try {
    const { supabase, accountId } = await getCurrentAccount()

    // RLS scopes this to the caller's account; `maybeSingle` because a
    // brand-new account legitimately has no row yet.
    const { data: config } = await supabase
      .from('whatsapp_config')
      .select(
        'phone_number_id, waba_id, status, access_token, verify_token, registered_at, connected_at'
      )
      .eq('account_id', accountId)
      .maybeSingle()

    const status = describeConnection(config)

    return NextResponse.json({
      ...status,
      // Surfaced separately from `blocker` (which describes the local
      // connection) because this one is about a Meta-side prerequisite
      // and does not change when the connection is fixed.
      coexistenceBlocker: COEXISTENCE_BLOCKER,
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}
