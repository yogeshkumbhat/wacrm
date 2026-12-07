import { describe, it, expect } from 'vitest'

describe('todayLine', () => {
  it('gives the date in India time, so a late-evening UTC clock is already tomorrow', async () => {
    const { todayLine, buildSystemPrompt } = await import('./defaults')
    expect(todayLine(new Date('2026-12-07T20:00:00Z'))).toBe(
      'Today is Tuesday, 8 December 2026 (India time). A date the customer gives without a year means its next occurrence from today; never use a date in the past.',
    )
    expect(buildSystemPrompt({ userPrompt: null, mode: 'auto_reply', now: new Date('2026-12-07T06:00:00Z') })).toContain('Today is Monday, 7 December 2026')
  })
})
