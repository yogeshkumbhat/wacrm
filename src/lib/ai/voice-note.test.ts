import { afterEach, describe, expect, it, vi } from 'vitest'
import { hearVoice, parseHeard, sameWords, voiceAllowed, voicePrompt } from './voice-note'

const env = { GEMINI_API_KEY: 'k', VOICE_NOTE_NUMBERS: '911111111111, +91 22222 22222' } as unknown as NodeJS.ProcessEnv
const reply = (o: unknown) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'hm', thought: true }, { text: JSON.stringify(o) }] } }] }))
afterEach(() => vi.unstubAllGlobals())

describe('who is listened to', () => {
  it('only listed numbers, however they are written', () => {
    expect(voiceAllowed('911111111111', env)).toBe(true)
    expect(voiceAllowed('+912222222222', env)).toBe(true)
    expect(voiceAllowed('913333333333', env)).toBe(false)
    expect(voiceAllowed('1111111111', env)).toBe(false)
    expect(voiceAllowed('', env)).toBe(false)
  })
  it('nobody without a list or a key', () => {
    expect(voiceAllowed('', { GEMINI_API_KEY: 'k' } as never)).toBe(false)
    expect(voiceAllowed('911111111111', { GEMINI_API_KEY: 'k', VOICE_NOTE_NUMBERS: '' } as never)).toBe(false)
    expect(voiceAllowed('911111111111', { VOICE_NOTE_NUMBERS: '911111111111' } as never)).toBe(false)
  })
})

describe('hearing', () => {
  const audio = { buffer: Buffer.from('abc'), mimeType: 'audio/ogg; codecs=opus' }
  it('sends the bare type, keeps the key out of the address, reads the answer', async () => {
    const f = vi.fn<(url: string, o: RequestInit) => Promise<Response>>(async () => reply({ speech: 'clear', heard: ' Kandy \n 2 nights ', asks: 'new_trip' }))
    vi.stubGlobal('fetch', f)
    expect(await hearVoice(audio, false, env)).toEqual({ text: 'Kandy 2 nights', asks: 'new_trip' })
    const [url, o] = f.mock.calls[0]
    expect(url).not.toContain('key=')
    expect(JSON.parse(o.body as string).contents[0].parts[0].inlineData.mimeType).toBe('audio/ogg')
  })
  it('tries once more when Google is busy, not when the request is wrong', async () => {
    let calls = 0
    const busy = vi.fn(async () => (++calls <= 2 ? new Response('', { status: 503 }) : reply({ speech: 'clear', heard: 'ok', asks: 'other' })))
    vi.stubGlobal('fetch', busy)
    expect((await hearVoice(audio, true, env)).text).toBe('ok')
    const bad = vi.fn(async () => new Response('', { status: 400 }))
    vi.stubGlobal('fetch', bad)
    await expect(hearVoice(audio, true, env)).rejects.toThrow('400')
    expect(bad).toHaveBeenCalledTimes(2) // one for each listener
  })
  it('two listeners who heard different things heard nothing', async () => {
    const answers = ['Create a package for Sri Lanka', 'Hello, how are you?']
    vi.stubGlobal('fetch', vi.fn(async () => reply({ speech: 'clear', heard: answers.pop(), asks: 'new_trip' })))
    expect(await hearVoice(audio, false, env)).toEqual({ text: '', asks: 'other' })
  })
  it('spelling does not count as a difference, other words do', () => {
    expect(sameWords('Ella mein 1 night aur add karo.', 'Ella me 1 night aur add karo')).toBe(true)
    expect(sameWords('Okay, PDF bhej do.', 'OK PDF bhej do')).toBe(true)
    expect(sameWords('Priya Nair, Sri Lanka', 'Priya Nayar Sri Lanka')).toBe(true)
    expect(sameWords('Kandy, Nuwara Eliya and Colombo.', 'Give me an itinerary for Goa')).toBe(false)
  })
  it('words "heard" in an empty recording are dropped', () => {
    expect(parseHeard('{"speech":"none","heard":"Kandy 4 din ka package","asks":"new_trip"}')).toEqual({ text: '', asks: 'other' })
    expect(parseHeard('{"heard":"Kandy","asks":"new_trip"}').text).toBe('')
  })
  it('a strange answer is never a command', () => {
    expect(parseHeard('{"speech":"clear","heard":5,"asks":"delete"}')).toEqual({ text: '', asks: 'other' })
    expect(() => parseHeard('')).toThrow()
  })
  it('with a draft open a change is not a new trip', () => {
    expect(voicePrompt(true)).toContain('ANOTHER itinerary')
    expect(voicePrompt(false)).not.toContain('ANOTHER itinerary')
  })
})
