import { describe, expect, it } from 'vitest'
import { dealNote, dealTitle, indiaDate, labelFor, normalizeLeadPhone, parseLead } from './lead'

const lead = {
  id: '1',
  campaign_name: 'Photographers',
  ad_name: 'One wedding',
  field_data: [
    { name: 'studio_name', values: ['Pixel Tales'] },
    { name: 'weddings_per_year?', values: ['20+'] },
    { name: 'city', values: ['Pune'] },
    { name: 'full_name', values: ['Asha Rao'] },
    { name: 'phone_number', values: ['+91 98765 43210'] },
  ],
}

describe('normalizeLeadPhone', () => {
  it.each([
    ['+91 98765 43210', '919876543210'],
    ['9876543210', '919876543210'],
    ['098765 43210', '919876543210'],
    ['+44 7710 173736', '447710173736'],
    ['', ''],
  ])('%s → %s', (raw, out) => expect(normalizeLeadPhone(raw)).toBe(out))
})

describe('parseLead', () => {
  it('reads the person, the studio and every answer', () => {
    const p = parseLead(lead)
    expect(p).toMatchObject({ name: 'Asha Rao', phone: '919876543210', studio: 'Pixel Tales', city: 'Pune' })
    expect(p.answers).toContainEqual({ label: 'Weddings per year', value: '20+' })
  })
  it('does not mistake the studio name for the person', () => {
    expect(parseLead({ id: '1', field_data: [{ name: 'studio_name', values: ['X'] }] }).name).toBe('')
  })
  it('joins first and last name', () => {
    expect(parseLead({ id: '1', field_data: [
      { name: 'first_name', values: ['Asha'] }, { name: 'last_name', values: ['Rao'] },
    ] }).name).toBe('Asha Rao')
  })
  it('survives an empty submission', () => expect(parseLead({ id: '1' }).phone).toBe(''))
})

it('labels a question key', () => expect(labelFor('weddings_per_year?')).toBe('Weddings per year'))

it('dates a late-evening UTC lead as the next day in India', () => {
  expect(indiaDate(new Date('2026-12-25T20:00:00Z'))).toBe('2026-12-26')
})

it('writes a card someone can call from', () => {
  const p = parseLead(lead)
  expect(dealTitle(p)).toBe('Pixel Tales, Pune · new form lead, call today')
  const note = dealNote(p, lead, new Date('2026-12-25T06:00:00Z'))
  expect(note).toContain('2026-12-25: filled in the Meta form (Photographers / One wedding)')
  expect(note).toContain('Weddings per year: 20+')
})
