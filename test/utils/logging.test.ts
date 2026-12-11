import { safeErrorCode, safeUrlForLogging, sanitizeErrorText } from '../../src/utils/logging'

describe('safe logging metadata', () => {
  it('keeps only the origin when the URL contains path, query and userinfo credentials', () => {
    const secretUrl =
      'https://user:password-fixture@example.test/signed-path-fixture/spec.json?token=query-fixture#fragment-fixture'

    expect(safeUrlForLogging(secretUrl)).toBe('https://example.test')
    expect(sanitizeErrorText(`Cannot load document at ${secretUrl}`)).toBe(
      'Cannot load document at https://example.test',
    )
  })

  it('does not return malformed URLs or attacker-controlled error codes', () => {
    expect(safeUrlForLogging('not a URL?secret=query-fixture')).toBe('[invalid URL]')
    expect(safeErrorCode('ERR_NETWORK')).toBe('ERR_NETWORK')
    expect(safeErrorCode('bad-code secret-fixture')).toBe('UNKNOWN')
  })
})
