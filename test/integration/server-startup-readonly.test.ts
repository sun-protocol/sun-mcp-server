import { PassThrough } from 'stream'

describe('server startup in read-only mode', () => {
  afterEach(() => {
    jest.resetModules()
    jest.clearAllMocks()
  })

  it('starts successfully when wallet resolution fails and initializes SunKit without a wallet', async () => {
    const sunKitCtor = jest.fn().mockImplementation(function SunKitMock(this: any, options: any) {
      this.options = options
    })
    const sunApiCtor = jest.fn().mockImplementation(function SunApiMock(this: any) {
      return this
    })
    const registerSunswapTools = jest.fn()
    const connect = jest.fn(async () => undefined)
    const close = jest.fn(async () => undefined)
    const tool = jest.fn()

    jest.doMock('@bankofai/agent-wallet', () => ({
      resolveWalletProvider: jest.fn(() => {
        throw new Error('wallet unavailable')
      }),
    }))

    jest.doMock('@sun-protocol/sun-kit', () => ({
      SunKit: sunKitCtor,
      SunAPI: sunApiCtor,
      createReadonlyTronWeb: jest.fn(),
    }))

    jest.doMock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
      McpServer: jest.fn().mockImplementation(function McpServerMock(this: any) {
        this.registerTool = tool
        this.connect = connect
        this.close = close
      }),
    }))

    jest.doMock('@modelcontextprotocol/sdk/server/stdio.js', () => ({
      StdioServerTransport: jest.fn().mockImplementation(function StdioServerTransportMock(
        this: any,
      ) {
        return this
      }),
    }))

    jest.doMock('@modelcontextprotocol/sdk/server/streamableHttp.js', () => ({
      StreamableHTTPServerTransport: jest.fn(),
    }))

    jest.doMock('../../src/config', () => ({
      config: {
        transport: 'stdio',
        specConfigs: [
          {
            specPath: '/tmp/test-spec.json',
            overlayPaths: [],
            targetApiBaseUrl: 'https://example.com',
            requestTimeoutMs: 30000,
            customHeaders: {},
            disableXMcp: false,
            filter: { whitelist: null, blacklist: [] },
          },
        ],
      },
    }))

    jest.doMock('../../src/openapiProcessor', () => ({
      getProcessedOpenApi: jest.fn(async () => ({
        info: { title: 'Test API', version: '1.0.0' },
        paths: {},
      })),
    }))

    jest.doMock('../../src/mcpMapper', () => ({
      ...jest.requireActual('../../src/mcpMapper'),
      mapOpenApiToMcpTools: jest.fn(() => []),
    }))

    jest.doMock('../../src/tools', () => ({
      registerSunswapTools,
    }))

    const { startServer } = await import('../../src/server')

    const runningServer = await startServer()
    expect(sunKitCtor).toHaveBeenCalledWith(
      expect.objectContaining({
        wallet: undefined,
        network: 'mainnet',
      }),
    )
    expect(registerSunswapTools).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({
        api: expect.anything(),
        kit: expect.anything(),
      }),
    )
    await runningServer.close()
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('creates a fresh MCP server per stateless streamable HTTP request', async () => {
    const sunKitCtor = jest.fn().mockImplementation(function SunKitMock(this: any, options: any) {
      this.options = options
    })
    const sunApiCtor = jest.fn().mockImplementation(function SunApiMock(this: any) {
      return this
    })
    const registerSunswapTools = jest.fn()
    const connect = jest.fn(async () => undefined)
    const close = jest.fn(async () => undefined)
    const tool = jest.fn()
    let releaseReadRequest!: () => void
    let releaseWriteRequest!: () => void
    const readRequestGate = new Promise<void>((resolve) => {
      releaseReadRequest = resolve
    })
    const writeRequestGate = new Promise<void>((resolve) => {
      releaseWriteRequest = resolve
    })
    const handleRequest = jest.fn(async (req: any, res: any) => {
      if (req.headers['x-request-kind'] === 'read') await readRequestGate
      if (req.headers['x-request-kind'] === 'write') await writeRequestGate
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })

    let requestHandler: ((req: any, res: any) => Promise<void>) | undefined
    const httpServer: any = {
      on: jest.fn(),
      listen: jest.fn((_port: number, _host: string, callback: () => void) => {
        callback()
        return httpServer
      }),
      close: jest.fn((callback: (error?: Error) => void) => {
        callback()
        return httpServer
      }),
      closeIdleConnections: jest.fn(),
      closeAllConnections: jest.fn(),
    }
    const createServer = jest.fn((handler) => {
      requestHandler = (request, response) => {
        if (request instanceof PassThrough) return handler(request, response)
        const stream = Object.assign(new PassThrough(), request, {
          headers: { accept: 'application/json, text/event-stream', ...request.headers },
          headersDistinct: { 'content-type': ['application/json'] },
          socket: { remoteAddress: '127.0.0.1' },
        })
        stream.end(JSON.stringify({ jsonrpc: '2.0', method: 'ping', id: 1 }))
        return handler(stream, response)
      }
      return httpServer
    })
    const serverConfig = {
      transport: 'streamable-http',
      mcpHost: '127.0.0.1',
      mcpPort: 18080,
      mcpPath: '/',
      mcpCorsOrigins: ['https://allowed.example'],
      mcpAuthTokens: ['test-token'],
      mcpAllowUnauthenticatedHttp: false,
      mcpReadOnly: false,
      specConfigs: [
        {
          specPath: '/tmp/test-spec.json',
          overlayPaths: [],
          targetApiBaseUrl: 'https://example.com',
          requestTimeoutMs: 30000,
          customHeaders: {},
          disableXMcp: false,
          filter: { whitelist: null, blacklist: [] },
        },
      ],
    }

    jest.dontMock('../../src/tools')
    jest.doMock('http', () => ({
      createServer,
    }))

    jest.doMock('@bankofai/agent-wallet', () => ({
      resolveWalletProvider: jest.fn(() => {
        throw new Error('wallet unavailable')
      }),
    }))

    jest.doMock('@sun-protocol/sun-kit', () => ({
      SunKit: sunKitCtor,
      SunAPI: sunApiCtor,
      createReadonlyTronWeb: jest.fn(),
    }))

    const McpServer = jest.fn().mockImplementation(function McpServerMock(this: any) {
      this.registerTool = tool
      this.connect = connect
      this.close = close
    })
    jest.doMock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
      McpServer,
    }))

    jest.doMock('@modelcontextprotocol/sdk/server/stdio.js', () => ({
      StdioServerTransport: jest.fn(),
    }))

    const StreamableHTTPServerTransport = jest
      .fn()
      .mockImplementation(function StreamableHTTPServerTransportMock(this: any) {
        this.handleRequest = handleRequest
        this.onerror = undefined
      })
    jest.doMock('@modelcontextprotocol/sdk/server/streamableHttp.js', () => ({
      StreamableHTTPServerTransport,
    }))

    jest.doMock('../../src/config', () => ({
      config: serverConfig,
    }))

    jest.doMock('../../src/openapiProcessor', () => ({
      getProcessedOpenApi: jest.fn(async () => ({
        info: { title: 'Test API', version: '1.0.0' },
        paths: {},
      })),
    }))

    jest.doMock('../../src/mcpMapper', () => ({
      ...jest.requireActual('../../src/mcpMapper'),
      mapOpenApiToMcpTools: jest.fn(() => []),
    }))

    jest.doMock('../../src/tools', () => ({
      registerSunswapTools,
    }))

    const { startServer } = await import('../../src/server')

    const runningServer = await startServer()
    expect(requestHandler).toBeDefined()

    const createResponse = () => {
      const listeners: Record<string, () => void> = {}
      const response: any = {
        headersSent: false,
        writableEnded: false,
        setHeader: jest.fn(),
        once: jest.fn((event: string, listener: () => void) => {
          listeners[event] = listener
          return response
        }),
        writeHead: jest.fn(function (this: any) {
          this.headersSent = true
          return this
        }),
        end: jest.fn(function (this: any) {
          this.writableEnded = true
          listeners.close?.()
          return this
        }),
      }
      return response
    }

    const pendingPost = () =>
      Object.assign(new PassThrough(), {
        method: 'POST',
        url: '/mcp',
        headers: {
          host: '127.0.0.1',
          authorization: 'Bearer test-token',
          accept: 'application/json, text/event-stream',
        },
        headersDistinct: { 'content-type': ['application/json'] },
        socket: { remoteAddress: '127.0.0.1' },
      })
    const incomplete = pendingPost()
    const intakeResponse = createResponse()
    const receiving = requestHandler!(incomplete, intakeResponse)
    incomplete.write('{')
    await new Promise(setImmediate)
    expect(McpServer).not.toHaveBeenCalled()
    expect(runningServer.getInFlightRequestCount()).toBe(0)
    incomplete.end('}')
    await receiving
    expect(intakeResponse.writeHead).toHaveBeenCalledWith(400, expect.any(Object))
    expect(McpServer).not.toHaveBeenCalled()

    const optionsResponse = createResponse()
    await requestHandler!(
      {
        method: 'OPTIONS',
        url: '/',
        headers: { host: '127.0.0.1:18080', origin: 'https://unknown.example' },
      },
      optionsResponse,
    )

    expect(optionsResponse.writeHead).toHaveBeenCalledWith(403, {
      'Content-Type': 'application/json',
    })
    expect(optionsResponse.setHeader).not.toHaveBeenCalledWith(
      'Access-Control-Allow-Origin',
      expect.anything(),
    )

    const authorizationPreflightResponse = createResponse()
    await requestHandler!(
      {
        method: 'OPTIONS',
        url: '/',
        headers: {
          host: '127.0.0.1:18080',
          origin: 'https://allowed.example',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'Content-Type, Authorization',
        },
      },
      authorizationPreflightResponse,
    )
    expect(authorizationPreflightResponse.writeHead).toHaveBeenCalledWith(204)
    expect(authorizationPreflightResponse.setHeader).toHaveBeenCalledWith(
      'Access-Control-Allow-Origin',
      'https://allowed.example',
    )
    expect(authorizationPreflightResponse.setHeader).toHaveBeenCalledWith(
      'Access-Control-Allow-Headers',
      expect.stringContaining('Authorization'),
    )

    const unknownHeaderResponse = createResponse()
    await requestHandler!(
      {
        method: 'OPTIONS',
        url: '/',
        headers: {
          host: '127.0.0.1:18080',
          origin: 'https://allowed.example',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'X-Unknown-Header',
        },
      },
      unknownHeaderResponse,
    )
    expect(unknownHeaderResponse.writeHead).toHaveBeenCalledWith(403, {
      'Content-Type': 'application/json',
    })

    const getResponse = createResponse()
    await requestHandler!(
      { method: 'GET', url: '/', headers: { host: '127.0.0.1:18080' } },
      getResponse,
    )

    expect(getResponse.writeHead).toHaveBeenCalledWith(405, {
      'Content-Type': 'application/json',
    })
    expect(getResponse.setHeader).toHaveBeenCalledWith('Allow', 'POST, OPTIONS')

    await requestHandler!(
      {
        method: 'POST',
        url: '/',
        headers: {
          host: '127.0.0.1:18080',
          origin: 'https://allowed.example',
          authorization: 'Bearer test-token',
        },
      },
      createResponse(),
    )
    await requestHandler!(
      {
        method: 'POST',
        url: '/',
        headers: { host: '127.0.0.1:18080', authorization: 'Bearer test-token' },
      },
      createResponse(),
    )
    await requestHandler!(
      {
        method: 'POST',
        url: '/mcp',
        headers: { host: '127.0.0.1:18080', authorization: 'Bearer test-token' },
      },
      createResponse(),
    )

    const unauthenticatedPostResponse = createResponse()
    await requestHandler!(
      { method: 'POST', url: '/mcp', headers: { host: '127.0.0.1:18080' } },
      unauthenticatedPostResponse,
    )
    expect(unauthenticatedPostResponse.writeHead).toHaveBeenCalledWith(401, {
      'Content-Type': 'application/json',
    })
    expect(unauthenticatedPostResponse.setHeader).toHaveBeenCalledWith('WWW-Authenticate', 'Bearer')

    const notFoundResponse = createResponse()
    await requestHandler!(
      { method: 'POST', url: '/other', headers: { host: '127.0.0.1:18080' } },
      notFoundResponse,
    )

    expect(notFoundResponse.writeHead).toHaveBeenCalledWith(404, {
      'Content-Type': 'application/json',
    })

    const healthResponse = createResponse()
    await requestHandler!(
      { method: 'GET', url: '/healthz', headers: { host: '127.0.0.1:18080' } },
      healthResponse,
    )
    expect(healthResponse.writeHead).toHaveBeenCalledWith(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    })
    expect(healthResponse.end).toHaveBeenCalledWith(JSON.stringify({ status: 'ok' }))
    expect(registerSunswapTools).toHaveBeenCalledTimes(1)

    expect(McpServer).toHaveBeenCalledTimes(3)
    expect(StreamableHTTPServerTransport).toHaveBeenCalledTimes(3)
    expect(StreamableHTTPServerTransport).toHaveBeenNthCalledWith(1, {
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: 1024 * 1024,
    })
    expect(connect).toHaveBeenCalledTimes(3)
    expect(handleRequest).toHaveBeenCalledTimes(3)
    expect(close).toHaveBeenCalledTimes(3)

    serverConfig.mcpCorsOrigins = ['*']
    const wildcardAuthorizationResponse = createResponse()
    await requestHandler!(
      {
        method: 'OPTIONS',
        url: '/',
        headers: {
          host: '127.0.0.1:18080',
          origin: 'https://browser.example',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'Authorization',
        },
      },
      wildcardAuthorizationResponse,
    )
    expect(wildcardAuthorizationResponse.writeHead).toHaveBeenCalledWith(204)
    expect(wildcardAuthorizationResponse.setHeader).toHaveBeenCalledWith(
      'Access-Control-Allow-Origin',
      '*',
    )
    expect(wildcardAuthorizationResponse.setHeader).not.toHaveBeenCalledWith(
      'Access-Control-Allow-Credentials',
      expect.anything(),
    )

    const cookieCredentialResponse = createResponse()
    await requestHandler!(
      {
        method: 'OPTIONS',
        url: '/',
        headers: {
          host: '127.0.0.1:18080',
          origin: 'https://browser.example',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'Cookie',
        },
      },
      cookieCredentialResponse,
    )
    expect(cookieCredentialResponse.writeHead).toHaveBeenCalledWith(403, {
      'Content-Type': 'application/json',
    })

    const readResponse = createResponse()
    const writeResponse = createResponse()
    const readRequest = requestHandler!(
      {
        method: 'POST',
        url: '/',
        headers: {
          host: '127.0.0.1:18080',
          authorization: 'Bearer test-token',
          'x-request-kind': 'read',
        },
      },
      readResponse,
    )
    const writeRequest = requestHandler!(
      {
        method: 'POST',
        url: '/',
        headers: {
          host: '127.0.0.1:18080',
          authorization: 'Bearer test-token',
          'x-request-kind': 'write',
        },
      },
      writeResponse,
    )

    await new Promise(setImmediate)
    expect(runningServer.getInFlightRequestCount()).toBe(2)

    const heldRequests: Promise<void>[] = []
    for (let i = 0; i < 62; i++) {
      heldRequests.push(
        requestHandler!(
          {
            method: 'POST',
            url: '/',
            headers: {
              host: '127.0.0.1:18080',
              authorization: 'Bearer test-token',
              'x-request-kind': 'read',
            },
          },
          createResponse(),
        ),
      )
      await new Promise(setImmediate)
    }
    const busyResponse = createResponse()
    const allocations = McpServer.mock.calls.length
    await requestHandler!(
      {
        method: 'POST',
        url: '/',
        headers: { host: '127.0.0.1:18080', authorization: 'Bearer test-token' },
      },
      busyResponse,
    )
    expect(busyResponse.writeHead).toHaveBeenCalledWith(503, expect.any(Object))
    expect(McpServer).toHaveBeenCalledTimes(allocations)

    const healthUnderLoad = createResponse()
    await requestHandler!(
      {
        method: 'GET',
        url: '/healthz',
        headers: { host: '127.0.0.1:18080' },
      },
      healthUnderLoad,
    )
    expect(healthUnderLoad.writeHead).toHaveBeenCalledWith(200, expect.any(Object))

    const pendingResponse = createResponse()
    const pendingRead = requestHandler!(pendingPost(), pendingResponse)
    const shutdown = runningServer.close()
    await pendingRead
    expect(pendingResponse.writeHead).toHaveBeenCalledWith(503, expect.any(Object))
    expect(pendingResponse.setHeader).toHaveBeenCalledWith('Connection', 'close')
    await Promise.resolve()
    expect(httpServer.close).toHaveBeenCalledTimes(1)
    expect(httpServer.closeIdleConnections).toHaveBeenCalledTimes(1)

    const rejectedResponse = createResponse()
    await requestHandler!(
      { method: 'POST', url: '/', headers: { host: '127.0.0.1:18080' } },
      rejectedResponse,
    )
    expect(rejectedResponse.writeHead).toHaveBeenCalledWith(503, {
      'Content-Type': 'application/json',
    })

    releaseReadRequest()
    await Promise.all([readRequest, ...heldRequests])
    expect(runningServer.getInFlightRequestCount()).toBe(1)
    releaseWriteRequest()

    await Promise.all([writeRequest, shutdown])
    expect(runningServer.getInFlightRequestCount()).toBe(0)
    expect(handleRequest).toHaveBeenCalledTimes(67)
    expect(close).toHaveBeenCalledTimes(67)

    serverConfig.mcpPath = '/healthz'
    const sharedPathServer = await startServer()
    try {
      const dispatch = jest.fn()
      const reply = jest.fn().mockResolvedValue(undefined)
      StreamableHTTPServerTransport.mockImplementationOnce(function (this: any) {
        this.onmessage = dispatch
        this.send = reply
        this.handleRequest = async () => {
          this.onmessage({ jsonrpc: '2.0', method: 'ping', id: 41 })
          this.onmessage({
            jsonrpc: '2.0',
            method: 'notifications/cancelled',
            params: { requestId: 41 },
          })
          this.onmessage({ jsonrpc: '2.0', method: 'ping', id: 42 })
          await Promise.resolve()
        }
      })
      await requestHandler!(
        {
          method: 'POST',
          url: '/healthz',
          headers: { host: '127.0.0.1', authorization: 'Bearer test-token' },
        },
        createResponse(),
      )
      expect(reply).toHaveBeenCalledWith(
        expect.objectContaining({ id: 41, error: expect.any(Object) }),
      )
      expect(dispatch).toHaveBeenCalledTimes(1)
      expect(dispatch.mock.calls[0][0].id).toBe(42)
      expect(sharedPathServer.getInFlightRequestCount()).toBe(0)

      for (const method of ['GET', 'HEAD', 'POST']) {
        const response = createResponse()
        await requestHandler!({ method, url: '/healthz', headers: { host: '127.0.0.1' } }, response)
        expect(response.writeHead).toHaveBeenCalledWith(
          method === 'POST' ? 401 : 200,
          expect.any(Object),
        )
      }
    } finally {
      await sharedPathServer.close()
    }
  })

  it('enforces HTTP authentication startup gate and blocks unauthenticated wallet or API-credential exposure', async () => {
    const httpServer: any = {
      on: jest.fn(),
      listen: jest.fn((_port: number, _host: string, callback: () => void) => {
        callback()
        return httpServer
      }),
      close: jest.fn((callback: (error?: Error) => void) => {
        callback()
        return httpServer
      }),
      closeIdleConnections: jest.fn(),
      closeAllConnections: jest.fn(),
    }

    const mutableConfig: any = {
      transport: 'streamable-http',
      mcpHost: '0.0.0.0',
      mcpPort: 18081,
      mcpPath: '/',
      mcpCorsOrigins: [],
      mcpAuthTokens: [],
      mcpAllowUnauthenticatedHttp: false,
      mcpReadOnly: false,
      apiKey: '',
      securityCredentials: {},
      customHeaders: {},
      filter: { whitelist: null, blacklist: [] },
      specConfigs: [
        {
          specPath: '/tmp/test-spec.json',
          overlayPaths: [],
          targetApiBaseUrl: 'https://example.com',
          requestTimeoutMs: 30000,
          customHeaders: {},
          disableXMcp: false,
          filter: { whitelist: null, blacklist: [] },
        },
      ],
    }

    let walletActive = false
    let mappedOpenApiTools: any[] = []
    const toolSpy = jest.fn()

    jest.dontMock('../../src/tools')
    jest.doMock('http', () => ({
      createServer: jest.fn(() => httpServer),
    }))
    jest.doMock('@bankofai/agent-wallet', () => ({
      UnsupportedOperationError: class extends Error {},
      resolveWalletProvider: jest.fn(() => ({
        getActiveWallet: jest.fn(async () =>
          walletActive
            ? {
                getAddress: async () => 'T_TEST',
                signTransaction: async () => ({ family: 'tron', transaction: {} }),
              }
            : null,
        ),
      })),
    }))
    jest.doMock('@sun-protocol/sun-kit', () => ({
      SunKit: jest.fn(),
      SunAPI: jest.fn(),
      createReadonlyTronWeb: jest.fn(),
    }))
    jest.doMock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
      McpServer: jest.fn().mockImplementation(function McpServerMock(this: any) {
        this.registerTool = toolSpy
        this.connect = jest.fn(async () => undefined)
        this.close = jest.fn(async () => undefined)
      }),
    }))
    jest.doMock('@modelcontextprotocol/sdk/server/stdio.js', () => ({
      StdioServerTransport: jest.fn(),
    }))
    jest.doMock('@modelcontextprotocol/sdk/server/streamableHttp.js', () => ({
      StreamableHTTPServerTransport: jest.fn(),
    }))
    jest.doMock('../../src/config', () => ({
      config: mutableConfig,
    }))
    jest.doMock('../../src/openapiProcessor', () => ({
      getProcessedOpenApi: jest.fn(async () => ({
        info: { title: 'Test API', version: '1.0.0' },
        paths: {},
      })),
    }))
    jest.doMock('../../src/mcpMapper', () => ({
      ...jest.requireActual('../../src/mcpMapper'),
      mapOpenApiToMcpTools: jest.fn(() => mappedOpenApiTools),
    }))

    const { startServer } = await import('../../src/server')

    // 1. Default streamable-http without MCP_AUTH_TOKEN is rejected
    await expect(startServer()).rejects.toThrow(/requires authentication by default/i)

    // 2. Explicit MCP_ALLOW_UNAUTHENTICATED_HTTP=true with wallet is STILL rejected
    mutableConfig.mcpAllowUnauthenticatedHttp = true
    walletActive = true
    await expect(startServer()).rejects.toThrow(/forbidden when a wallet/i)

    // 3. Explicit MCP_ALLOW_UNAUTHENTICATED_HTTP=true + MCP_READ_ONLY=true skips wallet and starts cleanly
    mutableConfig.mcpReadOnly = true
    const readonlyRunning = await startServer()
    await readonlyRunning.close()

    // 4. Outbound API credentials (including TRON_GRID_API_KEY) cannot be exposed on unauthenticated HTTP
    mutableConfig.apiKey = 'downstream-secret'
    await expect(startServer()).rejects.toThrow(/outbound API credentials/i)
    mutableConfig.apiKey = ''

    process.env.TRON_GRID_API_KEY = 'trongrid-secret-key'
    try {
      await expect(startServer()).rejects.toThrow(/outbound API credentials/i)
    } finally {
      delete process.env.TRON_GRID_API_KEY
    }

    process.env.TRON_RPC_URL = 'https://private-rpc.example'
    try {
      await expect(startServer()).rejects.toThrow(/outbound API credentials/i)
    } finally {
      delete process.env.TRON_RPC_URL
    }

    // Custom gateway identity belongs to an authenticated deployment, even on GET.
    for (const source of [mutableConfig, mutableConfig.specConfigs[0]]) {
      source.customHeaders = { 'X-Gateway-Identity': 'fixture' }
      await expect(startServer()).rejects.toThrow(/outbound API credentials/i)
      mutableConfig.mcpAuthTokens = ['fixture-inbound']
      await (await startServer()).close()
      mutableConfig.mcpAuthTokens = []
      source.customHeaders = {}
    }
    mutableConfig.customHeaders = { 'User-Agent': 'OpenAPI-MCP-Client/1.0' }

    // Exercise the real mapper, including servers[0] fallback and multiple specs.
    const { mapOpenApiToMcpTools } = jest.requireActual('../../src/mcpMapper')
    const spec = {
      servers: [{ url: 'https://reader:fixture@private.example' }],
      paths: { '/items': { get: { operationId: 'listItems', responses: {} } } },
    }
    const mapTarget = (targetApiBaseUrl?: string) =>
      mapOpenApiToMcpTools(spec, { targetApiBaseUrl, filter: { whitelist: null, blacklist: [] } })
    const publicTools = mapTarget('https://example.com')
    for (const privateTools of [
      mapTarget(),
      mapTarget('https://public.example'),
      mapTarget('http://127.0.0.1'),
      mapTarget('https://private.example/base?token=fixture'),
      mapTarget('https://example.com/path-credential-fixture'),
    ]) {
      mappedOpenApiTools = [...publicTools, ...privateTools]
      await expect(startServer()).rejects.toThrow(/public upstream URLs/i)
      mutableConfig.mcpAuthTokens = ['fixture-inbound']
      await (await startServer()).close()
      mutableConfig.mcpAuthTokens = []
      mutableConfig.transport = 'stdio'
      await (await startServer()).close()
      mutableConfig.transport = 'streamable-http'
    }
    mappedOpenApiTools = [...publicTools, ...mapTarget('/')]
    await expect(startServer()).rejects.toThrow(/public upstream URLs/i)
    mappedOpenApiTools = publicTools
    await (await startServer()).close()
    mappedOpenApiTools = []

    // 5. OpenAPI write tools (POST) cannot be exposed on unauthenticated HTTP when readOnly=false
    walletActive = false
    mutableConfig.mcpReadOnly = false
    mappedOpenApiTools = [
      {
        mcpToolDefinition: { name: 'createOrder', description: 'write op', inputSchema: {} },
        apiCallDetails: {
          method: 'POST',
          pathTemplate: '/orders',
          serverUrl: 'https://example.com',
          parameters: [],
          securityRequirements: null,
        },
      },
    ]
    await expect(startServer()).rejects.toThrow(/write tools are enabled/i)

    // 6. OpenAPI tools prefixed with sunswap_ keep per-spec filtering and do not require a TRON wallet
    toolSpy.mockClear()
    walletActive = false
    mutableConfig.transport = 'stdio'
    mutableConfig.mcpReadOnly = false
    mutableConfig.filter = { whitelist: ['getPrice'], blacklist: [] }
    mutableConfig.builtinFilter = { whitelist: null, blacklist: ['sunswap_swap_exact_input'] }
    mappedOpenApiTools = [
      {
        mcpToolDefinition: {
          name: 'sunswap_getPrice',
          description: 'prefixed GET tool',
          inputSchema: {},
        },
        apiCallDetails: {
          method: 'GET',
          pathTemplate: '/price',
          serverUrl: 'https://example.com',
          parameters: [],
          securityRequirements: null,
        },
      },
      {
        mcpToolDefinition: {
          name: 'sunswap_createOrder',
          description: 'prefixed POST tool without TRON wallet',
          inputSchema: {},
        },
        apiCallDetails: {
          method: 'POST',
          pathTemplate: '/orders',
          serverUrl: 'https://example.com',
          parameters: [],
          securityRequirements: null,
        },
      },
    ]
    const prefixedOpenApiServer = await startServer()
    const prefixedRegistered = toolSpy.mock.calls.map((call) => call[0])
    expect(prefixedRegistered).toContain('sunswap_getPrice')
    expect(prefixedRegistered).toContain('sunswap_createOrder')
    expect(prefixedRegistered).toContain('sunswap_get_token_price')
    expect(prefixedRegistered).not.toContain('sunswap_swap')
    const createOrder = toolSpy.mock.calls.find(([name]) => name === 'sunswap_createOrder')!.at(-1)
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    try {
      await expect(createOrder({})).resolves.toEqual({ content: [] })
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally {
      fetch.mockRestore()
      await prefixedOpenApiServer.close()
    }

    // 7. Unified builtinFilter blacklist filters custom sunswap_* tools when wallet is active
    toolSpy.mockClear()
    mappedOpenApiTools = []
    walletActive = true
    mutableConfig.transport = 'stdio'
    mutableConfig.builtinFilter = { whitelist: null, blacklist: ['sunswap_swap_exact_input'] }
    const stdioServer = await startServer()
    const registeredInStdio = toolSpy.mock.calls.map((call) => call[0])
    expect(registeredInStdio).toContain('sunswap_swap')
    expect(registeredInStdio).not.toContain('sunswap_swap_exact_input')
    await stdioServer.close()

    toolSpy.mockClear()
    process.env.TRON_GRID_API_KEY = 'test-fixture'
    try {
      const rpcServer = await startServer()
      try {
        const call = toolSpy.mock.calls.find(([name]) => name === 'sunswap_get_balances')
        expect(call).toBeDefined()
        await expect(call![call!.length - 1]({ network: 'nile', tokens: [] })).resolves.toEqual({
          content: [
            { type: 'text', text: expect.stringMatching(/Configured RPC is bound to mainnet/) },
          ],
          isError: true,
        })
      } finally {
        await rpcServer.close()
      }
    } finally {
      delete process.env.TRON_GRID_API_KEY
    }
  })
})
