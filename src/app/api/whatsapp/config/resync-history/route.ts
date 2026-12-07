import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { decrypt } from '@/lib/whatsapp/encryption'
import { requestCoexistenceSync } from '@/lib/whatsapp/meta-api'

/**
 * POST /api/whatsapp/config/resync-history
 *
 * Ask Meta again for a Business App number's contacts and chat history,
 * using the token already saved, so an admin does not have to paste the
 * token back in just to re-run the request. Meta decides whether to
 * honour it (it normally allows one history sync per number, inside 24
 * hours of onboarding); its answer is returned as-is so the admin reads
 * Meta's reason rather than a guess. Rows that hold only a placeholder
 * are filled in by the webhook when the real messages arrive.
 */
export async function POST() {
  const supabase = await createClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const { data: profile } = await supabase
    .from('profiles')
    .select('account_id, account_role')
    .eq('user_id', user.id)
    .maybeSingle()
  if (!profile?.account_id) {
    return NextResponse.json({ error: 'Your profile is not linked to an account.' }, { status: 400 })
  }
  if (!['owner', 'admin'].includes(String(profile.account_role))) {
    return NextResponse.json({ error: 'Only an owner or admin can request history.' }, { status: 403 })
  }

  const { data: config } = await supabase
    .from('whatsapp_config')
    .select('phone_number_id, access_token')
    .eq('account_id', profile.account_id)
    .maybeSingle()
  if (!config?.access_token || !config.phone_number_id) {
    return NextResponse.json({ error: 'No WhatsApp number is connected.' }, { status: 400 })
  }

  let accessToken: string
  try {
    accessToken = decrypt(config.access_token)
  } catch {
    return NextResponse.json({ error: 'The saved token cannot be read. Save the configuration again.' }, { status: 500 })
  }

  const results: Record<string, { ok: boolean; detail: string }> = {}
  for (const syncType of ['smb_app_state_sync', 'history'] as const) {
    try {
      const requestId = await requestCoexistenceSync({ phoneNumberId: config.phone_number_id, accessToken, syncType })
      results[syncType] = { ok: true, detail: requestId ?? 'accepted' }
    } catch (err) {
      results[syncType] = { ok: false, detail: err instanceof Error ? err.message : String(err) }
    }
  }
  console.log('[coexistence] resync requested', JSON.stringify(results))
  return NextResponse.json({ ok: results.history.ok, results })
}
