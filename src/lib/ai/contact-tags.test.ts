import { describe, it, expect } from 'vitest'
import { parseTagMarkers, stripTagMarkers, tagPromptLines, applyTagMarkers } from './contact-tags'

const state = (current: string[] = []) => ({
  assignable: new Map([
    ['customer', { id: 't-c', name: 'Customer' }],
    ['vendor', { id: 't-v', name: 'Vendor' }],
  ]),
  current,
})

describe('tag markers', () => {
  it('reads and strips [[TAG name]]', () => {
    const raw = 'Thanks! Our team will reach out shortly. [[TAG Vendor]]'
    expect(parseTagMarkers(raw)).toEqual(['Vendor'])
    expect(stripTagMarkers(raw)).toBe('Thanks! Our team will reach out shortly.')
  })

  it('reads several, any case, with odd spacing', () => {
    expect(parseTagMarkers('x [[tag  Customer ]] y [[TAG Ad lead]]')).toEqual(['Customer', 'Ad lead'])
  })

  it('leaves text without markers alone', () => {
    expect(parseTagMarkers('Hi there')).toEqual([])
    expect(stripTagMarkers('Hi there')).toBe('Hi there')
  })
})

describe('tagPromptLines', () => {
  it('is empty when the account has no assignable tags', () => {
    expect(tagPromptLines({ assignable: new Map(), current: [] })).toBe('')
  })

  it('lists the allowed tags and what the contact already has', () => {
    const lines = tagPromptLines(state(['Ad lead']))
    expect(lines).toContain('Allowed tags: Customer, Vendor')
    expect(lines).toContain('already tagged: Ad lead')
  })
})

describe('applyTagMarkers', () => {
  function fakeDb() {
    const upserts: unknown[] = []
    return {
      upserts,
      from: () => ({
        upsert: (row: unknown) => {
          upserts.push(row)
          return Promise.resolve({ error: null })
        },
      }),
    }
  }

  it('applies only known tags, case-insensitively', async () => {
    const db = fakeDb()
    const applied = await applyTagMarkers(db, 'c1', state(), ['vendor', 'Personal', 'Made up'])
    expect(applied).toEqual(['Vendor'])
    expect(db.upserts).toEqual([{ contact_id: 'c1', tag_id: 't-v' }])
  })

  it('skips a tag the contact already has', async () => {
    const db = fakeDb()
    expect(await applyTagMarkers(db, 'c1', state(['Customer']), ['Customer'])).toEqual([])
    expect(db.upserts).toEqual([])
  })
})
