import { executeApiCall } from '../../src/apiClient'
import { testConfig } from '../fixtures/test-config'
import { createTestApiCallDetails } from '../utils/testTypes'
import { config } from '../../src/config'

jest.mock('../../src/config', () => ({
  config: {
    apiKey: 'test-api-key',
    securitySchemeName: 'test-scheme',
    securityCredentials: {},
    customHeaders: { 'X-Test-Header': 'test-value' },
    disableXMcp: false,
    requestTimeoutMs: 30000,
  },
}))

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

  it('handles successful GET price requests', async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse(200, testConfig.mockResponses.getPrice))

    const apiCallDetails = createTestApiCallDetails({
      method: 'GET',
      pathTemplate: '/apiv2/price',
      serverUrl: testConfig.baseUrl,
      operationId: 'getPrice',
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

  it('does not expose query, URL, header, or exception credentials in logs', async () => {
    const secrets = {
      query: 'query-token-fixture',
      signedUrl: 'signed-url-fixture',
      urlPassword: 'url-password-fixture',
      xKey: 'x-key-fixture',
      xSecret: 'x-secret-fixture',
      privateKey: 'private-key-fixture',
      security: 'security-query-fixture',
    }
    ;(config.securityCredentials as Record<string, string>).QueryCredential = secrets.security
    fetchSpy.mockRejectedValueOnce(
      Object.assign(new Error(`request failed: ${Object.values(secrets).join(' ')}`), {
        code: 'ERR_NETWORK',
      }),
    )

    const apiCallDetails = createTestApiCallDetails({
      method: 'GET',
      pathTemplate: '/v1/resource/{resourceId}',
      serverUrl: `https://user:${secrets.urlPassword}@api.example.test/base?signature=${secrets.signedUrl}`,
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

    delete (config.securityCredentials as Record<string, string>).QueryCredential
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
