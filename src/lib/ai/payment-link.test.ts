import { describe, it, expect, vi } from 'vitest'
import { confirmBeforeLink, needsPerson, parsePayLink, payLinkEnabledFor, payLinkMessage, requestPayLink, stripPayLink } from './payment-link'

const MARK =
  '[[PAYLINK {"name":"Yogesh K","email":"y@example.com","start":"2026-12-25","nights":8,"adults":2,"children":0,"infants":1,"style":"comfort","title":"Sri Lanka 8N/9D, Comfort","total":180000,"plan":"Kandy 2N, Ella 1N, Yala 1N, Mirissa 2N, Bentota 2N"}]]'

describe('payment link marker', () => {
  it('parses a full marker and strips it', () => {
    const text = `Wonderful! Sharing the payment link now. ${MARK}`
    expect(parsePayLink(text)).toMatchObject({ name: 'Yogesh K', nights: 8, infants: 1, style: 'comfort', total: 180000 })
    expect(stripPayLink(text)).toBe('Wonderful! Sharing the payment link now.')
  })

  it('accepts numbers given as strings', () => {
    const t = MARK.replace('"nights":8', '"nights":"8"').replace('"total":180000', '"total":"180000"')
    expect(parsePayLink(t)?.nights).toBe(8)
    expect(parsePayLink(t)?.total).toBe(180000)
  })

  it('refuses a marker without a hotel style (the site prices by style)', () => {
    expect(parsePayLink(MARK.replace('"style":"comfort",', ''))).toBeNull()
  })

  it('refuses a marker without a usable email or date', () => {
    expect(parsePayLink(MARK.replace('y@example.com', 'not-an-email'))).toBeNull()
    expect(parsePayLink(MARK.replace('2026-12-25', '25 Dec'))).toBeNull()
    expect(parsePayLink('[[PAYLINK {broken json]]')).toBeNull()
    expect(parsePayLink('no marker here')).toBeNull()
  })

  it('is enabled only for the configured account', () => {
    const env = { PAYLINK_ACCOUNT_ID: 'acct-1', PAYLINK_API_URL: 'https://x/api', PAYLINK_API_SECRET: 's' } as unknown as NodeJS.ProcessEnv
    expect(payLinkEnabledFor('acct-1', env)).toBe(true)
    expect(payLinkEnabledFor('acct-2', env)).toBe(false)
    expect(payLinkEnabledFor('acct-1', { ...env, PAYLINK_API_SECRET: '' })).toBe(false)
  })

  it('posts the booking to the site with the secret and the customer phone', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ bookingCode: 'WR-2026-ABC123', amountInr: 45000, totalInr: 180000, url: 'https://s/pay/t', reused: false })),
    )
    const env = { PAYLINK_API_URL: 'https://s/api/bot/payment-link', PAYLINK_API_SECRET: 'sec' } as unknown as NodeJS.ProcessEnv
    const r = await requestPayLink(parsePayLink(MARK)!, { phone: '919557660832', conversationId: 'c1' }, env, fetchImpl as unknown as typeof fetch)
    expect(r.amountInr).toBe(45000)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://s/api/bot/payment-link')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sec')
    expect(JSON.parse(init.body as string)).toMatchObject({ customerPhone: '919557660832', numInfants: 1, hotelStyle: 'comfort', conversationRef: 'c1', itinerarySummary: 'Kandy 2N, Ella 1N, Yala 1N, Mirissa 2N, Bentota 2N' })
  })

  it('throws when the site refuses', async () => {
    const fetchImpl = vi.fn(async () => new Response('nope', { status: 401 }))
    const env = { PAYLINK_API_URL: 'https://s', PAYLINK_API_SECRET: 'x' } as unknown as NodeJS.ProcessEnv
    await expect(requestPayLink(parsePayLink(MARK)!, { phone: '1', conversationId: 'c' }, env, fetchImpl as unknown as typeof fetch)).rejects.toThrow('401')
  })

  it('writes the link message in rupees with the balance', () => {
    expect(payLinkMessage({ bookingCode: 'WR-1', amountInr: 45000, totalInr: 180000, url: 'https://s/pay/t', reused: false })).toBe(
      'To confirm your booking (WR-1), please pay the booking amount of Rs 45,000 here:\nhttps://s/pay/t\nThe balance of Rs 1,35,000 is due before travel.',
    )
  })

  it('says what is lost when the trip is near', () => {
    const r = { bookingCode: 'WR-1', amountInr: 45000, totalInr: 180000, url: 'https://s/pay/t', reused: false }
    const now = new Date('2026-12-29T06:00:00Z')
    expect(payLinkMessage(r, '2027-01-20', now)).toContain('within 3 days of booking.\n\nPlease note before you pay: your trip starts in 22 days, so nothing can be refunded')
    expect(payLinkMessage(r, '2027-02-05', now)).toContain('25% of the full trip price')
    expect(payLinkMessage(r, '2027-01-20', now)).toContain('passport valid')
    expect(payLinkMessage(r, '2027-02-12', now)).toMatch(/is due by 1 January 2027\.$/)
    expect(payLinkMessage(r, '2027-04-20', now)).toMatch(/is due by 6 March 2027\.$/)
  })
})

describe('the route in a link', () => {
  const now = new Date('2026-12-29T06:00:00Z')
  const r = (plan: string) => ({ name: 'A B', email: 'a@example.com', start: '2027-03-14', nights: 6, adults: 2, children: 0, infants: 0, style: 'comfort' as const, title: 'Sri Lanka', total: 134000, plan })
  const chat = [{ role: 'assistant', content: '*Sri Lanka, 6 Nights / 7 Days*\nKandy 1N · Yala 1N · Mirissa 3N · Colombo 1N' }, { role: 'user', content: 'theek hai sab' }]
  it('is the one they saw, and adds up', () => {
    expect(confirmBeforeLink(r('Kandy 1N, Yala 1N, Mirissa 3N, Colombo 1N; by train'), chat, now)).toBeNull()
    expect(confirmBeforeLink(r('Kandy 2N, Yala 1N, Mirissa 2N, Colombo 1N'), chat, now)).toContain('- Kandy 2N · Yala 1N · Mirissa 2N · Colombo 1N')
    expect(needsPerson(r('Kandy 1N, Yala 1N, Mirissa 3N'))).toContain('is not 6 nights')
    expect(needsPerson(r('Kandy 1N, Yala 1N, Mirissa 3N, Colombo 1N'))).toBeNull()
  })
  it('asks for the flight home when the last night is far from the airport, once', () => {
    const kandy = [{ role: 'assistant', content: '*Sri Lanka, 6 Nights / 7 Days*\nBentota 4N \u00b7 Kandy 2N' }, { role: 'user', content: 'link bhejo' }]
    const link = r('Bentota 4N, Kandy 2N')
    const q = confirmBeforeLink(link, kandy, now)
    expect(q).toContain('what time is your flight home?')
    expect(confirmBeforeLink(link, [...kandy, { role: 'assistant', content: q! }, { role: 'user', content: '9 pm' }], now)).toBeNull()
    expect(confirmBeforeLink(link, [{ role: 'user', content: 'return flight 8 pm' }, ...kandy], now)).toBeNull()
  })
})
