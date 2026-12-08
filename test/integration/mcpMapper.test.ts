import path from 'path'
import { mapOpenApiToMcpTools } from '../../src/mcpMapper'
import { createOpenApiCatalogBudget } from '../../src/utils/openApiZod'
import { getProcessedOpenApi } from '../../src/openapiProcessor'
import { testConfig } from '../fixtures/test-config'
import { config, type SpecConfig } from '../../src/config'

describe('MCP Mapper Integration Tests (SUN.IO)', () => {
  let openApiSpec: any
  const testSpecConfig: SpecConfig = {
    specPath: path.resolve(process.cwd(), testConfig.openApiFile),
    overlayPaths: [],
    targetApiBaseUrl: testConfig.baseUrl,
    requestTimeoutMs: 30000,
    customHeaders: {},
    disableXMcp: false,
    filter: { whitelist: null, blacklist: [] },
  }

  beforeAll(async () => {
    openApiSpec = await getProcessedOpenApi(testSpecConfig)
  })

  it('maps SUN.IO operations to MCP tools', () => {
    const mappedTools = mapOpenApiToMcpTools(openApiSpec, {
      targetApiBaseUrl: testConfig.baseUrl,
      filter: testSpecConfig.filter,
    })

    expect(mappedTools).toBeDefined()
    expect(Array.isArray(mappedTools)).toBe(true)
    expect(mappedTools).toHaveLength(20)

    const toolNames = mappedTools.map((t) => t.mcpToolDefinition.name)
    expect(toolNames).toContain('getPrice')
    expect(toolNames).toContain('getPools')
  })

  it('preserves query parameter metadata for getPrice', () => {
    const mappedTools = mapOpenApiToMcpTools(openApiSpec, {
      targetApiBaseUrl: testConfig.baseUrl,
      filter: testSpecConfig.filter,
    })

    const priceTool = mappedTools.find((t) => t.mcpToolDefinition.name === 'getPrice')
    expect(priceTool).toBeDefined()

    const tokenAddressSchema = priceTool?.mcpToolDefinition.inputSchema.properties
      ?.tokenAddress as any
    expect(tokenAddressSchema).toBeDefined()
    expect(tokenAddressSchema['x-parameter-location']).toBe('query')
    expect(tokenAddressSchema.type).toBe('string')
  })

  it('budgets repeated published descriptions across parameters and the request body', () => {
    const description = 'a'.repeat(190_000)
    const op = {
      operationId: 'lookup',
      parameters: ['a', 'b'].map((name) => ({
        name,
        in: 'query',
        schema: { type: 'string' },
        description,
      })),
      requestBody: { description, content: { 'application/json': { schema: { type: 'string' } } } },
    }
    const spec = { paths: { '/lookup': { post: op } } } as any
    expect(() => mapOpenApiToMcpTools(spec)).toThrow(/expansion limit/)
    op.requestBody.description = 'body'
    expect(mapOpenApiToMcpTools(spec)[0].mcpToolDefinition.inputSchema.properties).toMatchObject({
      a: { description },
      b: { description },
      requestBody: { description: 'body' },
    })
  })

  it('shares published tool and metadata limits across project specs', () => {
    const spec = { paths: { '/status': { get: { operationId: 'status' } } } }
    const catalog = createOpenApiCatalogBudget(1)
    expect(mapOpenApiToMcpTools(spec, undefined, catalog)).toHaveLength(1)
    expect(() => mapOpenApiToMcpTools(spec, undefined, catalog)).toThrow(/tool limit/)
    const metadata = { remaining: 100_000, remainingTools: 10 }
    const described = {
      paths: { '/status': { get: { operationId: 'status', description: 's'.repeat(30_000) } } },
    }
    expect(mapOpenApiToMcpTools(described, undefined, metadata)).toHaveLength(1)
    expect(() => mapOpenApiToMcpTools(described, undefined, metadata)).toThrow(/expansion limit/)
  })

  it('maps API call details correctly for getPools', () => {
    const mappedTools = mapOpenApiToMcpTools(openApiSpec, {
      targetApiBaseUrl: testConfig.baseUrl,
      filter: testSpecConfig.filter,
    })

    const poolsTool = mappedTools.find((t) => t.mcpToolDefinition.name === 'getPools')
    expect(poolsTool).toBeDefined()
    expect(poolsTool?.apiCallDetails.method).toBe('GET')
    expect(poolsTool?.apiCallDetails.pathTemplate).toBe('/apiv2/pools')
    expect(poolsTool?.apiCallDetails.serverUrl).toBe(testConfig.baseUrl)
  })

  it('supports whitelist filtering by operationId glob', () => {
    const filteredTools = mapOpenApiToMcpTools(openApiSpec, {
      targetApiBaseUrl: testConfig.baseUrl,
      filter: {
        whitelist: ['getFarm*'],
        blacklist: [],
      },
    })

    const names = filteredTools.map((t) => t.mcpToolDefinition.name)
    expect(names.length).toBeGreaterThan(0)
    expect(names.every((name) => name.startsWith('getFarm'))).toBe(true)
  })

  it('supports blacklist filtering', () => {
    const filteredTools = mapOpenApiToMcpTools(openApiSpec, {
      targetApiBaseUrl: testConfig.baseUrl,
      filter: {
        whitelist: ['get*'],
        blacklist: ['getPrice', 'getPools'],
      },
    })

    const names = filteredTools.map((t) => t.mcpToolDefinition.name)
    expect(names).not.toContain('getPrice')
    expect(names).not.toContain('getPools')
    expect(names.length).toBeGreaterThan(10)
  })

  it('applies x-mcp overrides from SUN.IO overlay', async () => {
    const overlaySpec = await getProcessedOpenApi({
      ...testSpecConfig,
      overlayPaths: [path.resolve(process.cwd(), testConfig.overlayFile)],
    })

    const mappedTools = mapOpenApiToMcpTools(overlaySpec, {
      targetApiBaseUrl: testConfig.baseUrl,
      filter: testSpecConfig.filter,
    })

    const toolNames = mappedTools.map((t) => t.mcpToolDefinition.name)
    expect(toolNames).toContain('sunSwapGetPools')
    expect(toolNames).toContain('sunSwapGetTokenPrice')
  })

  it('isolates upstream serverUrl and headers for subsequent specs when targetApiBaseUrl is undefined', () => {
    const originalGlobalTarget = config.targetApiBaseUrl
    const originalGlobalHeaders = config.customHeaders

    try {
      ;(config as any).targetApiBaseUrl = 'https://upstream-first.internal'
      ;(config as any).customHeaders = { 'X-First-Secret': 'leak-me-not' }

      const secondSpec: any = {
        openapi: '3.0.3',
        info: { title: 'Second Upstream API', version: '1.0.0' },
        servers: [{ url: 'https://upstream-second.internal/api/' }],
        paths: {
          '/orders': {
            post: {
              operationId: 'createSecondOrder',
              requestBody: {
                required: true,
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: { amount: { type: 'string' } },
                    },
                  },
                },
              },
              responses: { '200': { description: 'ok' } },
            },
          },
        },
      }

      const mappedSecond = mapOpenApiToMcpTools(secondSpec, {
        targetApiBaseUrl: undefined,
        customHeaders: {},
        credentials: {
          origin: 'https://upstream-second.internal',
          apiKey: 'fixture',
          securitySchemeName: 'scheme',
        },
        filter: { whitelist: null, blacklist: [] },
      })

      expect(mappedSecond).toHaveLength(1)
      expect(mappedSecond[0].apiCallDetails.serverUrl).toBe('https://upstream-second.internal/api')
      expect(mappedSecond[0].apiCallDetails.customHeaders).toEqual({})
      expect(mappedSecond[0].apiCallDetails.credentials).toBeUndefined()
      expect(() =>
        mapOpenApiToMcpTools(secondSpec, { customHeaders: { Authorization: 'fixture' } }),
      ).toThrow(/target/i)
      expect(mappedSecond[0].apiCallDetails.requestBody).toBeDefined()
    } finally {
      ;(config as any).targetApiBaseUrl = originalGlobalTarget
      ;(config as any).customHeaders = originalGlobalHeaders
    }
  })

  it('skips malformed OpenAPI path keys that could hijack upstream host or traverse paths', () => {
    const maliciousSpec: any = {
      openapi: '3.0.3',
      info: { title: 'Untrusted Spec', version: '1.0.0' },
      servers: [{ url: 'https://gateway.internal' }],
      paths: {
        '@evil.attacker.com/steal': {
          get: { operationId: 'hijackUserinfo', responses: { '200': { description: 'ok' } } },
        },
        '.evil.attacker.com/steal': {
          get: { operationId: 'hijackSubdomain', responses: { '200': { description: 'ok' } } },
        },
        '//evil.attacker.com/steal': {
          get: { operationId: 'hijackSchemeRelative', responses: { '200': { description: 'ok' } } },
        },
        '/\\evil.attacker.com/steal': {
          get: { operationId: 'hijackBackslash', responses: { '200': { description: 'ok' } } },
        },
        '/../admin': {
          get: { operationId: 'traverseBasePath', responses: { '200': { description: 'ok' } } },
        },
        '/assets/%2e./report': {
          get: { operationId: 'invalidSegment', responses: { '200': { description: 'ok' } } },
        },
        '/assets/report%2Ejson': {
          get: { operationId: 'readReport', responses: { '200': { description: 'ok' } } },
        },
        '/safe/orders': {
          get: { operationId: 'getSafeOrders', responses: { '200': { description: 'ok' } } },
        },
      },
    }

    const mapped = mapOpenApiToMcpTools(maliciousSpec, {
      targetApiBaseUrl: 'https://gateway.internal',
      customHeaders: { Authorization: 'Bearer gateway-secret' },
      filter: { whitelist: null, blacklist: [] },
    })

    expect(mapped.map((tool) => tool.mcpToolDefinition.name)).toEqual([
      'readReport',
      'getSafeOrders',
    ])
  })
})
