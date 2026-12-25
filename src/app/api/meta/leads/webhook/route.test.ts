import crypto from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const ingestLead = vi.hoisted(() => vi.fn())
vi.mock('@/lib/meta-leads/ingest', async (original) => ({
  ...(await original<typeof import('@/lib/meta-leads/ingest')>()), ingestLead,
}))
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({}) }))

import { GET, POST } from './route'

const URL_ = 'https://crm.test/api/meta/leads/webhook'
const post = (body: unknown, secret = 'app-secret') => {
  const raw = JSON.stringify(body)
  const sig = crypto.createHmac('sha256', secret).update(raw).digest('hex')
  return POST(new Request(URL_, { method: 'POST', body: raw, headers: { 'x-hub-signature-256': `sha256=${sig}` } }))
}
const delivery = (...changes: unknown[]) => ({ object: 'page', entry: [{ id: 'page', changes }] })
const leadgen = (leadgen_id: string, page_id = 'page') => ({ field: 'leadgen', value: { leadgen_id, page_id } })

beforeEach(() => {
  ingestLead.mockReset().mockResolvedValue('created')
  vi.stubEnv('META_APP_SECRET', 'app-secret')
  vi.stubEnv('META_LEADS_VERIFY_TOKEN', 'verify-me')
  vi.stubEnv('META_LEADS_ACCOUNT_ID', 'acc')
  vi.stubEnv('META_LEADS_PAGE_ID', 'page')
  vi.stubEnv('META_LEADS_PAGE_TOKEN', 'tok')
})
afterEach(() => vi.unstubAllEnvs())

const verify = (token: string) =>
  GET(new Request(`${URL_}?hub.mode=subscribe&hub.challenge=42&hub.verify_token=${token}`))

it('answers the challenge only for the right token', async () => {
  const ok = await verify('verify-me')
  expect(ok.status).toBe(200)
  expect(await ok.text()).toBe('42')
  expect((await verify('nope')).status).toBe(403)
})
it('never verifies while no token is set', async () => {
  vi.stubEnv('META_LEADS_VERIFY_TOKEN', '')
  expect((await verify('')).status).toBe(403)
})
it('rejects a forged or unsigned delivery', async () => {
  expect((await post(delivery(leadgen('1')), 'wrong')).status).toBe(401)
  expect((await POST(new Request(URL_, { method: 'POST', body: '{}' }))).status).toBe(401)
  expect(ingestLead).not.toHaveBeenCalled()
})
it('ingests each lead once', async () => {
  expect((await post(delivery(leadgen('1'), leadgen('1'), leadgen('2')))).status).toBe(200)
  expect(ingestLead.mock.calls.map((c) => c[2])).toEqual(['1', '2'])
})
it('ignores other pages and other events', async () => {
  expect((await post(delivery(leadgen('1', 'mytriplama'), { field: 'feed', value: {} }))).status).toBe(200)
  expect(ingestLead).not.toHaveBeenCalled()
})
it('asks Meta to retry when one lead fails, and still does the rest', async () => {
  ingestLead.mockRejectedValueOnce(new Error('graph down'))
  expect((await post(delivery(leadgen('1'), leadgen('2')))).status).toBe(500)
  expect(ingestLead).toHaveBeenCalledTimes(2)
})
it('asks Meta to retry while the token is missing', async () => {
  vi.stubEnv('META_LEADS_PAGE_TOKEN', '')
  expect((await post(delivery(leadgen('1')))).status).toBe(503)
})
