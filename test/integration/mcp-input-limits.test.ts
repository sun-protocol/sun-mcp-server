import http from 'http'
import type { AddressInfo } from 'net'
import { startServer, type RunningServer } from '../../src/server'

const ownerAddress = 'TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR'
const balances = [{ address: ownerAddress, type: 'TRX', balance: '100' }]
const getBalances = jest.fn(async () => balances)

jest.mock('../../src/wallet', () => ({
  initWallet: jest.fn(async () => undefined),
  resolveTronRpcOptions: () => ({}),
  toSunKitNetworkName: (network?: string) => network || 'mainnet',
}))
jest.mock('@sun-protocol/sun-kit', () => ({
  SunAPI: jest.fn(),
  SunKit: jest.fn().mockImplementation(() => ({ getBalances })),
}))
jest.mock('../../src/config', () => ({
  config: {
    transport: 'streamable-http',
    mcpHost: '127.0.0.1',
    mcpPort: 0,
    mcpPath: '/',
    mcpCorsOrigins: [],
    mcpAuthTokens: ['test-http-token'],
    mcpAllowUnauthenticatedHttp: false,
    mcpReadOnly: false,
    specConfigs: [
      {
        specPath: require('path').resolve(__dirname, '../../specs/sunio-open-api.json'),
        overlayPaths: [],
        filter: { whitelist: null, blacklist: [] },
      },
    ],
  },
}))

describe('MCP HTTP tool access and input limits', () => {
  let running: RunningServer
  let url: string

  beforeAll(async () => {
    const createServer = jest.spyOn(http, 'createServer')
    running = await startServer()
    const server = createServer.mock.results[0].value as http.Server
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
    createServer.mockRestore()
  })

  afterAll(async () => running?.close())
  beforeEach(() => getBalances.mockClear())

  async function post(body: unknown, extraHeaders: Record<string, string> = {}) {
    const encoded = JSON.stringify(body)
    return new Promise<{
      status: number | undefined
      headers: http.IncomingHttpHeaders
      text(): Promise<string>
      json(): Promise<any>
    }>((resolve, reject) => {
      const request = http.request(
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            Authorization: 'Bearer test-http-token',
            'Content-Length': Buffer.byteLength(encoded),
            ...extraHeaders,
          },
        },
        (response) => {
          let text = ''
          response.setEncoding('utf8')
          response.on('data', (chunk) => {
            text += chunk
          })
          response.once('end', () =>
            resolve({
              status: response.statusCode,
              headers: response.headers,
              text: async () => text,
              json: async () => JSON.parse(text),
            }),
          )
        },
      )
      request.setTimeout(5000, () => request.destroy(new Error('Request timed out')))
      request.once('error', reject)
      request.end(encoded)
    })
  }

  function balanceCall(tokens: unknown[]) {
    return {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'sunswap_get_balances', arguments: { ownerAddress, tokens } },
    }
  }

  it.each([
    'sunswap_read_contract',
    'sunswap_send_contract',
    'scanTransactions',
    'getFarmTransactions',
    'getTransactionsHistory',
  ])('does not advertise or dispatch the disabled tool %s', async (name) => {
    const list = await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const tools = (await list.json()) as { result: { tools: { name: string }[] } }
    const names = tools.result.tools.map((tool) => tool.name)
    expect(names).toContain('getPrice')
    expect(
      tools.result.tools.find((tool) => tool.name === 'sunswap_quote_exact_input'),
    ).toMatchObject({
      annotations: { openWorldHint: true, readOnlyHint: true },
    })
    expect(names).not.toContain(name)

    const response = await post({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name, arguments: {} },
    })
    const message = (await response.json()) as {
      result: { isError?: boolean; content: { text: string }[] }
    }
    expect(message.result.isError).toBe(true)
    expect(message.result.content[0].text).toMatch(/not found/i)
  })

  it('returns 413 for an oversized declared length before waiting for the body', async () => {
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const request = http.request(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: 'Bearer test-http-token',
          'Content-Length': 1024 * 1024 + 1,
        },
      })
      request.once('response', (incoming) => {
        request.end()
        resolve(incoming)
      })
      request.once('error', reject)
      request.setTimeout(5000, () => request.destroy(new Error('Request timed out')))
      // The server can close after the final response while a concurrent upload is still writing.
      request.flushHeaders()
    })
    expect(response.statusCode).toBe(413)
    expect(response.headers.connection).toBe('close')
    const chunks: Buffer[] = []
    for await (const chunk of response) chunks.push(chunk)
    expect(JSON.parse(Buffer.concat(chunks).toString())).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32000, message: expect.stringContaining('1048576') },
    })
  })

  it('preserves SDK error envelopes, protocol negotiation, and notification acknowledgements', async () => {
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' }
    for (const [headers, status] of [
      [{ Accept: 'application/json' }, 406],
      [{ 'Content-Type': 'text/plain; hint=application/json' }, 415],
      [{ 'MCP-Protocol-Version': 'unsupported' }, 400],
    ] as const) {
      const response = await post(ping, headers)
      expect(response.status).toBe(status)
      expect(await response.json()).toMatchObject({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000 },
      })
    }
    const invalid = await post({ unrelated: true })
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toMatchObject({ id: null, error: { code: -32700 } })
    const notification = await post({ jsonrpc: '2.0', method: 'notifications/initialized' })
    expect(notification.status).toBe(202)
    expect(await notification.text()).toBe('')
  })

  it('also rejects oversized chunked request bodies', async () => {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = http.request(
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            Authorization: 'Bearer test-http-token',
          },
        },
        (response) => {
          response.resume()
          response.once('end', () => resolve(response.statusCode))
        },
      )
      request.setTimeout(5000, () => request.destroy(new Error('Request timed out')))
      request.on('error', reject)
      request.write('{"jsonrpc":"2.0","id":1,"method":"ping","params":{"padding":"')
      request.write('x'.repeat(1024 * 1024))
      request.end('"}}')
    })
    expect(status).toBe(413)
  })

  it('rejects batches over 100 messages', async () => {
    const response = await post(
      Array.from({ length: 101 }, (_, id) => ({ jsonrpc: '2.0', id, method: 'ping' })),
    )
    expect(response.status).toBe(400)
    expect(await response.text()).toMatch(/batch/i)
  })

  it('rejects duplicate IDs before invoking a tool and preserves distinct requests', async () => {
    const call = balanceCall([{ type: 'TRX' }])
    const response = await post([call, call, { ...call, id: 2 }])
    const messages = await response.json()
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 1, error: expect.objectContaining({ code: -32600 }) }),
        expect.objectContaining({ id: 2, result: expect.any(Object) }),
      ]),
    )
    expect(getBalances).toHaveBeenCalledTimes(1)
  })

  it('rejects repeated discovery before dispatching any batch member', async () => {
    const list = { jsonrpc: '2.0', method: 'tools/list' }
    const response = await post([
      balanceCall([{ type: 'TRX' }]),
      { ...list, id: 2 },
      { ...list, id: 3 },
    ])
    const messages = await response.json()
    expect(messages.map((message: { id: number }) => message.id)).toEqual([1, 2, 3])
    for (const message of messages) expect(message.error).toMatchObject({ code: -32600 })
    expect(getBalances).not.toHaveBeenCalled()
  })

  it('rejects a batch with more than four tool calls before dispatch', async () => {
    const call = balanceCall([{ type: 'TRX' }])
    const response = await post(Array.from({ length: 5 }, (_, id) => ({ ...call, id })))
    const messages = await response.json()
    expect(messages).toHaveLength(5)
    for (const message of messages) expect(message.error).toMatchObject({ code: -32600 })
    expect(getBalances).not.toHaveBeenCalled()
  })

  it('serves discovery and a read in one batch when an extra discovery was cancelled', async () => {
    const response = await post([
      balanceCall([{ type: 'TRX' }]),
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3 } },
    ])
    const [read, list, cancelled] = await response.json()
    expect(JSON.parse(read.result.content[0].text)).toEqual(balances)
    expect(list.result.tools).toContainEqual(expect.objectContaining({ name: 'getPrice' }))
    expect(cancelled).toMatchObject({ id: 3, error: { code: -32000 } })
  })

  it('holds the shared tool budget until active batch members settle', async () => {
    let release!: () => void
    let ready!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const started = new Promise<void>((resolve) => {
      ready = resolve
    })
    getBalances.mockImplementation(async () => {
      if (getBalances.mock.calls.length === 64) ready()
      await pending
      return balances
    })
    const call = balanceCall([{ type: 'TRX' }])
    const batches = Promise.all(
      Array.from({ length: 16 }, () =>
        post(Array.from({ length: 4 }, (_, id) => ({ ...call, id }))),
      ),
    )
    try {
      await started
      const busy = await (await post(call)).json()
      expect(busy.result.isError).toBe(true)
      expect(getBalances).toHaveBeenCalledTimes(64)
    } finally {
      release()
      await batches
      getBalances.mockResolvedValue(balances)
    }
    expect((await (await post(call)).json()).result.isError).not.toBe(true)
  })

  it('rejects oversized valid token collections before the RPC handler runs', async () => {
    const response = await post(balanceCall(Array.from({ length: 10001 }, () => ({ type: 'TRX' }))))
    const message = (await response.json()) as {
      result: { isError?: boolean; content: { text: string }[] }
    }
    expect(message.result.isError).toBe(true)
    expect(message.result.content[0].text).toMatch(/limit|exceed|elements/i)
    expect(getBalances).not.toHaveBeenCalled()
  })

  it('counts nested object keys even when the schema would strip them', async () => {
    const extra = Object.fromEntries(
      Array.from({ length: 10001 }, (_, index) => [String(index), 0]),
    )
    const response = await post(balanceCall([{ type: 'TRX', extra }]))
    const message = (await response.json()) as { result: { isError?: boolean } }
    expect(message.result.isError).toBe(true)
    expect(getBalances).not.toHaveBeenCalled()
  })

  it('preserves ordinary balance calls and tool discovery', async () => {
    const response = await post(balanceCall([{ type: 'TRX' }]))
    const message = (await response.json()) as {
      result: { isError?: boolean; content: { text: string }[] }
    }
    expect(message.result.isError).not.toBe(true)
    expect(JSON.parse(message.result.content[0].text)).toEqual(balances)
    expect(getBalances).toHaveBeenCalledTimes(1)
    const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const tools = (await list.json()) as {
      result: { tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] }
    }
    expect(tools.result.tools.some((tool) => tool.name === 'sunswap_get_balances')).toBe(true)
    expect(tools.result.tools.some((tool) => tool.name === 'sunswap_swap')).toBe(false)
    expect(tools.result.tools.some((tool) => tool.name === 'sunswap_get_wallet_address')).toBe(
      false,
    )
    expect(tools.result.tools.every((tool) => tool.annotations?.readOnlyHint === true)).toBe(true)
  })

  it('rejects unauthenticated, invalid-token, and DNS-rebinding HTTP MCP requests', async () => {
    const missingAuth = await post(
      { jsonrpc: '2.0', id: 10, method: 'tools/list' },
      { Authorization: '' },
    )
    expect(missingAuth.status).toBe(401)
    expect(missingAuth.headers['www-authenticate']).toBe('Bearer')

    const wrongAuth = await post(
      { jsonrpc: '2.0', id: 11, method: 'tools/list' },
      { Authorization: 'Bearer wrong-token' },
    )
    expect(wrongAuth.status).toBe(401)

    const rebindingHost = await post(
      { jsonrpc: '2.0', id: 12, method: 'tools/list' },
      { Host: 'rebind.attacker.example:8080' },
    )
    expect(rebindingHost.status).toBe(403)
  })
})
