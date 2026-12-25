import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchLead, ingestLead, leadsConfig } from './ingest'

const sendPush = vi.hoisted(() => vi.fn(async () => ({ sent: 1, pruned: 0, failed: 0 })))
vi.mock('@/lib/push/send', () => ({ sendPushToAccount: sendPush }))

type Row = Record<string, unknown>

/** In-memory tables with just enough of the query builder to run the real logic. */
class FakeDb {
  t: Record<string, Row[]> = {
    accounts: [{ id: 'acc', owner_user_id: 'owner', default_currency: 'INR' }],
    pipelines: [{ id: 'pipe', account_id: 'acc', name: 'Photographer outreach' }],
    pipeline_stages: [
      { id: 's-new', pipeline_id: 'pipe', name: 'New form lead', position: 0 },
      { id: 's-called', pipeline_id: 'pipe', name: 'Called, no answer', position: 1 },
    ],
    contacts: [], deals: [], tags: [], contact_tags: [], meta_lead_submissions: [],
  }
  failInsert: string | null = null
  private n = 0

  from(table: string) {
    const rows = this.t[table]
    const filters: ((r: Row) => boolean)[] = []
    let op: 'select' | 'insert' | 'update' = 'select'
    let payload: Row = {}
    let sort: string | null = null
    const run = (): { data: Row[]; error: { code?: string; message: string } | null } => {
      if (op === 'insert') {
        if (this.failInsert === table) return { data: [], error: { message: 'boom' } }
        if (table === 'meta_lead_submissions' && rows.some((r) => r.leadgen_id === payload.leadgen_id)) {
          return { data: [], error: { code: '23505', message: 'duplicate' } }
        }
        const row = { id: `${table}-${++this.n}`, claimed_at: new Date().toISOString(), processed_at: null, ...payload }
        rows.push(row)
        return { data: [row], error: null }
      }
      const hit = rows.filter((r) => filters.every((f) => f(r)))
      if (op === 'update') hit.forEach((r) => Object.assign(r, payload))
      if (sort) hit.sort((a, b) => Number(a[sort!] ?? 0) - Number(b[sort!] ?? 0))
      return { data: hit, error: null }
    }
    const one = () => {
      const { data, error } = run()
      return Promise.resolve({ data: data[0] ?? null, error })
    }
    const q = {
      select: () => q,
      insert: (p: Row) => { op = 'insert'; payload = p; return q },
      upsert: (p: Row) => { op = 'insert'; payload = p; return q },
      update: (p: Row) => { op = 'update'; payload = p; return q },
      eq: (k: string, v: unknown) => { filters.push((r) => r[k] === v); return q },
      is: (k: string, v: unknown) => { filters.push((r) => (r[k] ?? null) === v); return q },
      lt: (k: string, v: string) => { filters.push((r) => String(r[k]) < v); return q },
      like: (k: string, v: string) => { filters.push((r) => String(r[k]).endsWith(v.slice(1))); return q },
      order: (k: string) => { sort = k; return q },
      limit: () => q,
      single: one,
      maybeSingle: one,
      then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(run()).then(ok, bad),
    }
    return q
  }
}

const config = { accountId: 'acc', pageId: 'page', pageToken: 'secret-token', pipelineName: 'Photographer outreach' }
const graphLead = {
  id: 'L1', form_id: 'F1', ad_id: 'A1',
  field_data: [
    { name: 'studio_name', values: ['Pixel Tales'] },
    { name: 'full_name', values: ['Asha Rao'] },
    { name: 'phone_number', values: ['+919876543210'] },
  ],
}
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

let db: FakeDb
const fetchMock = vi.fn()
const ingest = (id = 'L1') => ingestLead(db as unknown as SupabaseClient, config, id)

beforeEach(() => {
  db = new FakeDb()
  fetchMock.mockReset().mockImplementation(async () => reply(graphLead))
  sendPush.mockClear()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

describe('ingestLead', () => {
  it('creates the contact, the card and a notification', async () => {
    expect(await ingest()).toBe('created')
    expect(db.t.contacts).toEqual([expect.objectContaining({
      account_id: 'acc', user_id: 'owner', phone: '919876543210', name: 'Asha Rao',
    })])
    expect(db.t.deals).toEqual([expect.objectContaining({
      account_id: 'acc', stage_id: 's-new', status: 'open', currency: 'INR',
      title: 'Pixel Tales · new form lead, call today',
    })])
    expect(db.t.tags[0]).toMatchObject({ name: 'Form lead', account_id: 'acc' })
    expect(sendPush).toHaveBeenCalledTimes(1)
  })

  it('does nothing when Meta delivers the same lead twice', async () => {
    await ingest()
    expect(await ingest()).toBe('duplicate')
    expect(db.t.deals).toHaveLength(1)
    expect(sendPush).toHaveBeenCalledTimes(1)
  })

  it('refuses a second delivery while the first is still running', async () => {
    db.t.meta_lead_submissions.push({ leadgen_id: 'L1', claimed_at: new Date().toISOString(), processed_at: null })
    await expect(ingest()).rejects.toThrow('still being processed')
    expect(db.t.deals).toHaveLength(0)
  })

  it('recovers on the next retry after a failure', async () => {
    db.failInsert = 'deals'
    await expect(ingest()).rejects.toThrow('could not create deal')
    db.failInsert = null
    expect(await ingest()).toBe('created')
    expect(db.t.contacts).toHaveLength(1)
    expect(db.t.deals).toHaveLength(1)
  })

  it('adds to an open card instead of making a second one', async () => {
    db.t.contacts.push({ id: 'c1', account_id: 'acc', phone: '919876543210', name: 'Asha (Pune)' })
    db.t.deals.push({
      id: 'd1', account_id: 'acc', pipeline_id: 'pipe', contact_id: 'c1', status: 'open',
      stage_id: 's-called', notes: 'spoke on Monday',
    })
    expect(await ingest()).toBe('updated')
    expect(db.t.deals).toHaveLength(1)
    expect(db.t.deals[0].stage_id).toBe('s-called')
    expect(db.t.deals[0].notes).toMatch(/^spoke on Monday\n\n/)
    expect(db.t.contacts[0].name).toBe('Asha (Pune)')
  })

  it('makes a fresh card when the old one is closed', async () => {
    db.t.contacts.push({ id: 'c1', account_id: 'acc', phone: '919876543210' })
    db.t.deals.push({ id: 'd1', account_id: 'acc', pipeline_id: 'pipe', contact_id: 'c1', status: 'lost' })
    expect(await ingest()).toBe('created')
  })

  it('never matches a contact from another account', async () => {
    db.t.contacts.push({ id: 'other', account_id: 'someone-else', phone: '919876543210' })
    await ingest()
    expect(db.t.deals[0].contact_id).not.toBe('other')
  })

  it('uses the first stage if the new-lead stage was renamed', async () => {
    db.t.pipeline_stages[0].name = 'Fresh'
    await ingest()
    expect(db.t.deals[0].stage_id).toBe('s-new')
  })

  it('fails loudly when the pipeline is missing', async () => {
    db.t.pipelines = []
    await expect(ingest()).rejects.toThrow('not found')
  })
})

describe('fetchLead', () => {
  it('still gets the answers when ad names are refused', async () => {
    fetchMock.mockResolvedValueOnce(reply({ error: { message: 'no ads permission' } }, 403))
    expect((await fetchLead('L1', 'secret-token')).id).toBe('L1')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
  it('keeps the token out of the address and the error', async () => {
    fetchMock.mockImplementation(async () => reply({ error: { message: 'expired' } }, 400))
    const err = await fetchLead('L1', 'secret-token').catch((e) => e)
    expect(String(err)).toContain('expired')
    expect(String(err)).not.toContain('secret-token')
    expect(String(fetchMock.mock.calls[0][0])).not.toContain('secret-token')
  })
})

it('is off until every setting exists', () => {
  expect(leadsConfig({ META_LEADS_ACCOUNT_ID: 'a', META_LEADS_PAGE_ID: 'p' })).toBeNull()
  expect(leadsConfig({ META_LEADS_ACCOUNT_ID: 'a', META_LEADS_PAGE_ID: 'p', META_LEADS_PAGE_TOKEN: 't' }))
    .toMatchObject({ pipelineName: 'Photographer outreach' })
})
