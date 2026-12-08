import type { IncomingMessage } from 'http'
import { PassThrough } from 'stream'
import { McpBodyAdmission } from '../../src/utils/mcpBodyAdmission'

const ping = { jsonrpc: '2.0', id: 1, method: 'ping' }

function request(peer = '127.0.0.1') {
  return Object.assign(new PassThrough(), {
    headers: { accept: 'application/json, text/event-stream', 'x-forwarded-for': '' },
    headersDistinct: { 'content-type': ['application/json'] },
    socket: { remoteAddress: peer },
  }) as unknown as IncomingMessage & PassThrough
}

describe('MCP request body admission', () => {
  it('charges incomplete bodies to the socket peer and releases capacity on end or disconnect', async () => {
    const admission = new McpBodyAdmission()
    const requests = Array.from({ length: 8 }, () => request())
    const reads = requests.map((req) => admission.receive(req).catch((error) => error.status))
    const next = request()
    next.headers['x-forwarded-for'] = '192.0.2.1'
    await expect(admission.receive(next)).rejects.toMatchObject({ status: 503 })
    const other = request('192.0.2.2')
    const otherResult = admission.receive(other)
    other.end(JSON.stringify(ping))
    await expect(otherResult).resolves.toEqual(ping)

    requests[0].destroy()
    expect(await reads[0]).toBe(400)
    const accepted = admission.receive(next)
    next.end(JSON.stringify(ping))
    await expect(accepted).resolves.toEqual(ping)
    admission.close()
    expect(await Promise.all(reads.slice(1))).toEqual(Array(7).fill(503))
  })

  it('bounds global capacity across peers', async () => {
    const admission = new McpBodyAdmission()
    const reads = Array.from({ length: 32 }, (_, index) =>
      admission.receive(request(`192.0.2.${index + 1}`)).catch((error) => error.status),
    )
    await expect(admission.receive(request())).rejects.toMatchObject({ status: 503 })
    admission.close()
    expect(await Promise.all(reads)).toEqual(Array(32).fill(503))
  })

  it('uses an absolute receiving deadline even when bytes arrive before expiry', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    try {
      const req = request()
      const admission = new McpBodyAdmission()
      const result = expect(admission.receive(req)).rejects.toMatchObject({ status: 408 })
      await jest.advanceTimersByTimeAsync(9_900)
      req.write('{')
      await jest.advanceTimersByTimeAsync(100)
      await result
      expect(req.listenerCount('readable')).toBe(0)
      expect(jest.getTimerCount()).toBe(0)
    } finally {
      jest.useRealTimers()
    }
  })

  it('preserves SDK header precedence, duplicate media-type rejection and BOM decoding', async () => {
    const admission = new McpBodyAdmission()
    const req = request()
    req.headers.accept = 'application/json'
    req.headersDistinct['content-type'] = ['application/json', 'text/plain']
    await expect(admission.receive(req)).rejects.toMatchObject({ status: 406 })
    req.headers.accept = 'application/json, text/event-stream'
    await expect(admission.receive(req)).rejects.toMatchObject({ status: 415 })
    req.headersDistinct['content-type'] = ['Application/JSON; charset=utf-8']
    const accepted = admission.receive(req)
    req.end('\uFEFF' + JSON.stringify(ping))
    await expect(accepted).resolves.toEqual(ping)
  })

  it.each(['{', 'null'])('preserves the parse error code for %s', async (body) => {
    const admission = new McpBodyAdmission()
    const req = request()
    const result = expect(admission.receive(req)).rejects.toMatchObject({
      status: 400,
      rpcCode: -32700,
    })
    req.end(body)
    await result
  })
})
