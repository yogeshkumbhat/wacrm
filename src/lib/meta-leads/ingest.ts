import type { SupabaseClient } from '@supabase/supabase-js'
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe'
import { attachNamedTag } from '@/lib/ai/contact-tags'
import { GRAPH_API_BASE } from '@/lib/whatsapp/api-version'
import { sendPushToAccount } from '@/lib/push/send'
import { truncate } from '@/lib/push/payload'
import { dealNote, dealTitle, indiaDate, parseLead, type GraphLead } from './lead'

export const FORM_LEAD_TAG = 'Form lead'
export const NEW_LEAD_STAGE = 'New form lead'

/** A claim older than this belongs to a delivery that died part-way. */
const STALE_CLAIM_MS = 2 * 60 * 1000

export interface LeadsConfig {
  accountId: string
  pageId: string
  pageToken: string
  pipelineName: string
}

/** Null until every value is set: the endpoint then refuses rather than half-works. */
export function leadsConfig(env: Record<string, string | undefined> = process.env): LeadsConfig | null {
  const accountId = env.META_LEADS_ACCOUNT_ID?.trim()
  const pageId = env.META_LEADS_PAGE_ID?.trim()
  const pageToken = env.META_LEADS_PAGE_TOKEN?.trim()
  if (!accountId || !pageId || !pageToken) return null
  return {
    accountId,
    pageId,
    pageToken,
    pipelineName: env.META_LEADS_PIPELINE?.trim() || 'Photographer outreach',
  }
}

const BASIC_FIELDS = 'id,created_time,form_id,ad_id,field_data'

/**
 * The webhook carries ids only; the answers are fetched. Ad and campaign
 * names need an ads permission the token may not have, and must not cost
 * us the lead, so a refusal falls back to the basic fields.
 */
export async function fetchLead(leadgenId: string, token: string): Promise<GraphLead> {
  let message = ''
  for (const fields of [`${BASIC_FIELDS},ad_name,campaign_name`, BASIC_FIELDS]) {
    const res = await fetch(`${GRAPH_API_BASE}/${encodeURIComponent(leadgenId)}?fields=${fields}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    })
    const json = await res.json().catch(() => ({}))
    if (res.ok) return json as GraphLead
    message = json?.error?.message ?? `HTTP ${res.status}`
  }
  throw new Error(`could not read lead ${leadgenId}: ${message}`)
}

type Db = SupabaseClient

/** True when this delivery should do the work, false when it is already done. */
async function claim(db: Db, leadgenId: string, accountId: string): Promise<boolean> {
  const { error } = await db
    .from('meta_lead_submissions')
    .insert({ leadgen_id: leadgenId, account_id: accountId })
  if (!error) return true
  if (!isUniqueViolation(error)) throw new Error(`claim failed: ${error.message}`)

  const { data: row, error: readError } = await db
    .from('meta_lead_submissions')
    .select('processed_at, claimed_at')
    .eq('leadgen_id', leadgenId)
    .single()
  if (readError) throw new Error(`claim lookup failed: ${readError.message}`)
  if (row.processed_at) return false

  // Compare-and-swap on claimed_at, so two retries cannot both take over.
  const staleBefore = new Date(Date.now() - STALE_CLAIM_MS).toISOString()
  const { data: taken, error: takeError } = await db
    .from('meta_lead_submissions')
    .update({ claimed_at: new Date().toISOString() })
    .eq('leadgen_id', leadgenId)
    .is('processed_at', null)
    .lt('claimed_at', staleBefore)
    .select('leadgen_id')
  if (takeError) throw new Error(`claim takeover failed: ${takeError.message}`)
  if (!taken?.length) throw new Error(`lead ${leadgenId} is still being processed`)
  return true
}

/** Let the next retry in at once instead of waiting for the claim to go stale. */
async function release(db: Db, leadgenId: string) {
  await db
    .from('meta_lead_submissions')
    .update({ claimed_at: new Date(0).toISOString() })
    .eq('leadgen_id', leadgenId)
    .is('processed_at', null)
}

async function resolveContact(
  db: Db, accountId: string, ownerId: string, phone: string, name: string,
): Promise<string> {
  // A name already in the CRM may have been typed by hand, so it stays.
  const existing = await findExistingContact(db, accountId, phone)
  if (existing) return existing.id
  const { data, error } = await db
    .from('contacts')
    .insert({ account_id: accountId, user_id: ownerId, phone, name: name || phone })
    .select('id')
    .single()
  if (data) return data.id
  if (isUniqueViolation(error)) {
    const raced = await findExistingContact(db, accountId, phone)
    if (raced) return raced.id
  }
  throw new Error(`could not create contact: ${error?.message}`)
}

async function resolveStage(db: Db, accountId: string, pipelineName: string) {
  const { data: pipelines, error } = await db
    .from('pipelines').select('id').eq('account_id', accountId).eq('name', pipelineName).limit(1)
  if (error || !pipelines?.length) throw new Error(`pipeline "${pipelineName}" not found`)
  const pipelineId = pipelines[0].id as string
  const { data: stages } = await db
    .from('pipeline_stages').select('id, name').eq('pipeline_id', pipelineId).order('position')
  if (!stages?.length) throw new Error(`pipeline "${pipelineName}" has no stages`)
  const stage = stages.find((s) => s.name === NEW_LEAD_STAGE) ?? stages[0]
  return { pipelineId, stageId: stage.id as string }
}

/** Throws on any failure, so the route answers 500 and Meta sends it again. */
export async function ingestLead(
  db: Db, config: LeadsConfig, leadgenId: string, now = new Date(),
): Promise<'created' | 'updated' | 'duplicate'> {
  const { accountId } = config
  if (!(await claim(db, leadgenId, accountId))) return 'duplicate'

  try {
    const source = await fetchLead(leadgenId, config.pageToken)
    const lead = parseLead(source)
    if (!lead.phone) throw new Error(`lead ${leadgenId} has no phone number`)

    const { data: account, error: accountError } = await db
      .from('accounts').select('owner_user_id, default_currency').eq('id', accountId).single()
    if (accountError || !account) throw new Error('META_LEADS_ACCOUNT_ID matches no account')
    const ownerId = account.owner_user_id as string

    const { pipelineId, stageId } = await resolveStage(db, accountId, config.pipelineName)
    const contactId = await resolveContact(db, accountId, ownerId, lead.phone, lead.name)
    const note = dealNote(lead, source, now)

    // Someone already on the board keeps their card and stage.
    const { data: open, error: openError } = await db
      .from('deals').select('id, notes')
      .eq('account_id', accountId).eq('pipeline_id', pipelineId)
      .eq('contact_id', contactId).eq('status', 'open')
      .order('created_at', { ascending: false }).limit(1)
    if (openError) throw new Error(`deal lookup failed: ${openError.message}`)

    let dealId: string
    if (open?.length) {
      dealId = open[0].id
      const { error } = await db.from('deals').update({
        notes: [open[0].notes, note].filter(Boolean).join('\n\n'),
        expected_close_date: indiaDate(now),
        updated_at: now.toISOString(),
      }).eq('id', dealId)
      if (error) throw new Error(`could not update deal: ${error.message}`)
    } else {
      const { data, error } = await db.from('deals').insert({
        account_id: accountId, user_id: ownerId, pipeline_id: pipelineId, stage_id: stageId,
        contact_id: contactId, title: dealTitle(lead), value: 0,
        currency: account.default_currency || 'INR', notes: note,
        expected_close_date: indiaDate(now), status: 'open',
      }).select('id').single()
      if (error || !data) throw new Error(`could not create deal: ${error?.message}`)
      dealId = data.id
    }

    const { error: doneError } = await db.from('meta_lead_submissions').update({
      form_id: source.form_id ?? null, ad_id: source.ad_id ?? null, answers: lead.answers,
      contact_id: contactId, deal_id: dealId, processed_at: now.toISOString(),
    }).eq('leadgen_id', leadgenId)
    // The card exists: failing here would only make a retry repeat it.
    if (doneError) console.error('[meta-leads] could not mark processed:', doneError)

    await attachNamedTag(db, {
      accountId, ownerUserId: ownerId, contactId, name: FORM_LEAD_TAG, color: '#14676B',
    })
    await sendPushToAccount(db, accountId, {
      title: `New lead: ${lead.studio || lead.name || lead.phone}`,
      body: truncate(lead.answers.map((a) => a.value).join(' · ')),
      url: '/pipelines',
      tag: `meta-lead-${leadgenId}`,
    })
    return open?.length ? 'updated' : 'created'
  } catch (err) {
    await release(db, leadgenId)
    throw err
  }
}
