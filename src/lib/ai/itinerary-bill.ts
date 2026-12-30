/** What the whole group pays, taxes included: arithmetic in code, never by the model. */

/** The group's price before tax, and the taxes on it. `included` names those already inside the price. */
export interface Bill { total: number; gst: number | null; tcs: number | null; included: ('GST' | 'TCS')[] }
/** How a tax stands to the price. Unset: on top, as usual. */
export type TaxState = 'in' | 'off' | null

const GST = 0.05
/** Overseas trips only. */
const TCS = 0.02

const INDIA = /\b(?:india|rajasthan|jaipur|udaipur|jodhpur|jaisalmer|pushkar|ranthambore|kashmir|srinagar|gulmarg|pahalgam|sonamarg|jammu|ladakh|leh|himachal|manali|shimla|dharamshala|dalhousie|spiti|kasol|uttarakhand|rishikesh|haridwar|mussoorie|nainital|auli|kedarnath|badrinath|char dham|kerala|munnar|alleppey|kochi|cochin|wayanad|kovalam|goa|andaman|havelock|port blair|lakshadweep|sikkim|gangtok|pelling|darjeeling|meghalaya|shillong|assam|kaziranga|guwahati|arunachal|tawang|nagaland|kohima|ooty|kodaikanal|coorg|mysore|mysuru|hampi|gokarna|chikmagalur|karnataka|tamil nadu|madurai|rameshwaram|kanyakumari|pondicherry|puducherry|agra|delhi|varanasi|ayodhya|lucknow|amritsar|punjab|gujarat|kutch|gir|dwarka|somnath|maharashtra|mumbai|mahabaleshwar|lonavala|odisha|puri|khajuraho|madhya pradesh)\b/i

/** Inside India there is no visa and no TCS. */
export const inIndia = (place: string) => INDIA.test(place)

export function billOf(total: number, home: boolean, gst: TaxState = null, tcs: TaxState = null): Bill {
  const on = (state: TaxState, rate: number) => (state ? null : Math.round(total * rate))
  return {
    total, gst: on(gst, GST), tcs: home ? null : on(tcs, TCS),
    included: [...(gst === 'in' ? ['GST' as const] : []), ...(tcs === 'in' && !home ? ['TCS' as const] : [])],
  }
}

export const grandTotal = (b: Bill) => b.total + (b.gst ?? 0) + (b.tcs ?? 0)

/**
 * "GST included", "no TCS", "GST extra": what TEAM says of a tax, null when nothing.
 * A vendor's rate with its own GST in it ("cost 61000 including gst") says nothing of ours.
 */
export function taxSaid(text: string, tax: 'gst' | 'tcs'): 'in' | 'off' | 'on' | null {
  let said: 'in' | 'off' | 'on' | null = null
  const own = tax === 'gst' ? /\bgst\b/i : /\bt[cd]s\b/i
  for (const c of text.split(/[,;\n]|\.\s/)) {
    const all = /\b(?:all|every|sab) tax(?:es)?\b|\btax(?:es)? (?:is |are )?(?:all )?incl/i.test(c)
    if (!own.test(c) && !all) continue
    if (/\b(?:cost|net|rates?|vendor|hotels?|airport|dmc)\b/i.test(c)) continue
    if (/\b(?:not|nahi+n?|isn'?t)\b[^,]*\bincl|\bincl\w*\s+(?:not|nahi+n?)\b|\bexcl|\bextra\b|\bplus\b|\+|\balag\b|\bon top\b|\badd\b|\bwithout\b|\bupar\b/i.test(c)) said = 'on'
    else if (/\bincl|\bsahit\b|\bwith\b|\bshamil\b|\bke saath\b/i.test(c)) said = 'in'
    else if (/\bno\b|\bremove\b|\bhata\w*|\bmat\b|\bnahi+n?\b|\bwaive/i.test(c)) said = 'off'
  }
  return said
}

/** "5% GST and 2% TCS" and nothing else: it stands under the price, so not under "Not included" too. */
export const onlyTaxes = (line: string) => /\b(?:gst|tcs)\b/i.test(line) && !/[a-z]/i.test(line.replace(/\b(?:gst|tcs|taxes|tax|and|as|applicable|extra|at|of|on|the|total|package|cost|price|government|govt)\b/gi, ''))
