import { jest } from '@jest/globals'
import { appendFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../../src/config'
import { startServer } from '../../src/server'
import { createProjectDocumentBudget, getProcessedOpenApi } from '../../src/openapiProcessor'
import { readProjectDocument } from '../../src/utils/projectDocument'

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

it('bounds individual project roots, references and overlays with the host byte limit', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sun-mcp-local-bytes-'))
  const specPath = path.join(dir, 'openapi.json')
  const part = path.join(dir, 'part.json')
  const overlay = path.join(dir, 'overlay.json')
  try {
    const spec = { ...options, specPath, projectRoot: await fs.realpath(dir), fetchMaxBytes: 512 }
    await fs.writeFile(specPath, root([]).padEnd(513))
    await expect(getProcessedOpenApi(spec)).rejects.toThrow()
    await fs.writeFile(specPath, root(['part.json']))
    await fs.writeFile(part, 'true'.padEnd(513))
    await expect(getProcessedOpenApi(spec)).rejects.toThrow()
    await fs.writeFile(part, 'true'.padEnd(512))
    expect((await getProcessedOpenApi(spec))['x-parts']).toEqual([true])
    await fs.writeFile(
      overlay,
      JSON.stringify({
        overlay: '1.0.0',
        info: { title: 'Test', version: '1' },
        actions: [],
      }).padEnd(513),
    )
    await expect(getProcessedOpenApi({ ...spec, overlayPaths: [overlay] })).rejects.toThrow(/bytes/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

it('requires a regular file for project overlays', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sun-mcp-local-type-'))
  try {
    const specPath = path.join(dir, 'openapi.json')
    await fs.writeFile(specPath, root([]))
    await expect(
      getProcessedOpenApi({
        ...options,
        specPath,
        projectRoot: await fs.realpath(dir),
        overlayPaths: [dir],
      }),
    ).rejects.toThrow(/regular file/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

it('enforces the document size limit if a regular file grows during a read', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sun-mcp-growing-file-'))
  try {
    const file = path.join(dir, 'part.json')
    await fs.writeFile(file, 'true')
    const consumeBytes = jest.fn().mockImplementationOnce(() => appendFileSync(file, '     '))
    await expect(
      readProjectDocument(file, await fs.realpath(dir), 8, {
        signal: new AbortController().signal,
        consumeBytes,
      }),
    ).rejects.toThrow(/exceeds 8 bytes/)
    expect(consumeBytes.mock.calls[0]).toEqual([4])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

it('shares document slots across all roots, references and overlays at project startup', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sun-mcp-project-count-'))
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('true'))
  try {
    const refs = Array.from({ length: 30 }, (_, index) => base + index + '.json')
    await fs.writeFile(path.join(dir, 'first.json'), root(refs))
    await fs.writeFile(path.join(dir, 'second.json'), root([]))
    await fs.writeFile(
      path.join(dir, 'openapi-mcp.json'),
      JSON.stringify({
        specs: [{ spec: 'first.json' }, { spec: 'second.json', overlays: ['unused.json'] }],
      }),
    )
    const config = loadConfig({ cwd: dir, argv: [], env: {}, logSummary: false })
    await expect(startServer(config)).rejects.toThrow(/document limit/)
    expect(fetch).toHaveBeenCalledTimes(30)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

it('charges actual local file bytes across distinct project specs', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sun-mcp-project-bytes-'))
  const specPath = path.join(dir, 'openapi.json')
  const spec = {
    ...options,
    specPath,
    projectRoot: await fs.realpath(dir),
    fetchMaxBytes: 4 * 1024 * 1024,
  }
  const budget = createProjectDocumentBudget(spec)
  try {
    await fs.writeFile(specPath, root([]).padEnd(spec.fetchMaxBytes))
    await fs.writeFile(path.join(dir, 'next.json'), root(['openapi.json#/info']))
    expect((await getProcessedOpenApi(spec, budget)).info.title).toBe('Catalog')
    await expect(
      getProcessedOpenApi({ ...spec, specPath: path.join(dir, 'next.json') }, budget),
    ).rejects.toThrow(/byte limit/)
  } finally {
    budget.close()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

it('releases a project load at the graph deadline while local I/O is pending', async () => {
  jest.useFakeTimers()
  let release!: (value: string) => void
  jest.spyOn(fs, 'realpath').mockImplementationOnce(
    () =>
      new Promise<string>((resolve) => {
        release = resolve
      }),
  )
  const specPath = path.resolve('pending.json')
  const loaded = getProcessedOpenApi({ ...options, specPath, projectRoot: process.cwd() })
  const check = expect(loaded).rejects.toThrow(/deadline/)
  try {
    await jest.advanceTimersByTimeAsync(30_000)
    await check
  } finally {
    release(specPath)
  }
})

it('binds each project read to the checked file even if a parent path is stale', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sun-mcp-local-open-'))
  try {
    const projectRoot = await fs.realpath(dir)
    const nested = path.join(projectRoot, 'data')
    const alias = path.join(projectRoot, 'alias')
    const specPath = path.join(projectRoot, 'openapi.json')
    await fs.mkdir(nested)
    await fs.symlink(nested, alias)
    await fs.writeFile(path.join(nested, 'part.json'), 'true')
    await fs.writeFile(specPath, root(['alias/part.json']))
    const spec = { ...options, specPath, projectRoot }
    expect((await getProcessedOpenApi(spec))['x-parts']).toEqual([true])
    const realpath = fs.realpath.bind(fs)
    jest
      .spyOn(fs, 'realpath')
      .mockImplementation(async (file) =>
        file === path.join(alias, 'part.json') ? file : realpath(file),
      )
    await expect(getProcessedOpenApi(spec)).rejects.toThrow()
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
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
