import { describe, expect, it } from 'vitest'
import { extractDocuments, planReplySends } from './documents'

const PDF = 'https://crm.fotolama.com/supabase/storage/v1/object/public/flow-media/mytriplama/MyTripLama-SriLanka-8N9D-Comfort.pdf'

describe('extractDocuments', () => {
  it('turns the proposal line into a document and keeps the rest', () => {
    const r = extractDocuments(`Here is your plan.\n- Total: approx Rs 1,50,600\nYour full proposal with photos: ${PDF}\nShall we go ahead?`)
    expect(r.text).toBe('Here is your plan.\n- Total: approx Rs 1,50,600\nShall we go ahead?')
    expect(r.documents).toEqual([{ kind: 'document', url: PDF, filename: 'MyTripLama-SriLanka-8N9D-Comfort.pdf', caption: 'Your full proposal with photos' }])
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
  it('turns a tutorial video line into a WhatsApp video with its caption', () => {
    const MP4 = 'https://dashboard.fotolama.com/tutorial-videos/intro-host.mp4'
    const r = extractDocuments(`Here's a 75 second walkthrough for hosts:\n${MP4}\nWant me to set up your free trial?`)
    expect(r.documents).toEqual([{ kind: 'video', url: MP4, filename: 'intro-host.mp4', caption: '' }])
    expect(r.text).toBe("Here's a 75 second walkthrough for hosts:\nWant me to set up your free trial?")
  })
  it('keeps the label on a same-line video', () => {
    const r = extractDocuments('How FotoLama works for photographers: https://dashboard.fotolama.com/tutorial-videos/intro.mp4')
    expect(r.documents[0]).toMatchObject({ kind: 'video', caption: 'How FotoLama works for photographers' })
    expect(r.text).toBe('')
  })
  it('never turns a plain http mp4 into media', () => {
    const r = extractDocuments('old link http://example.com/a.mp4')
    expect(r.documents).toEqual([])
  })
  it('sends a sales-kit brochure as a document and a comparison card as an image', () => {
    const PDF2 = 'https://dashboard.fotolama.com/sales-kit/fotolama-pricing-hosts.pdf'
    const JPG = 'https://dashboard.fotolama.com/sales-kit/quality-comparison-1.jpg'
    const r = extractDocuments(`Here are our host plans: ${PDF2}\nSame photo, zoomed in: ${JPG}\nWhich one fits?`)
    expect(r.documents).toEqual([
      { kind: 'document', url: PDF2, filename: 'fotolama-pricing-hosts.pdf', caption: 'Here are our host plans' },
      { kind: 'image', url: JPG, filename: 'quality-comparison-1.jpg', caption: 'Same photo, zoomed in' },
    ])
    expect(r.text).toBe('Which one fits?')
  })
  it('leaves images outside a sales kit as text', () => {
    const r = extractDocuments('look https://example.com/photo.jpg')
    expect(r.documents).toEqual([])
  })
})

describe('planReplySends', () => {
  const video = { kind: 'video' as const, url: 'https://x/intro.mp4', filename: 'intro.mp4', caption: "Here's the video" }
  const pdf = { kind: 'document' as const, url: 'https://x/sales-kit/p.pdf', filename: 'p.pdf', caption: 'Price list' }

  it('sends one attachment with the text as its caption: one message', () => {
    expect(planReplySends('Plans start at ₹2,500 + GST a quarter.', [pdf])).toEqual([
      { type: 'media', doc: { ...pdf, caption: 'Plans start at ₹2,500 + GST a quarter.' } },
    ])
  })
  it('a plain text reply stays one text', () => {
    expect(planReplySends('Hi, how can I help?', [])).toEqual([{ type: 'text', text: 'Hi, how can I help?' }])
  })
  it('an attachment with no text keeps its own label', () => {
    expect(planReplySends('', [video])).toEqual([{ type: 'media', doc: video }])
  })
  it('two attachments: text first, then each file', () => {
    expect(planReplySends('Here you go.', [video, pdf]).map((s) => s.type)).toEqual(['text', 'media', 'media'])
  })
  it('a text too long for a caption goes first, then the file', () => {
    const long = 'a'.repeat(1025)
    expect(planReplySends(long, [pdf])).toEqual([{ type: 'text', text: long }, { type: 'media', doc: pdf }])
  })
})
