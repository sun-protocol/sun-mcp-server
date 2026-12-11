import path from 'path'
import fs from 'fs/promises'
import os from 'os'
import { pathToFileURL } from 'node:url'
import { jest } from '@jest/globals'
import { getProcessedOpenApi } from '../../src/openapiProcessor'
import { loadConfig } from '../../src/config'
import { mapOpenApiToMcpTools } from '../../src/mcpMapper'
import { executeApiCall } from '../../src/apiClient'
import { z } from 'zod'
import { testConfig } from '../fixtures/test-config'

describe('OpenAPI Processor Integration Tests (SUN.IO)', () => {
  const originalEnv = { ...process.env }
  const originalArgv = [...process.argv]

  beforeEach(() => {
    process.env = { ...originalEnv }
    process.argv = [...originalArgv]
    process.env.OPENAPI_SPEC_PATH = path.resolve(process.cwd(), testConfig.openApiFile)
    jest.resetModules()
    jest.dontMock('../../src/config')
  })

  afterAll(() => {
    process.env = originalEnv
    process.argv = originalArgv
  })

  it('loads SUN.IO OpenAPI spec from file', async () => {
    jest.doMock('../../src/config', () => ({
      config: {
        specPath: path.resolve(process.cwd(), testConfig.openApiFile),
        overlayPaths: [],
        mcpPort: 8080,
        targetApiBaseUrl: undefined,
        apiKey: undefined,
        securitySchemeName: undefined,
        securityCredentials: {},
        customHeaders: {},
        disableXMcp: false,
        filter: { whitelist: null, blacklist: [] },
      },
    }))

    const { getProcessedOpenApi: getProcessedOpenApiClean } = require('../../src/openapiProcessor')
    const openApiSpec = await getProcessedOpenApiClean()

    expect(openApiSpec).toBeDefined()
    expect(openApiSpec.openapi).toBe('3.0.1')
    expect(openApiSpec.info.title).toBe('SUN.IO API v2')
    expect(openApiSpec.paths['/apiv2/price']).toBeDefined()
    expect(openApiSpec.paths['/apiv2/pools']).toBeDefined()
  })

  it('applies SUN.IO overlay when configured', async () => {
    const overlayFilePath = path.resolve(process.cwd(), testConfig.overlayFile)
    const overlay = JSON.parse(await fs.readFile(overlayFilePath, 'utf8')) as {
      overlay: string
      actions: Array<{ target: string; update?: any }>
    }

    expect(overlay.overlay).toBe('1.0.0')

    jest.doMock('../../src/config', () => ({
      config: {
        specPath: path.resolve(process.cwd(), testConfig.openApiFile),
        overlayPaths: [overlayFilePath],
        mcpPort: 8080,
        targetApiBaseUrl: undefined,
        apiKey: undefined,
        securitySchemeName: undefined,
        securityCredentials: {},
        customHeaders: {},
        disableXMcp: false,
        filter: { whitelist: null, blacklist: [] },
      },
    }))

    const {
      getProcessedOpenApi: getProcessedOpenApiWithOverlay,
    } = require('../../src/openapiProcessor')
    const openApiSpec = await getProcessedOpenApiWithOverlay()

    expect(openApiSpec.info.description).toContain('MCP-oriented descriptions')
    expect(openApiSpec.paths['/apiv2/pools'].get.summary).toBe('Get SUNSWAP pools with filters')
    expect(openApiSpec.paths['/apiv2/price'].get.summary).toBe('Get SUNSWAP token prices')

    const protocolParam = openApiSpec.paths['/apiv2/pools'].get.parameters.find(
      (p: any) => p.name === 'protocol' && p.in === 'query',
    )
    expect(protocolParam).toBeDefined()
    expect(protocolParam.description).toContain('SUNSWAP/SUN.IO pools')
  })

  it('throws for invalid OpenAPI path', async () => {
    jest.doMock('../../src/config', () => ({
      config: {
        specPath: '/path/to/nonexistent/sunio-open-api.json',
        overlayPaths: [],
        mcpPort: 8080,
        targetApiBaseUrl: undefined,
        apiKey: undefined,
        securitySchemeName: undefined,
        securityCredentials: {},
        customHeaders: {},
        disableXMcp: false,
        filter: { whitelist: null, blacklist: [] },
      },
    }))

    const {
      getProcessedOpenApi: getProcessedOpenApiWithInvalidPath,
    } = require('../../src/openapiProcessor')
    await expect(getProcessedOpenApiWithInvalidPath()).rejects.toThrow()
  })

  it('returns a valid OpenAPI object with operationIds', async () => {
    const openApiSpec = await getProcessedOpenApi()
    expect(openApiSpec).toHaveProperty('openapi')
    expect(openApiSpec).toHaveProperty('info')
    expect(openApiSpec).toHaveProperty('paths')

    let hasOperation = false
    for (const pathItem of Object.values(openApiSpec.paths) as any[]) {
      for (const method of ['get', 'post', 'put', 'delete', 'patch']) {
        if (pathItem[method]) {
          hasOperation = true
          expect(pathItem[method]).toHaveProperty('operationId')
          expect(pathItem[method]).toHaveProperty('responses')
        }
      }
    }

    expect(hasOperation).toBe(true)
  })

  it('confines discovered specs, nested references and overlays to the project', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sun-mcp-spec-'))
    const cwd = path.join(tempDir, 'project')
    const configPath = path.join(cwd, 'config.json')
    const options = { cwd, argv: [], env: {}, logSummary: false }
    const spec = 'api.json'
    const externalSpec = path.join(tempDir, spec)
    const externalSchema = path.join(tempDir, 'schema.json')
    try {
      await fs.mkdir(cwd)
      const document = JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'Test', version: '1' },
        paths: { '/items': { get: { operationId: 'listItems', responses: {} } } },
        components: { schemas: { Item: { $ref: 'part.json' } } },
        servers: [{ url: 'https://api.example' }],
      })
      await fs.writeFile(path.join(cwd, spec), document)
      await fs.writeFile(configPath, JSON.stringify({ specs: [{ spec }] }))
      const part = path.join(cwd, 'part.json')
      await fs.writeFile(part, JSON.stringify({ $ref: 'item%20schema.json' }))
      await fs.writeFile(path.join(cwd, 'item schema.json'), '{"type":"string"}')
      const [discovered] = loadConfig(options).specConfigs
      expect((await getProcessedOpenApi(discovered)).components.schemas.Item.type).toBe('string')

      await fs.writeFile(externalSchema, '{"type":"number"}')
      await fs.symlink(externalSchema, path.join(cwd, 'linked.json'))
      for (const ref of ['../schema.json', pathToFileURL(externalSchema).href, 'linked.json']) {
        await fs.writeFile(part, JSON.stringify({ $ref: ref }))
        await expect(getProcessedOpenApi(discovered)).rejects.toThrow()
      }
      await fs.writeFile(externalSpec, document)
      await fs.writeFile(path.join(tempDir, 'part.json'), '{"type":"string"}')
      await fs.writeFile(configPath, JSON.stringify({ spec: externalSpec }))
      await expect(getProcessedOpenApi(loadConfig(options).specConfigs[0])).rejects.toThrow()
      const [trusted] = loadConfig({ ...options, argv: ['--config', configPath] }).specConfigs
      expect((await getProcessedOpenApi(trusted)).info.title).toBe('Test')

      await fs.writeFile(part, '{"type":"string"}')
      const overlay = path.join(tempDir, 'overlay.json')
      await fs.writeFile(
        overlay,
        JSON.stringify({ overlay: '1.0.0', info: { title: 'Test', version: '1' }, actions: [] }),
      )
      await fs.writeFile(configPath, JSON.stringify({ spec, overlays: [overlay] }))
      await expect(getProcessedOpenApi(loadConfig(options).specConfigs[0])).rejects.toThrow(
        /within the project directory/,
      )
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  })

  it('propagates errors when a configured overlay file is missing or lacks formal overlay metadata', async () => {
    const os = require('os') as typeof import('os')
    const tempOverlay = path.join(os.tmpdir(), `invalid-overlay-${Date.now()}.json`)
    await fs.writeFile(tempOverlay, JSON.stringify({ info: { title: 'Legacy' } }), 'utf8')

    try {
      await expect(
        getProcessedOpenApi({
          specPath: path.resolve(process.cwd(), testConfig.openApiFile),
          overlayPaths: [tempOverlay],
          requestTimeoutMs: 10000,
          customHeaders: {},
          disableXMcp: false,
          filter: { whitelist: null, blacklist: [] },
        }),
      ).rejects.toThrow(/Overlay version must be a non-empty string/)
    } finally {
      await fs.rm(tempOverlay, { force: true })
    }
  })

  it('removes configured operations before tool mapping and aborts a failed removal', async () => {
    const overlay = (target: string) =>
      new Response(
        JSON.stringify({
          overlay: '1.0.0',
          info: { title: 'Policy', version: '1' },
          actions: [{ target, remove: true }],
        }),
      )
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(overlay('$.paths["/apiv2/price"].get'))
      .mockResolvedValueOnce(overlay('$.paths[?(@.value ===)]'))
    const spec = {
      specPath: path.resolve(process.cwd(), testConfig.openApiFile),
      overlayPaths: ['https://fixture.example/policy.json'],
      targetApiBaseUrl: testConfig.baseUrl,
      filter: { whitelist: null, blacklist: [] },
      requestTimeoutMs: 10000,
      customHeaders: {},
      disableXMcp: false,
    }
    try {
      const mapped = mapOpenApiToMcpTools(await getProcessedOpenApi(spec), spec)
      expect(mapped.map((tool) => tool.mcpToolDefinition.name)).not.toContain('getPrice')
      expect(mapped.map((tool) => tool.mcpToolDefinition.name)).toContain('getPools')
      await expect(getProcessedOpenApi(spec)).rejects.toThrow('Failed to apply overlay')
    } finally {
      fetch.mockRestore()
    }
  })

  it('enforces composite sibling bounds in the registered tool and before upstream dispatch', async () => {
    const [tool] = mapOpenApiToMcpTools(
      {
        paths: {
          '/values': {
            get: {
              operationId: 'getValues',
              parameters: [
                {
                  name: 'size',
                  in: 'query',
                  required: true,
                  schema: {
                    oneOf: [{ type: 'integer' }, { type: 'string' }],
                    maximum: 3,
                    maxLength: 2,
                  },
                },
              ],
            },
          },
        },
      },
      { targetApiBaseUrl: 'https://service.example', filter: { whitelist: null, blacklist: [] } },
    )
    const inputs = z.object(tool.mcpToolDefinition.zodInputSchema!)
    const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
    try {
      for (const size of [4, 'large']) {
        expect(inputs.safeParse({ size }).success).toBe(false)
        expect((await executeApiCall(tool.apiCallDetails, { size })).statusCode).toBe(400)
      }
      expect(fetch).not.toHaveBeenCalled()
      expect(inputs.safeParse({ size: 3 }).success).toBe(true)
      expect((await executeApiCall(tool.apiCallDetails, { size: 3 })).statusCode).toBe(200)
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally {
      fetch.mockRestore()
    }
  })
})
