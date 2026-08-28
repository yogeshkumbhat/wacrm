import { describe, expect, it, vi } from 'vitest'
import { normalizeApiVersion } from './api-version'

describe('normalizeApiVersion', () => {
  it('accepts a well-formed Meta version', () => {
    expect(normalizeApiVersion('v22.0')).toBe('v22.0')
    expect(normalizeApiVersion('  v19.0  ')).toBe('v19.0')
  })

  it('falls back when unset or blank', () => {
    expect(normalizeApiVersion(undefined)).toBe('v21.0')
    expect(normalizeApiVersion('   ')).toBe('v21.0')
  })

  it.each(['21.0', 'v21', 'v21.0/', 'latest', 'v21.0.1'])(
    'rejects %s rather than building a broken URL',
    (bad) => {
      // A malformed version yields 404s from Graph that read as a
      // permissions problem — the most expensive kind of typo.
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      expect(normalizeApiVersion(bad)).toBe('v21.0')
      expect(warn).toHaveBeenCalled()
      warn.mockRestore()
    }
  )
})
