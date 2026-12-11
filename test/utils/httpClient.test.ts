import dns from 'node:dns'
import {
  fetchFromUrl,
  fetchWithNetworkPolicy,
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

  it('checks mixed DNS answers in the fetch connector before connecting', async () => {
    type LookupAll = (
      hostname: string,
      options: dns.LookupAllOptions,
      callback: (error: null, addresses: dns.LookupAddress[]) => void,
    ) => void
    const resolver = dns as { lookup: LookupAll }
    const lookup = jest.spyOn(resolver, 'lookup').mockImplementation((_host, _opts, callback) =>
      process.nextTick(callback, null, [
        { address: '2606:4700:4700::1111', family: 6 },
        { address: '192.0.2.42', family: 4 },
      ]),
    )
    await expect(
      fetchWithNetworkPolicy(new URL('https://connector.invalid'), { redirect: 'error' }, true),
    ).rejects.toMatchObject({
      cause: { message: 'Blocked non-public DNS result' },
    })
    expect(lookup).toHaveBeenCalledWith(
      'connector.invalid',
      expect.objectContaining({ all: true }),
      expect.any(Function),
    )
    expect(lookup).toHaveBeenCalledTimes(1)
  })

  it('uses the public connector at every redirect and honors a scoped private opt-in', async () => {
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'https://redirect.invalid/spec' } }),
      )
      .mockResolvedValueOnce(new Response('second hop'))
      .mockResolvedValueOnce(new Response('private spec'))
    await expect(
      fetchFromUrl('https://first.invalid/spec', { allowPrivateUrls: false }),
    ).resolves.toBe('second hop')
    await expect(fetchFromUrl('http://127.0.0.1/spec', { allowPrivateUrls: true })).resolves.toBe(
      'private spec',
    )
    const guarded = expect.objectContaining({ dispatcher: expect.anything() })
    expect(fetch).toHaveBeenNthCalledWith(1, 'https://first.invalid/spec', guarded)
    expect(fetch).toHaveBeenNthCalledWith(2, 'https://redirect.invalid/spec', guarded)
    expect(fetch.mock.calls[2][1]).not.toHaveProperty('dispatcher')
  })

  it('charges decoded chunks to the caller budget and cancels the stream on exhaustion', async () => {
    const cancel = jest.fn()
    const controller = new AbortController()
    const consumeBytes = jest.fn(() => {
      throw new Error('document budget exhausted')
    })
    const response = new Response(
      new ReadableStream({
        start(stream) {
          stream.enqueue(new TextEncoder().encode('图'))
        },
        cancel,
      }),
    )
    const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response)
    const transfer = { signal: controller.signal, consumeBytes }
    await expect(fetchFromUrl('https://budget.invalid', {}, transfer)).rejects.toThrow(
      'document budget exhausted',
    )
    expect(consumeBytes).toHaveBeenCalledWith(3)
    expect(cancel).toHaveBeenCalledTimes(1)

    controller.abort(new Error('graph deadline'))
    await expect(fetchFromUrl('https://budget.invalid', {}, transfer)).rejects.toThrow(
      'graph deadline',
    )
    expect(fetch).toHaveBeenCalledTimes(1)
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
