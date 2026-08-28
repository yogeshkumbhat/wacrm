import { describe, expect, it } from 'vitest'
import {
  assertSendable,
  describeConnection,
  isSendable,
  notSendableReason,
  WhatsAppNotConnectedError,
  type ConnectionRow,
} from './connection'

const live: ConnectionRow = {
  phone_number_id: '1342496895606426',
  waba_id: '1061897843405791',
  status: 'connected',
  access_token: 'iv:ct:tag',
  verify_token: 'iv:ct:tag',
  registered_at: '2026-08-27T00:00:00Z',
  connected_at: '2026-08-27T00:00:00Z',
}

describe('notSendableReason', () => {
  it('passes a live connection', () => {
    expect(notSendableReason(live)).toBeNull()
    expect(isSendable(live)).toBe(true)
  })

  it('rejects a missing config', () => {
    expect(notSendableReason(null)).toBe('not_configured')
    expect(notSendableReason(undefined)).toBe('not_configured')
  })

  it('rejects a disconnected config even when the ids are still present', () => {
    // This is the exact production failure: the row kept its
    // phone_number_id after the number was deregistered at Meta, so
    // "has an id" was never proof it could send.
    expect(notSendableReason({ ...live, status: 'disconnected' })).toBe('disconnected')
  })

  it('rejects a blank phone number id', () => {
    expect(notSendableReason({ ...live, phone_number_id: '   ' })).toBe(
      'missing_phone_number_id'
    )
    expect(notSendableReason({ ...live, phone_number_id: null })).toBe(
      'missing_phone_number_id'
    )
  })

  it('rejects a missing access token', () => {
    expect(notSendableReason({ ...live, access_token: null })).toBe(
      'missing_access_token'
    )
  })
})

describe('assertSendable', () => {
  it('is silent for a live connection', () => {
    expect(() => assertSendable(live)).not.toThrow()
  })

  it('throws a typed error carrying the reason', () => {
    try {
      assertSendable({ ...live, status: 'disconnected' })
      throw new Error('should have thrown')
    } catch (err) {
      expect(err).toBeInstanceOf(WhatsAppNotConnectedError)
      expect((err as WhatsAppNotConnectedError).reason).toBe('disconnected')
      // The message must be actionable: it is surfaced to an operator
      // who needs to know it is not a transient Meta failure.
      expect((err as WhatsAppNotConnectedError).message).toMatch(/disconnected/i)
    }
  })
})

describe('describeConnection', () => {
  it('reports a live Cloud API connection', () => {
    const s = describeConnection(live)
    expect(s.connected).toBe(true)
    expect(s.cloudApiConnected).toBe(true)
    expect(s.blocker).toBeNull()
    expect(s.tokenStatus).toBe('present')
    expect(s.webhookConfigured).toBe(true)
  })

  it('reports disconnected with a blocker when the number is gone', () => {
    const s = describeConnection({ ...live, status: 'disconnected' })
    expect(s.connected).toBe(false)
    expect(s.cloudApiConnected).toBe(false)
    expect(s.blocker).toMatch(/no longer registered/i)
  })

  it('never claims coexistence is active', () => {
    // Coexistence state is only knowable after Embedded Signup
    // onboarding, which needs Tech Provider status. Reporting it as
    // active from local config would be an invention.
    expect(describeConnection(live).coexistenceActive).toBe(false)
  })

  it('never infers the WhatsApp Business app state', () => {
    // No API we hold exposes whether the mobile app is in use, so the
    // default must be 'unknown' rather than a convenient guess.
    expect(describeConnection(live).businessAppState).toBe('unknown')
    expect(
      describeConnection({ ...live, businessAppState: 'manually_recorded_active' })
        .businessAppState
    ).toBe('manually_recorded_active')
  })

  it('exposes no secrets', () => {
    const s = describeConnection(live) as unknown as Record<string, unknown>
    expect(JSON.stringify(s)).not.toContain('iv:ct:tag')
    expect(Object.keys(s)).not.toContain('access_token')
    expect(Object.keys(s)).not.toContain('verify_token')
  })

  it('handles a null config without throwing', () => {
    const s = describeConnection(null)
    expect(s.connected).toBe(false)
    expect(s.phoneNumberId).toBeNull()
    expect(s.tokenStatus).toBe('missing')
  })

  it('prefers an explicit external blocker over the local reason', () => {
    const s = describeConnection({
      ...live,
      status: 'disconnected',
      blocker: 'Tech Provider onboarding required',
    })
    expect(s.blocker).toBe('Tech Provider onboarding required')
  })
})
