import { describe, expect, it } from 'vitest'
import { extractDocuments } from './documents'

const PDF = 'https://crm.fotolama.com/supabase/storage/v1/object/public/flow-media/mytriplama/MyTripLama-SriLanka-8N9D-Comfort.pdf'

describe('extractDocuments', () => {
  it('turns the proposal line into a document and keeps the rest', () => {
    const r = extractDocuments(`Here is your plan.\n- Total: approx Rs 1,50,600\nYour full proposal with photos: ${PDF}\nShall we go ahead?`)
    expect(r.text).toBe('Here is your plan.\n- Total: approx Rs 1,50,600\nShall we go ahead?')
    expect(r.documents).toEqual([{ url: PDF, filename: 'MyTripLama-SriLanka-8N9D-Comfort.pdf', caption: 'Your full proposal with photos' }])
  })
  it('leaves other links alone', () => {
    const r = extractDocuments('See https://mytriplama.com/pay/abc and https://example.com/a.pdf')
    expect(r.documents).toEqual([])
    expect(r.text).toBe('See https://mytriplama.com/pay/abc and https://example.com/a.pdf')
  })
  it('handles two PDFs to compare', () => {
    const r = extractDocuments(`Comfort: ${PDF}\nPremium: ${PDF.replace('Comfort', 'Premium')}`)
    expect(r.documents.map((d) => d.caption)).toEqual(['Comfort', 'Premium'])
    expect(r.text).toBe('')
  })
})
