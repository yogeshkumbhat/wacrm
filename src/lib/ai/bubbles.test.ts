import { describe, expect, it } from 'vitest'
import { joinBubbles, splitBubbles, typingPauseMs } from './bubbles'

describe('splitBubbles (TC-AI-BUBBLE-01)', () => {
  it('keeps a plain reply as one message', () => {
    expect(splitBubbles('Hi there 👋')).toEqual(['Hi there 👋'])
  })
  it('splits on [[NEXT]] and trims each part', () => {
    expect(splitBubbles('Yes, full quality. [[NEXT]]\nHow many guests?')).toEqual([
      'Yes, full quality.',
      'How many guests?',
    ])
  })
  it('caps at three, folding the overflow into the last', () => {
    expect(splitBubbles('a [[NEXT]] b [[NEXT]] c [[NEXT]] d')).toEqual(['a', 'b', 'c\n\nd'])
  })
  it('drops empty parts from a stray marker', () => {
    expect(splitBubbles('[[NEXT]] only [[NEXT]]')).toEqual(['only'])
  })
  it('joinBubbles leaves no marker behind', () => {
    expect(joinBubbles('a [[NEXT]] b')).toBe('a\n\nb')
  })
})

describe('typingPauseMs', () => {
  it('stays between 1.2 s and 4 s and grows with length', () => {
    expect(typingPauseMs('ok')).toBe(1_200)
    expect(typingPauseMs('x'.repeat(500))).toBe(4_000)
    expect(typingPauseMs('x'.repeat(60))).toBeGreaterThan(typingPauseMs('x'.repeat(30)))
  })
})
