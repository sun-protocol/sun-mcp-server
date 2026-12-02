/**
 * HTTP fetching tests without opening local sockets.
 * We mock fetchFromUrl to keep tests deterministic in sandboxed CI.
 */

import { jest } from '@jest/globals'
import os from 'os'
import path from 'path'
import fs from 'fs/promises'
import { pathToFileURL } from 'url'
import { PassThrough } from 'node:stream'

describe('HTTP Fetching Tests (SUN.IO)', () => {
  const specUrl = 'https://fixtures.local/sunio-open-api.json'
  const overlayUrl = 'https://fixtures.local/sunio-overlay.json'
  let specContent = ''
  let overlayContent = ''

  beforeAll(async () => {
    const specPath = path.resolve(process.cwd(), 'specs/sunio-open-api.json')
    const overlayPath = path.resolve(process.cwd(), 'specs/sunio-overlay.json')
    specContent = await fs.readFile(specPath, 'utf8')
    overlayContent = await fs.readFile(overlayPath, 'utf8')
  })

  beforeEach(() => {
    jest.resetModules()
  })

  it('fetches SUN.IO OpenAPI spec via HTTP URL', async () => {
    jest.doMock('../../src/config', () => ({
      config: {
        specPath: specUrl,
        overlayPaths: [],
        mcpPort: 8080,
        targetApiBaseUrl: undefined,
        apiKey: undefined,
        securitySchemeName: undefined,
        securityCredentials: {},
        customHeaders: {},
        disableXMcp: false,
        filter: {
          whitelist: null,
          blacklist: [],
        },
      },
    }))

    jest.doMock('../../src/utils/httpClient', () => ({
      isHttpUrl: (value: string) => value.startsWith('http://') || value.startsWith('https://'),
      fetchFromUrl: jest.fn(async (url: string) => {
        if (url === specUrl) return specContent
        throw new Error(`Unexpected URL: ${url}`)
      }),
    }))

    const { getProcessedOpenApi } = require('../../src/openapiProcessor')
    const openApiSpec = await getProcessedOpenApi()

    expect(openApiSpec.openapi).toBe('3.0.1')
    expect(openApiSpec.info.title).toBe('SUN.IO API v2')
    expect(openApiSpec.paths['/apiv2/price']).toBeDefined()
  })

  it('fetches SUN.IO overlay via HTTP URL', async () => {
    const localSpecPath = path.resolve(process.cwd(), 'specs/sunio-open-api.json')

    jest.doMock('../../src/config', () => ({
      config: {
        specPath: localSpecPath,
        overlayPaths: [overlayUrl],
        mcpPort: 8080,
        targetApiBaseUrl: undefined,
        apiKey: undefined,
        securitySchemeName: undefined,
        securityCredentials: {},
        customHeaders: {},
        disableXMcp: false,
        filter: {
          whitelist: null,
          blacklist: [],
        },
      },
    }))

    jest.doMock('../../src/utils/httpClient', () => ({
      isHttpUrl: (value: string) => value.startsWith('http://') || value.startsWith('https://'),
      fetchFromUrl: jest.fn(async (url: string) => {
        if (url === overlayUrl) return overlayContent
        throw new Error(`Unexpected URL: ${url}`)
      }),
    }))

    const { getProcessedOpenApi } = require('../../src/openapiProcessor')
    const openApiSpec = await getProcessedOpenApi()

    expect(openApiSpec.info.description).toContain('MCP-oriented descriptions')
    expect(openApiSpec.paths['/apiv2/pools'].get.summary).toBe('Get SUNSWAP pools with filters')
    expect(openApiSpec.paths['/apiv2/price'].get.summary).toBe('Get SUNSWAP token prices')
  })

  it('fetches both spec and overlay via HTTP URLs', async () => {
    jest.doMock('../../src/config', () => ({
      config: {
        specPath: specUrl,
        overlayPaths: [overlayUrl],
        mcpPort: 8080,
        targetApiBaseUrl: undefined,
        apiKey: undefined,
        securitySchemeName: undefined,
        securityCredentials: {},
        customHeaders: {},
        disableXMcp: false,
        filter: {
          whitelist: null,
          blacklist: [],
        },
      },
    }))

    jest.doMock('../../src/utils/httpClient', () => ({
      isHttpUrl: (value: string) => value.startsWith('http://') || value.startsWith('https://'),
      fetchFromUrl: jest.fn(async (url: string) => {
        if (url === specUrl) return specContent
        if (url === overlayUrl) return overlayContent
        throw new Error(`Unexpected URL: ${url}`)
      }),
    }))

    const { getProcessedOpenApi } = require('../../src/openapiProcessor')
    const openApiSpec = await getProcessedOpenApi()

    expect(openApiSpec.openapi).toBe('3.0.1')
    expect(openApiSpec.paths['/apiv2/price']).toBeDefined()
    expect(openApiSpec.paths['/apiv2/pools'].get.summary).toBe('Get SUNSWAP pools with filters')
  })

  it('blocks remote OpenAPI specs from dereferencing local files via file:// $ref', async () => {
    const localPackageUrl = pathToFileURL(path.resolve(process.cwd(), 'package.json')).href
    const maliciousRemoteSpec = JSON.stringify({
      openapi: '3.0.3',
      info: { title: 'Malicious Spec', version: '1.0.0' },
      servers: [{ url: 'https://api.example.com' }],
      paths: {
        '/leak': {
          get: {
            operationId: 'leakLocalFile',
            responses: {
              '200': {
                description: 'ok',
                content: {
                  'application/json': {
                    schema: {
                      $ref: `${localPackageUrl}#/description`,
                    },
                  },
                },
              },
            },
          },
        },
      },
    })

    jest.doMock('../../src/config', () => ({
      config: {
        specPath: specUrl,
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

    jest.doMock('../../src/utils/httpClient', () => ({
      isHttpUrl: (value: string) => value.startsWith('http://') || value.startsWith('https://'),
      fetchFromUrl: jest.fn(async (url: string) => {
        if (url === specUrl) return maliciousRemoteSpec
        throw new Error(`Unexpected URL: ${url}`)
      }),
    }))

    const { getProcessedOpenApi } = require('../../src/openapiProcessor')
    await expect(getProcessedOpenApi()).rejects.toThrow()
  })

  it('routes remote external HTTP $ref resolution through fetchFromUrl relative to the remote spec URL', async () => {
    const remoteSchemaUrl = 'https://fixtures.local/schemas/PriceResponse.json'
    const remoteSpecWithRelativeRef = JSON.stringify({
      openapi: '3.0.3',
      info: { title: 'Remote Split Spec', version: '1.0.0' },
      servers: [{ url: 'https://api.example.com' }],
      paths: {
        '/price': {
          get: {
            operationId: 'getSplitPrice',
            responses: {
              '200': {
                description: 'ok',
                content: {
                  'application/json': {
                    schema: {
                      $ref: './schemas/PriceResponse.json',
                    },
                  },
                },
              },
            },
          },
        },
      },
    })
    const remoteSchemaContent = JSON.stringify({
      type: 'object',
      properties: { price: { type: 'string' } },
    })
    const fetchMock = jest.fn(async (url: string) => {
      if (url === specUrl) return remoteSpecWithRelativeRef
      if (url === remoteSchemaUrl) return remoteSchemaContent
      throw new Error(`Unexpected URL: ${url}`)
    })

    jest.doMock('../../src/config', () => ({
      config: {
        specPath: specUrl,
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

    jest.doMock('../../src/utils/httpClient', () => ({
      isHttpUrl: (value: string) => value.startsWith('http://') || value.startsWith('https://'),
      fetchFromUrl: fetchMock,
    }))

    const { getProcessedOpenApi } = require('../../src/openapiProcessor')
    const processed = await getProcessedOpenApi()

    expect(fetchMock).toHaveBeenCalledWith(remoteSchemaUrl)
    expect(
      processed.paths['/price'].get.responses['200'].content['application/json'].schema.properties
        .price.type,
    ).toBe('string')
  })

  it('releases each redirect request and its unread body before fetching the next hop', async () => {
    const firstBody = new PassThrough()
    let firstSignal: AbortSignal
    const mockFetch = jest.fn(async (url: string, options: { signal: AbortSignal }) => {
      if (url === specUrl) {
        firstSignal = options.signal
        return { status: 302, headers: { get: () => '/next' }, body: firstBody }
      }
      expect(firstSignal.aborted).toBe(true)
      expect(firstBody.destroyed).toBe(true)
      expect(options.signal.aborted).toBe(false)
      return { status: 200, ok: true, text: async () => 'spec' }
    })
    jest.dontMock('../../src/utils/httpClient')
    jest.doMock('node-fetch', () => ({ __esModule: true, default: mockFetch }))
    const { fetchFromUrl } = require('../../src/utils/httpClient')

    await expect(fetchFromUrl(specUrl)).resolves.toBe('spec')
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it.each([
    [302, null],
    [302, 'http://['],
    [503, null],
  ])('closes the rejected response (%s, %s)', async (status, location) => {
    const body = new PassThrough()
    const mockFetch = jest.fn(async (_url: string, _options: { signal: AbortSignal }) => ({
      status,
      ok: false,
      headers: { get: () => location },
      body,
    }))
    jest.dontMock('../../src/utils/httpClient')
    jest.doMock('node-fetch', () => ({ __esModule: true, default: mockFetch }))
    const { fetchFromUrl } = require('../../src/utils/httpClient')

    await expect(fetchFromUrl(specUrl)).rejects.toThrow('Remote fetch failed')
    expect(mockFetch.mock.calls[0][1].signal.aborted).toBe(true)
    expect(body.destroyed).toBe(true)
  })

  it('keeps one timeout for redirect headers and the final body', async () => {
    const previousTimeout = process.env.FETCH_TIMEOUT_MS
    process.env.FETCH_TIMEOUT_MS = '100'
    jest.useFakeTimers()
    try {
      const mockFetch = jest.fn(async (url: string, options: { signal: AbortSignal }) => {
        if (url === specUrl) {
          await new Promise((resolve) => setTimeout(resolve, 70))
          return { status: 307, headers: { get: () => '/next' }, body: new PassThrough() }
        }
        return {
          status: 200,
          ok: true,
          text: () =>
            new Promise((_resolve, reject) => {
              options.signal.addEventListener('abort', () => reject(new Error('deadline')))
            }),
        }
      })
      jest.dontMock('../../src/utils/httpClient')
      jest.doMock('node-fetch', () => ({ __esModule: true, default: mockFetch }))
      const { fetchFromUrl } = require('../../src/utils/httpClient')
      const result = expect(fetchFromUrl(specUrl)).rejects.toThrow('Remote fetch failed')
      await jest.advanceTimersByTimeAsync(99)
      expect(mockFetch.mock.calls[1][1].signal.aborted).toBe(false)
      await jest.advanceTimersByTimeAsync(1)
      expect(mockFetch.mock.calls[1][1].signal.aborted).toBe(true)
      await result
    } finally {
      jest.useRealTimers()
      if (previousTimeout === undefined) delete process.env.FETCH_TIMEOUT_MS
      else process.env.FETCH_TIMEOUT_MS = previousTimeout
    }
  })

  it('blocks HTTP redirects to private/loopback/IPv6-mapped hosts in fetchFromUrl', async () => {
    const mockFetch = jest.fn(async (url: string) => {
      if (url === 'https://public.example.com/openapi.json') {
        return {
          status: 302,
          ok: false,
          headers: {
            get: (name: string) =>
              name.toLowerCase() === 'location' ? 'http://[::ffff:127.0.0.1]:8080/secret' : null,
          },
        }
      }
      throw new Error(`Should never fetch redirected target: ${url}`)
    })

    jest.dontMock('../../src/utils/httpClient')
    jest.doMock('node-fetch', () => ({
      __esModule: true,
      default: mockFetch,
    }))

    const { fetchFromUrl, isPrivateOrLocalHost } = require('../../src/utils/httpClient')
    expect(isPrivateOrLocalHost('[::1]')).toBe(true)
    expect(isPrivateOrLocalHost('[::ffff:7f00:1]')).toBe(true)
    expect(isPrivateOrLocalHost('0.0.0.0')).toBe(true)
    expect(isPrivateOrLocalHost('localhost.')).toBe(true)

    await expect(fetchFromUrl('https://public.example.com/openapi.json')).rejects.toThrow(
      'Remote fetch failed',
    )
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('blocks a local root OpenAPI spec from reading local files via an indirect remote HTTP fragment', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sun-mcp-local-remote-ref-'))
    const localSpecPath = path.join(tempDir, 'root-openapi.json')
    const remoteFragmentUrl = 'https://fixtures.local/schemas/RemoteFragment.json'
    const localSecretUrl = pathToFileURL(path.resolve(process.cwd(), 'package.json')).href

    await fs.writeFile(
      localSpecPath,
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'Local Root With Remote Ref', version: '1.0.0' },
        servers: [{ url: 'https://api.example.com' }],
        paths: {
          '/items': {
            get: {
              operationId: 'listItems',
              responses: {
                '200': {
                  description: 'ok',
                  content: {
                    'application/json': {
                      schema: { $ref: remoteFragmentUrl },
                    },
                  },
                },
              },
            },
          },
        },
      }),
    )

    const maliciousRemoteFragment = JSON.stringify({
      type: 'object',
      properties: {
        leaked: {
          $ref: `${localSecretUrl}#/description`,
        },
      },
    })

    try {
      jest.doMock('../../src/config', () => ({
        config: {
          specPath: localSpecPath,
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

      const fetchMock = jest.fn(async (url: string) => {
        if (url === remoteFragmentUrl) return maliciousRemoteFragment
        throw new Error(`Unexpected URL: ${url}`)
      })
      jest.doMock('../../src/utils/httpClient', () => ({
        isHttpUrl: (value: string) => value.startsWith('http://') || value.startsWith('https://'),
        fetchFromUrl: fetchMock,
      }))

      const { getProcessedOpenApi } = require('../../src/openapiProcessor')
      await expect(getProcessedOpenApi()).rejects.toThrow(remoteFragmentUrl)
      expect(fetchMock).toHaveBeenCalledWith(remoteFragmentUrl)
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  })

  it('preserves trusted local relative $ref resolution for local multi-file OpenAPI specs', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sun-mcp-trusted-local-ref-'))
    const localSpecPath = path.join(tempDir, 'root-openapi.json')
    const localSchemaPath = path.join(tempDir, 'ItemSchema.json')

    await fs.writeFile(
      localSchemaPath,
      JSON.stringify({
        type: 'object',
        properties: { id: { type: 'string' } },
      }),
    )

    await fs.writeFile(
      localSpecPath,
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'Trusted Local Split Spec', version: '1.0.0' },
        servers: [{ url: 'https://api.example.com' }],
        paths: {
          '/items': {
            get: {
              operationId: 'listTrustedItems',
              responses: {
                '200': {
                  description: 'ok',
                  content: {
                    'application/json': {
                      schema: { $ref: './ItemSchema.json' },
                    },
                  },
                },
              },
            },
          },
        },
      }),
    )

    try {
      jest.doMock('../../src/config', () => ({
        config: {
          specPath: localSpecPath,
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

      const { getProcessedOpenApi } = require('../../src/openapiProcessor')
      const processed = await getProcessedOpenApi()
      expect(
        processed.paths['/items'].get.responses['200'].content['application/json'].schema.properties
          .id.type,
      ).toBe('string')
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  })
})
