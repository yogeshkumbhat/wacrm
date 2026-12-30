import { describe, expect, it } from 'vitest'
import { costRates, costTier, estimateCost, type CostRates } from './itinerary-cost'

// Made up figures: the real ones are private.
const rates: CostRates = {
  room: { THREE_STAR: [1000, 1500], FOUR_STAR: [2000, 2500], FIVE_STAR: [4000, 5000] },
  child: { THREE_STAR: 100, FOUR_STAR: 200, FIVE_STAR: 300 },
  festive: { THREE_STAR: 100, FOUR_STAR: 500, FIVE_STAR: 900 },
  car: [[3, 1000], [9, 2000]], each: 0, asOf: 'May 2020',
}
const trip = { nights: 5, adults: 2, tier: 'FOUR_STAR' as const }

describe('estimateCost', () => {
  it('shares the room and the car, rounded up to 500', () => {
    expect(estimateCost(rates, trip)).toEqual({ adult: 8000, child: 1000 }) // 5 x 2000 + 6 x 1000, for two
    expect(estimateCost(rates, { ...trip, tier: 'THREE_STAR' })?.adult).toBe(5500)
  })
  it('counts nights with dinner at the dinner rate', () => {
    expect(estimateCost(rates, { ...trip, dinners: 4 })?.adult).toBe(9000)
  })
  it('one alone pays the whole room and car, a third gets a bed', () => {
    expect(estimateCost(rates, { ...trip, adults: 1 })?.adult).toBe(16000)
    expect(estimateCost(rates, { ...trip, adults: 3 })?.adult).toBe(7000)
  })
  it('adds the festive supplement for those nights only', () => {
    expect(estimateCost(rates, { ...trip, startDate: '2026-12-21' })?.adult).toBe(9000) // 3 nights x 500 / 2 = 750
    expect(estimateCost(rates, { ...trip, startDate: '2027-02-12' })?.adult).toBe(8000)
  })
  it('gives no figure without travellers or for a big group', () => {
    expect(estimateCost(rates, { ...trip, adults: 0 })).toBeNull()
    expect(estimateCost(rates, { ...trip, adults: 10 })).toBeNull()
  })
})

describe('costRates', () => {
  it('finds the place, and is off when absent or broken', () => {
    const json = JSON.stringify({ 'Sri Lanka': rates })
    expect(costRates('Sri Lanka', json)).toEqual(rates)
    expect(costRates('Bali', json)).toBeNull()
    expect(costRates('Sri Lanka', undefined)).toBeNull()
    expect(costRates('Sri Lanka', '{oops')).toBeNull()
    expect(costRates('Sri Lanka', JSON.stringify({ 'Sri Lanka': { ...rates, room: {} } }))).toBeNull()
  })
  it('costs no class as 4 star', () => expect([costTier(null), costTier('LUXURY')]).toEqual(['FOUR_STAR', 'FIVE_STAR']))
})
