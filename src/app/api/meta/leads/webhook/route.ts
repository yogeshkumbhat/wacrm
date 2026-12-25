import crypto from 'node:crypto'
import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { ingestLead, leadsConfig } from '@/lib/meta-leads/ingest'
import { verifyMetaWebhookSignature } from '@/lib/whatsapp/webhook-signature'

export const maxDuration = 60

interface LeadgenBody {
  object?: string
  entry?: {
    id?: string
    changes?: { field?: string; value?: { leadgen_id?: string; page_id?: string } }[]
  }[]
}

function sameSecret(a: string, b: string): boolean {
  const hash = (s: string) => crypto.createHash('sha256').update(s).digest()
  return crypto.timingSafeEqual(hash(a), hash(b))
}

/** Meta's one-off check when the webhook address is saved. */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams
  const expected = process.env.META_LEADS_VERIFY_TOKEN?.trim()
  const challenge = params.get('hub.challenge')
  const token = params.get('hub.verify_token')
  if (!expected || !token || !challenge || params.get('hub.mode') !== 'subscribe' || !sameSecret(token, expected)) {
    return NextResponse.json({ error: 'Verification failed' }, { status: 403 })
  }
  return new Response(challenge, { headers: { 'Content-Type': 'text/plain' } })
}

/**
 * Works BEFORE answering, unlike the WhatsApp webhook: a lead is paid
 * for and Meta retries anything but a 200, so a failure has to be
 * visible to Meta or the lead is lost silently.
 */
export async function POST(request: Request) {
  const rawBody = await request.text()
  if (!verifyMetaWebhookSignature(rawBody, request.headers.get('x-hub-signature-256'))) {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }
  const config = leadsConfig()
  if (!config) {
    console.error('[meta-leads] META_LEADS_* is not configured, so Meta will retry')
    return NextResponse.json({ error: 'Not configured' }, { status: 503 })
  }

  let body: LeadgenBody
  try {
    body = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const ids = new Set<string>()
  for (const entry of body.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const { leadgen_id, page_id } = change.value ?? {}
      if (change.field !== 'leadgen' || !leadgen_id) continue
      if (String(page_id ?? entry.id) !== config.pageId) continue
      ids.add(String(leadgen_id))
    }
  }

  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
  let failed = 0
  for (const id of ids) {
    try {
      console.info(`[meta-leads] ${id}: ${await ingestLead(db, config, id)}`)
    } catch (err) {
      failed += 1
      console.error(`[meta-leads] ${id} failed:`, err)
    }
  }
  return failed
    ? NextResponse.json({ error: 'Some leads failed' }, { status: 500 })
    : NextResponse.json({ status: 'received' })
}
