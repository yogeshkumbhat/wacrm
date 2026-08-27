import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { pushConfigured, VAPID_PUBLIC_KEY } from '@/lib/push/vapid'

// Web Push subscriptions for the caller's browser.
//
//   GET    — is push available on this instance, and the public key
//   POST   — save (or refresh) this browser's subscription
//   DELETE — forget it
//
// Deliberately written through the RLS-scoped user client rather than
// service_role: a push endpoint is a capability to buzz someone's
// phone, and the policy on push_subscriptions restricts every row to
// its own user. Using the admin client here would quietly widen that.

export async function GET() {
  try {
    await getCurrentAccount()
    // The client needs the public key to call pushManager.subscribe().
    // It is public by design — it identifies us to the push service.
    return NextResponse.json({
      configured: pushConfigured(),
      publicKey: pushConfigured() ? VAPID_PUBLIC_KEY : null,
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function POST(request: Request) {
  let ctx
  try {
    ctx = await getCurrentAccount()
  } catch (err) {
    return toErrorResponse(err)
  }

  if (!pushConfigured()) {
    // 503 rather than 500: the instance is fine, the feature simply
    // has no VAPID keys, and the client should stop asking.
    return NextResponse.json(
      { error: 'Push is not configured on this instance' },
      { status: 503 }
    )
  }

  const body = await request.json().catch(() => null)
  const endpoint = typeof body?.endpoint === 'string' ? body.endpoint.trim() : ''
  const p256dh = typeof body?.keys?.p256dh === 'string' ? body.keys.p256dh : ''
  const auth = typeof body?.keys?.auth === 'string' ? body.keys.auth : ''

  if (!endpoint || !p256dh || !auth) {
    return NextResponse.json(
      { error: 'endpoint and keys.p256dh / keys.auth are required' },
      { status: 400 }
    )
  }
  // Endpoints are https URLs minted by the push service. Anything else
  // is a client bug or someone probing; refuse rather than store it.
  if (!/^https:\/\//i.test(endpoint)) {
    return NextResponse.json({ error: 'endpoint must be https' }, { status: 400 })
  }

  // Upsert on `endpoint`: the same browser re-subscribing (after a
  // permission reset, or a key rotation by the push service) must
  // REPLACE its row. Insert-only would fan one message out to N
  // duplicate rows and buzz the device N times.
  const { error } = await ctx.supabase
    .from('push_subscriptions')
    .upsert(
      {
        account_id: ctx.accountId,
        user_id: ctx.userId,
        endpoint,
        p256dh,
        auth,
        user_agent: request.headers.get('user-agent')?.slice(0, 400) ?? null,
      },
      { onConflict: 'endpoint' }
    )

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}

export async function DELETE(request: Request) {
  let ctx
  try {
    ctx = await getCurrentAccount()
  } catch (err) {
    return toErrorResponse(err)
  }

  const body = await request.json().catch(() => null)
  const endpoint = typeof body?.endpoint === 'string' ? body.endpoint.trim() : ''
  if (!endpoint) {
    return NextResponse.json({ error: 'endpoint is required' }, { status: 400 })
  }

  // RLS confines this to the caller's own rows, so an endpoint that
  // belongs to someone else simply matches nothing.
  const { error } = await ctx.supabase
    .from('push_subscriptions')
    .delete()
    .eq('endpoint', endpoint)

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
