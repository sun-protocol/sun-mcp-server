/**
 * HTTP fetching tests without opening local sockets.
 * We mock fetchFromUrl to keep tests deterministic in sandboxed CI.
 */

import { jest } from '@jest/globals'
import os from 'os'
import path from 'path'
import fs from 'fs/promises'
import { pathToFileURL } from 'url'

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
      ...jest.requireActual<typeof import('../../src/utils/httpClient')>(
        '../../src/utils/httpClient',
      ),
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
      ...jest.requireActual<typeof import('../../src/utils/httpClient')>(
        '../../src/utils/httpClient',
      ),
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
      ...jest.requireActual<typeof import('../../src/utils/httpClient')>(
        '../../src/utils/httpClient',
      ),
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
      ...jest.requireActual<typeof import('../../src/utils/httpClient')>(
        '../../src/utils/httpClient',
      ),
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

    jest.doMock('../../src/utils/httpClient', () => ({
      ...jest.requireActual<typeof import('../../src/utils/httpClient')>(
        '../../src/utils/httpClient',
      ),
      fetchFromUrl: fetchMock,
    }))

    const { getProcessedOpenApi } = require('../../src/openapiProcessor')
    const processed = await getProcessedOpenApi({
      specPath: specUrl,
      overlayPaths: [],
      fetchTimeoutMs: 750,
      fetchMaxBytes: 4096,
      allowPrivateUrls: false,
    })

    const expectedOptions = { timeoutMs: 750, maxBytes: 4096, allowPrivateUrls: false }
    const calls = fetchMock.mock.calls.map((args) => args.slice(0, 2))
    expect(calls).toContainEqual([specUrl, expectedOptions])
    expect(calls).toContainEqual([remoteSchemaUrl, expectedOptions])
    expect(
      processed.paths['/price'].get.responses['200'].content['application/json'].schema.properties
        .price.type,
    ).toBe('string')
  })

  it('omits query credentials from startup logs while supporting extensionless YAML specs', async () => {
    const signed = 'https://user:secret@service.example/openapi?signature=private-query'
    const yamlSpec = [
      'openapi: 3.0.3',
      'info:',
      '  title: YAML Remote API',
      '  version: 1.0.0',
      'servers:',
      '  - url: https://api.service.example',
      'paths:',
      '  /ping:',
      '    get:',
      '      operationId: pingService',
      '      responses:',
      "        '200':",
      '          description: ok',
    ].join('\n')
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(yamlSpec))
    try {
      jest.dontMock('../../src/utils/httpClient')
      const { getProcessedOpenApi } = require('../../src/openapiProcessor')
      const loaded = await getProcessedOpenApi({ specPath: signed, overlayPaths: [] })
      expect(loaded.info.title).toBe('YAML Remote API')
      expect(JSON.stringify(logged.mock.calls)).not.toMatch(/user:secret|private-query/)
    } finally {
      fetch.mockRestore()
      logged.mockRestore()
    }
  })

  it('releases each redirect request and its unread body before fetching the next hop', async () => {
    const cancelFirstBody = jest.fn(async () => undefined)
    let firstSignal!: AbortSignal
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: string | URL | Request, options?: RequestInit) => {
        const url = String(input)
        if (url === specUrl) {
          firstSignal = options!.signal!
          return {
            status: 302,
            ok: false,
            headers: new Headers({ location: '/next' }),
            body: { cancel: cancelFirstBody },
          } as unknown as Response
        }
        expect(firstSignal.aborted).toBe(true)
        expect(cancelFirstBody).toHaveBeenCalledTimes(1)
        expect(options!.signal!.aborted).toBe(false)
        return new Response('spec', { status: 200 })
      })

    try {
      jest.dontMock('../../src/utils/httpClient')
      const { fetchFromUrl } = require('../../src/utils/httpClient')

      await expect(fetchFromUrl(specUrl)).resolves.toBe('spec')
      expect(fetchSpy).toHaveBeenCalledTimes(2)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it.each([
    [302, null],
    [302, 'http://['],
    [503, null],
  ])('closes the rejected response (%s, %s)', async (status, location) => {
    const cancelBody = jest.fn(async () => undefined)
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        ({
          status,
          ok: false,
          headers: { get: () => location },
          body: { cancel: cancelBody },
        }) as unknown as Response,
    )

    try {
      jest.dontMock('../../src/utils/httpClient')
      const { fetchFromUrl } = require('../../src/utils/httpClient')

      await expect(fetchFromUrl(specUrl)).rejects.toThrow('Remote fetch failed')
      expect((fetchSpy.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true)
      expect(cancelBody).toHaveBeenCalledTimes(1)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('keeps one timeout for redirect headers and the final body', async () => {
    const previousTimeout = process.env.FETCH_TIMEOUT_MS
    process.env.FETCH_TIMEOUT_MS = '100'
    jest.useFakeTimers()
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: string | URL | Request, options?: RequestInit) => {
        if (String(input) === specUrl) {
          await new Promise((resolve) => setTimeout(resolve, 70))
          return {
            status: 307,
            ok: false,
            headers: new Headers({ location: '/next' }),
            body: { cancel: jest.fn(async () => undefined) },
          } as unknown as Response
        }
        return new Response(
          new ReadableStream({
            start(controller) {
              options?.signal?.addEventListener('abort', () =>
                controller.error(new Error('deadline')),
              )
            },
          }),
        )
      })
    try {
      jest.dontMock('../../src/utils/httpClient')
      const { fetchFromUrl } = require('../../src/utils/httpClient')
      const result = expect(fetchFromUrl(specUrl)).rejects.toThrow('Remote fetch failed')
      await jest.advanceTimersByTimeAsync(99)
      expect((fetchSpy.mock.calls[1][1] as RequestInit).signal?.aborted).toBe(false)
      await jest.advanceTimersByTimeAsync(1)
      expect((fetchSpy.mock.calls[1][1] as RequestInit).signal?.aborted).toBe(true)
      await result
    } finally {
      fetchSpy.mockRestore()
      jest.useRealTimers()
      if (previousTimeout === undefined) delete process.env.FETCH_TIMEOUT_MS
      else process.env.FETCH_TIMEOUT_MS = previousTimeout
    }
  })

  it('blocks HTTP redirects to private/loopback/IPv6-mapped hosts in fetchFromUrl', async () => {
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: string | URL | Request) => {
        const url = String(input)
        if (url === 'https://public.example.com/openapi.json') {
          return {
            status: 302,
            ok: false,
            headers: new Headers({ location: 'http://[::ffff:127.0.0.1]:8080/secret' }),
            body: { cancel: jest.fn(async () => undefined) },
          } as unknown as Response
        }
        throw new Error(`Should never fetch redirected target: ${url}`)
      })

    try {
      jest.dontMock('../../src/utils/httpClient')
      const { fetchFromUrl, isPrivateOrLocalHost } = require('../../src/utils/httpClient')
      expect(isPrivateOrLocalHost('[::1]')).toBe(true)
      expect(isPrivateOrLocalHost('[::ffff:7f00:1]')).toBe(true)
      expect(isPrivateOrLocalHost('0.0.0.0')).toBe(true)
      expect(isPrivateOrLocalHost('localhost.')).toBe(true)

      await expect(fetchFromUrl('https://public.example.com/openapi.json')).rejects.toThrow(
        'Remote fetch failed',
      )
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    } finally {
      fetchSpy.mockRestore()
    }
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
        ...jest.requireActual<typeof import('../../src/utils/httpClient')>(
          '../../src/utils/httpClient',
        ),
        fetchFromUrl: fetchMock,
      }))

      const { getProcessedOpenApi } = require('../../src/openapiProcessor')
      await expect(getProcessedOpenApi()).rejects.toThrow(remoteFragmentUrl)
      expect(fetchMock.mock.calls.map(([url]) => url)).toContain(remoteFragmentUrl)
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
