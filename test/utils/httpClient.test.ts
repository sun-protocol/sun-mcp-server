import {
  fetchFromUrl,
  isPrivateOrLocalHost,
  readBoundedResponseText,
} from '../../src/utils/httpClient'

describe('httpClient utilities', () => {
  afterEach(() => {
    jest.restoreAllMocks()
    delete process.env.FETCH_TIMEOUT_MS
    delete process.env.FETCH_MAX_BYTES
  })

  it('blocks loopback, RFC1918, CGNAT, link-local, documentation, and non-unicast IPv6 literals', () => {
    for (const host of [
      'localhost',
      'sub.localhost',
      '127.0.0.1',
      '10.0.0.1',
      '100.64.0.1',
      '169.254.169.254',
      '192.168.1.1',
      '[::1]',
      '[fc00::1]',
      '[fe80::1]',
      '[2001:db8::1]',
      '[2002::1]',
    ]) {
      expect(isPrivateOrLocalHost(host)).toBe(true)
    }
    expect(isPrivateOrLocalHost('8.8.8.8')).toBe(false)
    expect(isPrivateOrLocalHost('open.sun.io')).toBe(false)
  })

  it('decodes split UTF-8 and cancels the decoded stream at the byte limit', async () => {
    const bytes = new TextEncoder().encode('水')
    const cancel = jest.fn()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 1))
        controller.enqueue(bytes.subarray(1))
      },
      cancel,
    })
    await expect(
      readBoundedResponseText(new Response(stream, { headers: { 'Content-Length': '1' } }), 2),
    ).rejects.toThrow('exceeds 2 bytes')
    expect(cancel).toHaveBeenCalledTimes(1)

    const exact = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.subarray(0, 1))
          controller.enqueue(bytes.subarray(1))
          controller.close()
        },
      }),
    )
    await expect(readBoundedResponseText(exact, 3)).resolves.toBe('水')
  })

  it('falls back safely on non-numeric FETCH_TIMEOUT_MS/FETCH_MAX_BYTES and preserves sanitized HTTP error reasons', async () => {
    process.env.FETCH_TIMEOUT_MS = 'not-a-number'
    process.env.FETCH_MAX_BYTES = 'not-a-number'

    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('not found', { status: 404, statusText: 'Not Found' }))

    await expect(fetchFromUrl('https://service.example/spec.json?token=secret')).rejects.toThrow(
      /Remote fetch failed: HTTP error! status: 404/,
    )
  })
})
