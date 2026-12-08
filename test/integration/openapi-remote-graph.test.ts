import { jest } from '@jest/globals'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { getProcessedOpenApi } from '../../src/openapiProcessor'

const base = 'https://specs.example/'
const options = {
  specPath: base + 'openapi.json',
  overlayPaths: [],
  requestTimeoutMs: 10000,
  customHeaders: {},
  disableXMcp: false,
  filter: { whitelist: null, blacklist: [] },
}
function root(references: string[]) {
  return JSON.stringify({
    openapi: '3.0.3',
    info: { title: 'Catalog', version: '1' },
    servers: [{ url: 'https://api.example' }],
    paths: { '/items': { get: { operationId: 'items', responses: {} } } },
    'x-parts': references.map(($ref) => ({ $ref })),
  })
}

afterEach(() => {
  jest.restoreAllMocks()
  jest.useRealTimers()
})

it('uses the checked YAML value, aliases, and JSON string scalars in a mixed graph', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sun-mcp-remote-parts-'))
  const documents = new Map([
    [
      base + 'nested/catalog.yaml',
      'first: &part { $ref: ./label.json }\nsecond: *part\ndate: 2026-12-08',
    ],
    [base + 'nested/description.md', 'Status: published\n'],
    [base + 'nested/notice', 'Status {"ok":true}'],
    [base + 'nested/label.json', JSON.stringify('{"type":"string"}')],
  ])
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const content = documents.get(String(input))
    if (content === undefined) throw new Error('Unexpected document')
    return new Response(content)
  })
  try {
    const specPath = path.join(dir, 'openapi.json')
    await fs.writeFile(
      specPath,
      root(['catalog.yaml', 'description.md', 'notice'].map((name) => base + 'nested/' + name)),
    )
    const api = await getProcessedOpenApi({
      ...options,
      projectRoot: await fs.realpath(dir),
      specPath,
    })
    const scalar = '{"type":"string"}'
    expect(api['x-parts']).toEqual([
      { first: scalar, second: scalar, date: '2026-12-08' },
      'Status: published\n',
      'Status {"ok":true}',
    ])
    expect(fetch).toHaveBeenCalledTimes(4)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

it('limits concurrent remote document reads while allowing all parts within the budget', async () => {
  const refs = Array.from({ length: 9 }, (_, index) => index + '.json')
  let active = 0
  let peak = 0
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    active++
    peak = Math.max(peak, active)
    await new Promise<void>((resolve) => setImmediate(resolve))
    active--
    return new Response(String(input) === options.specPath ? root(refs) : 'true')
  })
  expect((await getProcessedOpenApi(options))['x-parts']).toEqual(refs.map(() => true))
  expect(fetch).toHaveBeenCalledTimes(refs.length + 1)
  expect(peak).toBeLessThanOrEqual(4)
})

it('counts the remote root, dependencies and overlays in the same document limit', async () => {
  const refs = Array.from({ length: 31 }, (_, index) => index + '.json')
  const overlayPath = base + 'overlay.json'
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (String(input) === options.specPath) return new Response(root(refs))
    if (String(input) === overlayPath) {
      return Response.json({ overlay: '1.0.0', info: { title: 'Test', version: '1' }, actions: [] })
    }
    return new Response('false')
  })
  await expect(getProcessedOpenApi({ ...options, overlayPaths: [overlayPath] })).rejects.toThrow(
    /document limit/i,
  )
  expect(fetch).toHaveBeenCalledTimes(32)
})

it('counts decoded response chunks across documents before parsing the next document', async () => {
  const refs = Array.from({ length: 8 }, (_, index) => index + '.json')
  const fragment = JSON.stringify('x'.repeat(1024 * 1024))
  jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation(
      async (input) => new Response(String(input) === options.specPath ? root(refs) : fragment),
    )
  await expect(getProcessedOpenApi(options)).rejects.toThrow(/byte limit/i)
})

it('shares a deadline across successive remote documents', async () => {
  jest.useFakeTimers()
  const signals: AbortSignal[] = []
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const signal = init!.signal!
    signals.push(signal)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 20_000)
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer)
          reject(signal.reason)
        },
        { once: true },
      )
    })
    return new Response(String(input) === options.specPath ? root(['part.json']) : 'true')
  })
  const check = expect(
    getProcessedOpenApi({ ...options, fetchTimeoutMs: 25_000 }),
  ).rejects.toThrow()
  await jest.advanceTimersByTimeAsync(30_000)
  expect(signals).toHaveLength(2)
  expect(signals[1].aborted).toBe(true)
  await check
})

it('honors a larger configured document size and timeout for a remote text-suffixed root', async () => {
  jest.useFakeTimers()
  const fetchMaxBytes = 9 * 1024 * 1024
  const content = root([]).padEnd(fetchMaxBytes)
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    await new Promise<void>((resolve) => setTimeout(resolve, 31_000))
    init!.signal!.throwIfAborted()
    return new Response(content)
  })
  const loaded = getProcessedOpenApi({
    ...options,
    specPath: base + 'catalog.txt',
    fetchMaxBytes,
    fetchTimeoutMs: 40_000,
  })
  const check = expect(loaded).resolves.toHaveProperty('info.title', 'Catalog')
  await jest.advanceTimersByTimeAsync(31_000)
  await check
})
