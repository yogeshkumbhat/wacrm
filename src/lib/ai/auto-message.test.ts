import { describe, it, expect } from 'vitest'
import { looksAutomated, IGNORE_SENTINEL } from './auto-message'
import { parseGeneration } from './generate'

describe('looksAutomated', () => {
  it.each([
    'Thank you for contacting Shutter Stories! We will get back to you shortly.',
    'Thanks for reaching out. We’ll respond as soon as possible.',
    'This is an automated message. Our business hours are 10am–7pm.',
    'We are currently away. Please leave a message.',
    'Hello! How can we help you?',
  ])('flags a WhatsApp Business greeting/away message: %s', (t) => {
    expect(looksAutomated(t)).toBe(true)
  })

  it.each([
    'Hi, how much for a wedding with 400 guests?',
    'thanks, will check and get back',
    'ok send me the link',
    'Bhai price kya hai?',
  ])('leaves a real person alone: %s', (t) => {
    expect(looksAutomated(t)).toBe(false)
  })
})

describe('parseGeneration with the ignore sentinel', () => {
  it('turns [[IGNORE]] into a silent no-op, never a handoff', () => {
    const r = parseGeneration(IGNORE_SENTINEL)
    expect(r).toMatchObject({ ignore: true, handoff: false, text: '' })
  })
})
