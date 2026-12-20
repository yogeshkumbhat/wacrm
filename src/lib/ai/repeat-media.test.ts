import { describe, expect, it } from 'vitest'
import { extractDocuments } from './documents'
import { asksForMediaAgain, dropRepeatedMedia, stripMediaNotes } from './repeat-media'

const INTRO = 'https://dashboard.fotolama.com/tutorial-videos/intro.mp4'
const run = (reply: string, sent: string[]) => {
  const { text, documents } = extractDocuments(reply)
  return dropRepeatedMedia(text, documents, new Set(sent))
}

describe('dropRepeatedMedia', () => {
  it('does not send the intro video a second time, nor the line that introduced it', () => {
    const out = run(`Anand, nice.\n\nHere's the 75 second walkthrough:\n${INTRO}`, [INTRO])
    expect(out.documents).toEqual([])
    expect(out.body).toBe('Anand, nice.')
  })
  it('keeps a first send untouched', () => {
    const out = run(`Ye dekho 👇\n${INTRO}`, [])
    expect(out.documents).toHaveLength(1)
    expect(out.body).toBe('Ye dekho 👇')
  })
  it('keeps other text when the repeat had no intro line', () => {
    expect(run(`Aapka Instagram kya hai?\n${INTRO}`, [INTRO]).body).toBe('Aapka Instagram kya hai?')
  })
  it('leaves nothing when the reply was only the repeat', () => {
    expect(run(`Ye video dekho:\n${INTRO}`, [INTRO])).toEqual({ body: '', documents: [] })
  })
})

describe('asksForMediaAgain', () => {
  it.each(['video nahi khula', 'send it again please', 'PDF bhejo', 'phir se bhejo'])('%s', (t) =>
    expect(asksForMediaAgain(t)).toBe(true))
  it.each(['Anand gujarat', 'ok', 'kitna price hai'])('not: %s', (t) =>
    expect(asksForMediaAgain(t)).toBe(false))
})

describe('stripMediaNotes', () => {
  it('removes a note the model copied from its context, and nothing else', () => {
    expect(stripMediaNotes('(We sent a video.)\nAapka Instagram kya hai?')).toBe('Aapka Instagram kya hai?')
    expect(stripMediaNotes('Haan (400 guests tak).')).toBe('Haan (400 guests tak).')
  })
})
