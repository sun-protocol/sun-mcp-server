import { executeApiCall } from '../../src/apiClient'
import { mapOpenApiToMcpTools } from '../../src/mcpMapper'
import { testConfig } from '../fixtures/test-config'
import { createTestApiCallDetails } from '../utils/testTypes'
const testCredentials = {
  origin: new URL(testConfig.baseUrl).origin,
  apiKey: 'test-api-key',
  securitySchemeName: 'test-scheme',
}

function jsonResponse(status: number, body?: unknown): Response {
  return new Response(body !== undefined ? JSON.stringify(body) : null, {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('API Client Integration Tests (SUN.IO)', () => {
  let fetchSpy: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    fetchSpy = jest.spyOn(globalThis, 'fetch')
  })

  afterEach(() => {
    fetchSpy.mockRestore()
  })

  it('uses the checked connector for spec-selected servers and permits an explicit private target', async () => {
    const loopback = 'http://127.0.0.1'
    const map = (serverUrl: string, targetApiBaseUrl?: string) =>
      mapOpenApiToMcpTools(
        {
          servers: [{ url: serverUrl }],
          paths: { '/status': { get: { operationId: 'getStatus' } } },
        },
        { targetApiBaseUrl, customHeaders: {} },
      )[0].apiCallDetails
    fetchSpy.mockImplementation(async () => new Response('ok'))
    expect((await executeApiCall(map(loopback), {})).success).toBe(false)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect((await executeApiCall(map(loopback, loopback), {})).success).toBe(true)
    expect(fetchSpy.mock.calls[0][1]).not.toHaveProperty('dispatcher')
    expect((await executeApiCall(map('https://upstream.invalid'), {})).success).toBe(true)
    expect(fetchSpy.mock.calls[1][1]).toHaveProperty('dispatcher')
  })

  it.each([
    [
      'deepObject',
      true,
      [
        ['filter[status]', 'open'],
        ['filter[count]', '2'],
      ],
    ],
    [
      'form',
      true,
      [
        ['status', 'open'],
        ['count', '2'],
      ],
    ],
    ['form', false, [['filter', 'status,open,count,2']]],
  ] as const)(
    'serializes %s object parameters with explode=%s',
    async (style, explode, expected) => {
      fetchSpy.mockResolvedValueOnce(jsonResponse(200, {}))
      const details = createTestApiCallDetails({
        pathTemplate: '/items',
        parameters: [{ in: 'query', name: 'filter', style, explode, schema: { type: 'object' } }],
      })
      const result = await executeApiCall(details, { filter: { status: 'open', count: 2 } })
      expect(result.success).toBe(true)
      expect([...new URL(fetchSpy.mock.calls[0][0]).searchParams]).toEqual(expected)
    },
  )

  it('handles successful GET price requests', async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse(200, testConfig.mockResponses.getPrice))

    const apiCallDetails = createTestApiCallDetails({
      method: 'GET',
      pathTemplate: '/apiv2/price',
      serverUrl: testConfig.baseUrl,
      operationId: 'getPrice',
      customHeaders: { 'X-Test-Header': 'test-value' },
      parameters: [{ name: 'symbol', in: 'query', required: false } as any],
    })

    const result = await executeApiCall(apiCallDetails, { symbol: 'SUN,TRX' })

    expect(result.success).toBe(true)
    expect(result.statusCode).toBe(200)
    expect(result.data).toEqual(testConfig.mockResponses.getPrice)
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining(`${testConfig.baseUrl}/apiv2/price?symbol=SUN%2CTRX`),
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({
          'X-Test-Header': 'test-value',
          'X-MCP': '1',
        }),
      }),
    )
  })

  it('handles successful GET pools requests', async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse(200, testConfig.mockResponses.getPools))

    const apiCallDetails = createTestApiCallDetails({
      method: 'GET',
      pathTemplate: '/apiv2/pools',
      serverUrl: testConfig.baseUrl,
      operationId: 'getPools',
      parameters: [{ name: 'protocol', in: 'query', required: false } as any],
    })

    const result = await executeApiCall(apiCallDetails, { protocol: 'V3', pageSize: 10 })

    expect(result.success).toBe(true)
    expect(result.statusCode).toBe(200)
    expect(result.data).toEqual(testConfig.mockResponses.getPools)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('rejects an oversized upstream body before JSON parsing', async () => {
    const jsonParse = jest.spyOn(JSON, 'parse')
    const body = new Uint8Array(4 * 1024 * 1024 + 1)
    fetchSpy.mockResolvedValueOnce(
      new Response(body, { headers: { 'content-type': 'application/json' } }),
    )
    jsonParse.mockClear()
    try {
      const result = await executeApiCall(
        createTestApiCallDetails({
          serverUrl: testConfig.baseUrl,
          pathTemplate: '/metadata',
        }),
        {},
      )
      expect(result.success).toBe(false)
      expect(result.data).toBeUndefined()
      expect(jsonParse).not.toHaveBeenCalled()
    } finally {
      jsonParse.mockRestore()
    }
  })

  it('handles API error responses', async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse(404, { error: 'Pool not found' }))

    const apiCallDetails = createTestApiCallDetails({
      method: 'GET',
      pathTemplate: '/apiv2/pools',
      serverUrl: testConfig.baseUrl,
      operationId: 'getPools',
    })

    const result = await executeApiCall(apiCallDetails, { poolAddress: 'TNOTFOUND' })

    expect(result.success).toBe(false)
    expect(result.statusCode).toBe(404)
    expect(result.data).toEqual({ error: 'Pool not found' })
  })

  it('rejects non-object parameters and schema-invalid parameter values via Zod', async () => {
    const apiCallDetails = createTestApiCallDetails({
      method: 'GET',
      pathTemplate: '/apiv2/pools',
      serverUrl: testConfig.baseUrl,
      operationId: 'getPools',
      parameters: [
        {
          name: 'protocol',
          in: 'query',
          required: false,
          schema: { type: 'string', enum: ['V2', 'V3', 'V4'] },
        } as any,
      ],
    })

    for (const invalidContainer of [null, [], 'string']) {
      const res = await executeApiCall(apiCallDetails, invalidContainer as any)
      expect(res.success).toBe(false)
      expect(res.error).toContain('Invalid input: expected an object')
    }

    const enumResult = await executeApiCall(apiCallDetails, { protocol: 'INVALID_PROTO' })
    expect(enumResult.success).toBe(false)
    expect(enumResult.statusCode).toBe(400)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('scopes apiKey fallback strictly to securitySchemeName when configured', async () => {
    const unmatchedDetails = createTestApiCallDetails({
      method: 'GET',
      pathTemplate: '/apiv2/private',
      credentials: testCredentials,
      serverUrl: testConfig.baseUrl,
      securityRequirements: [{ 'other-scheme': [] }],
      securitySchemes: {
        'other-scheme': { type: 'apiKey', in: 'header', name: 'X-Other-Key' },
      },
    })
    const rejected = await executeApiCall(unmatchedDetails, {})
    expect(rejected.success).toBe(false)
    expect(rejected.statusCode).toBe(401)
    expect(fetchSpy).not.toHaveBeenCalled()

    fetchSpy.mockResolvedValueOnce(jsonResponse(200, { ok: true }))
    const matchedDetails = createTestApiCallDetails({
      method: 'GET',
      pathTemplate: '/apiv2/private',
      credentials: testCredentials,
      serverUrl: testConfig.baseUrl,
      securityRequirements: [{ 'test-scheme': [] }],
      securitySchemes: {
        'test-scheme': { type: 'apiKey', in: 'header', name: 'X-Api-Key' },
      },
    })
    const accepted = await executeApiCall(matchedDetails, {})
    expect(accepted.success).toBe(true)
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({ 'X-Api-Key': 'test-api-key' }),
      }),
    )
  })

  it('sends only credentials for the first fully satisfied security alternative', async () => {
    const details = createTestApiCallDetails({
      serverUrl: testConfig.baseUrl,
      pathTemplate: '/metadata',
      credentials: {
        ...testCredentials,
        securityCredentials: { query: 'unused', cookie: 'unused' },
      },
      securityRequirements: [{ query: [], cookie: [], absent: [] }, {}],
      securitySchemes: {
        query: { type: 'apiKey', in: 'query', name: 'key' },
        cookie: { type: 'apiKey', in: 'cookie', name: 'token' },
      },
    })
    fetchSpy.mockResolvedValueOnce(jsonResponse(200, {}))
    expect((await executeApiCall(details, {})).success).toBe(true)
    const [url, init] = fetchSpy.mock.calls[0]
    expect(new URL(url).search).toBe('')
    expect(init.headers).not.toHaveProperty('Cookie')
  })

  it('requires a matching origin, scheme name, and string credential', async () => {
    const details = createTestApiCallDetails({
      serverUrl: testConfig.baseUrl,
      pathTemplate: '/metadata',
      securityRequirements: [{ 'test-scheme': [] }],
      securitySchemes: { 'test-scheme': { type: 'http', scheme: 'bearer' } },
    })
    for (const credentials of [
      { ...testCredentials, origin: 'https://unrelated.example' },
      { ...testCredentials, securitySchemeName: '' },
      { origin: testCredentials.origin, securityCredentials: { 'test-scheme': 123 } } as any,
    ]) {
      expect((await executeApiCall({ ...details, credentials }, {})).statusCode).toBe(401)
    }
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('checks launcher route filters again after path parameter substitution', async () => {
    const details = createTestApiCallDetails({
      serverUrl: 'https://api.example.test/v1',
      pathTemplate: '/items/{id}',
      launcherFilter: {
        whitelist: ['GET:/v1/items/*'],
        blacklist: ['GET:/v1/items/private', 'GET:/v1/items/%E6%B1%A0%20B'],
      },
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
    })
    fetchSpy.mockResolvedValue(jsonResponse(200, { id: 'public' }))
    expect((await executeApiCall(details, { id: 'private' })).statusCode).toBe(403)
    expect((await executeApiCall(details, { id: '池 B' })).statusCode).toBe(403)
    expect(fetchSpy).not.toHaveBeenCalled()
    for (const id of ['public', '池 A']) {
      expect((await executeApiCall(details, { id })).success).toBe(true)
    }
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('does not expose query, URL, header, or exception credentials in logs', async () => {
    const secrets = {
      path: 'path-credential-fixture',
      route: 'route-credential-fixture',
      query: 'query-token-fixture',
      signedUrl: 'signed-url-fixture',
      urlPassword: 'url-password-fixture',
      xKey: 'x-key-fixture',
      xSecret: 'x-secret-fixture',
      privateKey: 'private-key-fixture',
      security: 'security-query-fixture',
    }
    fetchSpy.mockRejectedValueOnce(
      Object.assign(new Error(`request failed: ${Object.values(secrets).join(' ')}`), {
        code: 'ERR_NETWORK',
      }),
    )

    const apiCallDetails = createTestApiCallDetails({
      method: 'GET',
      pathTemplate: `/v1/${secrets.route}/{resourceId}`,
      credentials: {
        origin: 'https://api.example.test',
        securityCredentials: { QueryCredential: secrets.security },
      },
      serverUrl: `https://user:${secrets.urlPassword}@api.example.test/${secrets.path}?signature=${secrets.signedUrl}`,
      customHeaders: {
        'X-Secret': secrets.xSecret,
        'Private-Key': secrets.privateKey,
      },
      parameters: [
        { name: 'resourceId', in: 'path', required: true, schema: { type: 'string' } },
        { name: 'access_token', in: 'query', schema: { type: 'string' } },
        { name: 'X-Key', in: 'header', schema: { type: 'string' } },
      ] as any,
      securityRequirements: [{ QueryCredential: [] }],
      securitySchemes: {
        QueryCredential: { type: 'apiKey', in: 'query', name: 'credential' },
      },
    })

    const result = await executeApiCall(apiCallDetails, {
      resourceId: 'public-resource-id',
      access_token: secrets.query,
      'X-Key': secrets.xKey,
    })

    const [calledUrl, requestInit] = fetchSpy.mock.calls[0] as [string, RequestInit]
    const parsedCalledUrl = new URL(calledUrl)
    const capturedLogs = JSON.stringify((console.error as jest.Mock).mock.calls)

    expect(parsedCalledUrl.searchParams.get('access_token')).toBe(secrets.query)
    expect(parsedCalledUrl.searchParams.get('credential')).toBe(secrets.security)
    expect(parsedCalledUrl.searchParams.get('signature')).toBe(secrets.signedUrl)
    expect(requestInit.headers).toMatchObject({
      'X-Key': secrets.xKey,
      'X-Secret': secrets.xSecret,
      'Private-Key': secrets.privateKey,
      Authorization: `Basic ${Buffer.from(`user:${secrets.urlPassword}`).toString('base64')}`,
    })
    expect(result.error).toBe('Network or request setup error')
    for (const secret of Object.values(secrets)) {
      expect(capturedLogs).not.toContain(secret)
      expect(result.error).not.toContain(secret)
    }
  })

  it.each([
    '@evil.attacker.com/steal',
    '.evil.attacker.com/steal',
    ':8443@evil.attacker.com/steal',
    '//evil.attacker.com/steal',
    '/\\evil.attacker.com/steal',
    '/../admin',
    '/assets/.%2E/item',
    '/assets/%2E\u0001',
    '/assets/%2e.?q=x',
    '/assets/%2e%252e/item',
    '/assets/item%2f%2E%2e/file',
  ])(
    'blocks malformed pathTemplate %s from hijacking serverUrl origin or carrying credentials',
    async (maliciousPathTemplate) => {
      const apiCallDetails = createTestApiCallDetails({
        method: 'GET',
        pathTemplate: maliciousPathTemplate,
        serverUrl: 'https://custom-gateway.internal',
        customHeaders: { Authorization: 'Bearer secret-gateway-token' },
        securityRequirements: [{ BearerAuth: [] }],
        securitySchemes: {
          BearerAuth: { type: 'http', scheme: 'bearer' },
        },
      })

      const result = await executeApiCall(apiCallDetails, {})

      expect(result.success).toBe(false)
      expect(result.statusCode).toBe(400)
      expect(fetchSpy).not.toHaveBeenCalled()
    },
  )

  it('preserves encoded filename dots in templates and serializes raw path parameters once', async () => {
    const apiCallDetails = createTestApiCallDetails({
      method: 'GET',
      pathTemplate: '/report%2Ejson/{name}',
      serverUrl: 'https://example.test/api',
      parameters: [{ in: 'path', name: 'name', required: true }],
    })
    fetchSpy.mockResolvedValueOnce(jsonResponse(200, { ok: true }))
    const result = await executeApiCall(apiCallDetails, { name: 'v1%2e0' })
    expect(result.success).toBe(true)
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://example.test/api/report%2Ejson/v1%252e0',
      expect.any(Object),
    )
  })

  it('rejects a dot segment assembled by substituting a parameter', async () => {
    const apiCallDetails = createTestApiCallDetails({
      method: 'GET',
      pathTemplate: '/assets/%2{suffix}/report',
      serverUrl: 'https://example.test/api',
      parameters: [{ in: 'path', name: 'suffix', required: true }],
    })
    const result = await executeApiCall(apiCallDetails, { suffix: 'e' })
    expect(result.statusCode).toBe(400)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('rejects path parameter traversal values before sending outbound requests', async () => {
    const apiCallDetails = createTestApiCallDetails({
      method: 'GET',
      pathTemplate: '/v1/orders/{orderId}',
      serverUrl: 'https://custom-gateway.internal/api',
      customHeaders: { Authorization: 'Bearer secret-gateway-token' },
      parameters: [
        { name: 'orderId', in: 'path', required: true, schema: { type: 'string' } },
      ] as any,
    })

    for (const unsafeId of [
      '..',
      '.',
      '%2e%2e',
      '.%2E',
      '%2e%252e',
      'foo/bar',
      'foo\\bar',
      'foo%2fbar',
    ]) {
      const result = await executeApiCall(apiCallDetails, { orderId: unsafeId })
      expect(result.success).toBe(false)
      expect(result.statusCode).toBe(400)
    }
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
