/**
 * Our own cost of a planned trip, so TEAM types only their margin (./itinerary.ts).
 *
 * The rates are private and this repository is public: they come from ITINERARY_COST_RATES in
 * the server's .env, one line of JSON, and never stand here. It is an estimate from a rate
 * sheet, not a hotel's quote, and the note to TEAM says so every time.
 */
export type Tier = 'THREE_STAR' | 'FOUR_STAR' | 'FIVE_STAR'

export interface CostRates {
  /** Per double room and night, by class: with breakfast, and with breakfast and dinner. */
  room: Record<Tier, [number, number]>
  /** A child of 5 to 11 on an extra bed, per night. */
  child: Record<Tier, number>
  /** On top per room and night, 23 Dec to 5 Jan. */
  festive: Record<Tier, number>
  /** Car with driver per day: [most travellers, rate], smallest first. */
  car: [number, number][]
  /** Small costs per traveller. */
  each: number
  asOf: string
}

export interface CostTrip {
  nights: number
  /** How many of the nights have dinner. */
  dinners?: number
  adults: number
  children?: number
  tier: Tier
  startDate?: string | null
}

export const TIERS: Tier[] = ['THREE_STAR', 'FOUR_STAR', 'FIVE_STAR']
export const starsOf = (t: Tier): string => `${TIERS.indexOf(t) + 3} star`

/** "LUXURY" is costed as 5 star. No class yet: 4 star, the dearer of the two shown. */
export const costTier = (t: string | null | undefined): Tier => TIERS.find((x) => x === t) ?? (t === 'LUXURY' ? 'FIVE_STAR' : 'FOUR_STAR')

/** {"Sri Lanka": {...}}. Broken or absent: no estimates, TEAM is asked for the cost as before. */
export function costRates(place: string | null | undefined, json: string | undefined = process.env.ITINERARY_COST_RATES): CostRates | null {
  if (!json || !place) return null
  try {
    const all = JSON.parse(json) as Record<string, CostRates>
    const r = Object.entries(all).find(([k]) => place.toLowerCase().includes(k.toLowerCase()))?.[1]
    const n = (x: unknown) => typeof x === 'number' && Number.isFinite(x) && x >= 0
    const ok = r && TIERS.every((t) => r.room?.[t]?.length === 2 && r.room[t].every((x) => n(x) && x > 0) && n(r.child?.[t]) && n(r.festive?.[t]))
      && Array.isArray(r.car) && r.car.length > 0 && r.car.every((c) => n(c[0]) && n(c[1])) && n(r.each)
    return ok ? r : null
  } catch {
    return null
  }
}

const upTo500 = (n: number) => Math.ceil(n / 500) * 500

function festiveNights(start: string | null | undefined, nights: number): number {
  if (!start) return 0
  return Array.from({ length: nights }, (_, i) => new Date(Date.parse(start) + i * 86_400_000).toISOString().slice(5, 10))
    .filter((d) => d >= '12-23' || d <= '01-05').length
}

/** What one adult and one child cost us, rounded up. Null when it needs a person: no travellers, or a big group. */
export function estimateCost(r: CostRates, t: CostTrip): { adult: number; child: number } | null {
  const children = t.children ?? 0
  const car = r.car.find(([most]) => t.adults + children <= most)?.[1]
  if (!t.adults || t.nights < 1 || car === undefined) return null
  // The third adult gets a bed in a double room; one alone pays the whole room.
  const rooms = t.adults === 1 ? 1 : t.adults / 2
  const dinners = Math.min(t.dinners ?? 0, t.nights)
  const [bb, hb] = r.room[t.tier]
  const hotels = rooms * (bb * (t.nights - dinners) + hb * dinners + r.festive[t.tier] * festiveNights(t.startDate, t.nights))
  return {
    adult: upTo500((hotels + car * (t.nights + 1)) / t.adults + r.each),
    child: upTo500(r.child[t.tier] * t.nights + r.each),
  }
}
