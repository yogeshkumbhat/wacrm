import { describe, expect, it } from 'vitest'
import { namesHeads, notOnRequest, parseExtras, type Extra } from './itinerary-extras'

const jeep: Extra = { what: 'jeep safari', amount: 900, per: 'person', heads: 4 }
const say = (list: object[], unsure: string | null = null) => JSON.stringify({ list, unsure })

describe('parseExtras', () => {
  it('takes a new number of people and a new amount TEAM typed', () => {
    expect(parseExtras(say([{ ...jeep, heads: 5 }]), [jeep], [], 6)?.list).toEqual([{ ...jeep, heads: 5 }])
    expect(parseExtras(say([{ what: 'jeep safari', amount: 4500, per: 'total' }]), [jeep], [4500, 3600], 6)?.list).toEqual([{ what: 'jeep safari', amount: 4500, per: 'total' }])
  })
  it('refuses a figure nobody typed, and anything that is no list', () => {
    expect(parseExtras(say([{ ...jeep, amount: 5400 }]), [jeep], [900], 6)).toBeNull()
    expect(parseExtras('{"intent":"make","extras":[]}', [jeep], [], 6)).toBeNull()
    expect(parseExtras('no', [jeep], [], 6)).toBeNull()
  })
  it('never holds one thing twice', () => {
    expect(parseExtras(say([jeep, jeep]), [jeep], [], 6)?.list).toHaveLength(1)
  })
  it('heads of everyone is no limit', () => {
    expect(parseExtras(say([{ ...jeep, heads: 6 }]), [jeep], [], 6)?.list[0].heads).toBeUndefined()
  })
})

describe('what the customer reads of a paid extra', () => {
  const dinner: Extra = { what: 'candle light dinner in Nuwara Eliya', amount: 6500, per: 'total' }
  it('is not on request', () => {
    expect(notOnRequest('- A candle light dinner in Nuwara Eliya is available on request\n- Cake on request', [dinner]))
      .toBe('- A candle light dinner in Nuwara Eliya is included\n- Cake on request')
    expect(notOnRequest('A candle light dinner in Nuwara Eliya can be arranged on request', [dinner])).toBe('A candle light dinner in Nuwara Eliya is included')
    expect(notOnRequest('Candle light dinner in Nuwara Eliya (total 5000)', [dinner])).toBe('Candle light dinner in Nuwara Eliya')
    expect(notOnRequest('Candle light dinner in Nuwara Eliya (on request)', [dinner])).toBe('Candle light dinner in Nuwara Eliya')
  })
  it('says for how many it is', () => {
    expect(namesHeads('Desert jeep safari', [jeep], 6)).toBe('Desert jeep safari for 4 travellers')
    expect(namesHeads('Desert jeep safari for four travellers', [{ ...jeep, heads: 5 }], 6)).toBe('Desert jeep safari for 5 travellers')
    expect(namesHeads('Desert jeep safari for 4 travellers', [{ ...jeep, heads: undefined }], 6)).toBe('Desert jeep safari')
    expect(namesHeads('Hotel stay', [jeep], 6)).toBe('Hotel stay')
  })
})
