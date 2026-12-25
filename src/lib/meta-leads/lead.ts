/**
 * Turning a Meta lead-form submission into what the CRM stores.
 *
 * Pure: no Supabase, no network, so the parts that are easy to get
 * subtly wrong (phone shape, custom question names, the card text) are
 * testable on their own.
 */

export interface GraphLead {
  id: string
  created_time?: string
  form_id?: string
  ad_id?: string
  ad_name?: string
  campaign_name?: string
  field_data?: { name: string; values?: string[] }[]
}

export interface ParsedLead {
  name: string
  /** Digits only with country code, the form contacts are stored in. */
  phone: string
  studio: string
  city: string
  answers: { label: string; value: string }[]
}

const NAME_KEYS = ['full_name', 'name']
const PHONE_KEYS = ['phone_number', 'phone', 'whatsapp_number']

/** Meta sends E.164; a bare ten-digit number is an Indian one typed by hand. */
export function normalizeLeadPhone(raw: string): string {
  const digits = raw.replace(/\D/g, '').replace(/^0+/, '')
  return digits.length === 10 ? `91${digits}` : digits
}

/** `weddings_per_year?` → `Weddings per year` */
export function labelFor(key: string): string {
  const text = key.replace(/_/g, ' ').replace(/\s+/g, ' ').replace(/[?:\s]+$/, '').trim()
  return text ? text[0].toUpperCase() + text.slice(1) : key
}

export function parseLead(lead: GraphLead): ParsedLead {
  const fields = (lead.field_data ?? []).map((f) => ({
    key: f.name.toLowerCase(),
    label: labelFor(f.name),
    value: (f.values ?? []).join(', ').trim(),
  }))
  const exact = (keys: string[]) => fields.find((f) => keys.includes(f.key))?.value ?? ''
  const containing = (word: string) => fields.find((f) => f.key.includes(word))?.value ?? ''

  const first = exact(['first_name'])
  const last = exact(['last_name'])
  return {
    name: exact(NAME_KEYS) || [first, last].filter(Boolean).join(' '),
    phone: normalizeLeadPhone(exact(PHONE_KEYS)),
    studio: containing('studio'),
    city: containing('city'),
    answers: fields.filter((f) => f.value).map(({ label, value }) => ({ label, value })),
  }
}

/** Calendar date in India, where the calls are made. */
export function indiaDate(at: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(at)
}

export function dealTitle(lead: ParsedLead): string {
  const who = lead.studio || lead.name || lead.phone
  return `${who}${lead.city ? `, ${lead.city}` : ''} · new form lead, call today`
}

export function dealNote(lead: ParsedLead, source: GraphLead, at: Date): string {
  const ad = [source.campaign_name, source.ad_name].filter(Boolean).join(' / ')
  return [
    `${indiaDate(at)}: filled in the Meta form${ad ? ` (${ad})` : source.ad_id ? ` (ad ${source.ad_id})` : ''}`,
    ...lead.answers.map((a) => `${a.label}: ${a.value}`),
  ].join('\n')
}
