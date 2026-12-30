import { describe, expect, it } from 'vitest'
import { billOf, grandTotal, inIndia, onlyTaxes, taxSaid } from './itinerary-bill'
import { onlyThatExtra, type Extra } from './itinerary-extras'

describe('the total with taxes', () => {
  it('adds 5% GST and 2% TCS on the package price of the whole group', () => {
    const b = billOf(128000, false)
    expect(b).toEqual({ total: 128000, gst: 6400, tcs: 2560, included: [] })
    expect(grandTotal(b)).toBe(136960)
  })
  it('has no TCS inside India', () => {
    expect(grandTotal(billOf(100000, true))).toBe(105000)
    expect(['Goa', 'Kashmir', 'Andaman', 'Rajasthan'].every(inIndia)).toBe(true)
    expect(['Sri Lanka', 'Bali', 'Bhutan', 'Vietnam'].some(inIndia)).toBe(false)
  })
  it('adds nothing for a tax already in the price', () => {
    expect(billOf(100000, false, 'in', 'off')).toEqual({ total: 100000, gst: null, tcs: null, included: ['GST'] })
  })
})

it('reads what the team says of the taxes', () => {
  const both = (t: string) => [taxSaid(t, 'gst'), taxSaid(t, 'tcs')]
  expect(both('final 70000 pp gst included')).toEqual(['in', null])
  expect(both('gst included, tcs extra')).toEqual(['in', 'on'])
  expect(both('all taxes included')).toEqual(['in', 'in'])
  expect(both('no tcs')).toEqual([null, 'off'])
  expect(both('tds hata do')).toEqual([null, 'off'])
  expect(both('60000 pp + gst')).toEqual(['on', null])
  expect(both('gst included nahi hai')).toEqual(['on', null])
  expect(both('cost 61000 pp including gst')).toEqual([null, null])
  expect(both('all hotel taxes included')).toEqual([null, null])
  expect(both('swap day 2 and 3')).toEqual([null, null])
})

it('knows a line that is about taxes only', () => {
  expect(['5% GST and 2% TCS', 'GST and TCS as applicable', 'GST extra'].every(onlyTaxes)).toBe(true)
  expect(['Personal expenses, GST', 'Lunches'].some(onlyTaxes)).toBe(false)
})

it('knows a "not included" line about a paid extra and nothing else', () => {
  const x = { what: 'candle light dinner in Nuwara Eliya', amount: 5000, per: 'total' } as Extra
  expect(onlyThatExtra('Candle light dinner in Nuwara Eliya, unless arranged on request', x)).toBe(true)
  expect(onlyThatExtra('Lunches and dinners', x)).toBe(false)
  expect(onlyThatExtra('Flights, visa and travel insurance', { ...x, what: 'visa' })).toBe(false)
})
