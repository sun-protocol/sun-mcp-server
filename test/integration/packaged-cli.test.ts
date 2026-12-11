import { spawnSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { getConfigPaths, getPackageDirectory } from '../../src/utils/packagePaths'

const projectRoot = path.resolve(__dirname, '../..')

describe('packaged CLI', () => {
  it('loads the bundled config and OpenAPI spec outside the package directory', () => {
    const packageDirectory = getPackageDirectory()
    const workingDirectory = path.join(os.tmpdir(), 'outside-sun-mcp')
    const configPaths = getConfigPaths(workingDirectory, packageDirectory)

    expect(packageDirectory).toBe(projectRoot)
    expect(configPaths).toEqual([
      path.join(workingDirectory, 'openapi-mcp.json'),
      path.join(workingDirectory, '.openapi-mcp.json'),
      path.join(workingDirectory, 'config.json'),
      path.join(projectRoot, 'config.json'),
    ])

    const bundledConfigPath = configPaths.at(-1)!
    const bundledConfig = JSON.parse(fs.readFileSync(bundledConfigPath, 'utf8'))
    expect(bundledConfig.transport).toBe('stdio')
    expect(path.resolve(path.dirname(bundledConfigPath), bundledConfig.specs[0].spec)).toBe(
      path.join(projectRoot, 'specs/sunio-open-api.json'),
    )
  })

  it('de-duplicates the bundled config when running from the package directory', () => {
    expect(getConfigPaths(projectRoot, projectRoot)).toEqual([
      path.join(projectRoot, 'openapi-mcp.json'),
      path.join(projectRoot, '.openapi-mcp.json'),
      path.join(projectRoot, 'config.json'),
    ])
  })

  it('invokes startServer from the executable bin', () => {
    const packageDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'sun-mcp-bin-'))
    const binDirectory = path.join(packageDirectory, 'bin')
    const distDirectory = path.join(packageDirectory, 'dist')

    fs.mkdirSync(binDirectory, { recursive: true })
    fs.mkdirSync(distDirectory, { recursive: true })
    fs.copyFileSync(
      path.join(projectRoot, 'bin/sun-mcp-server'),
      path.join(binDirectory, 'sun-mcp-server'),
    )
    fs.writeFileSync(
      path.join(distDirectory, 'cli.js'),
      "exports.main = async () => { process.stdout.write('started'); };\n",
    )

    try {
      const result = spawnSync(process.execPath, [path.join(binDirectory, 'sun-mcp-server')], {
        cwd: os.tmpdir(),
        encoding: 'utf8',
      })

      expect(result.status).toBe(0)
      expect(result.stdout).toBe('started')
    } finally {
      fs.rmSync(packageDirectory, { recursive: true, force: true })
    }
  })

  it('preserves explicit empty whitelists and the server URL fallback in legacy and multi-spec configs', () => {
    const originalArgv = process.argv
    const originalEnv = { ...process.env }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sun-mcp-config-'))
    const file = path.join(dir, 'config.json')
    const spec = path.join(projectRoot, 'specs/sunio-open-api.json')
    const document = JSON.parse(fs.readFileSync(spec, 'utf8'))
    const load = (json: object) => {
      fs.writeFileSync(file, JSON.stringify(json))
      let tools: ReturnType<typeof import('../../src/mcpMapper').mapOpenApiToMcpTools> = []
      jest.isolateModules(() => {
        const { config } = require('../../src/config') as typeof import('../../src/config')
        const { mapOpenApiToMcpTools } =
          require('../../src/mcpMapper') as typeof import('../../src/mcpMapper')
        tools = config.specConfigs.flatMap((cfg) => mapOpenApiToMcpTools(document, cfg))
      })
      return tools
    }
    try {
      process.argv = ['node', 'cli.js', '--config', file]
      delete process.env.TARGET_API_BASE_URL
      delete process.env.MCP_WHITELIST_OPERATIONS
      delete process.env.MCP_BLACKLIST_OPERATIONS
      expect(load({ spec, targetUrl: null, whitelist: [] })).toHaveLength(0)
      const tools = load({
        whitelist: ['getPrice'],
        targetUrl: null,
        specs: [
          { spec, whitelist: [], toolPrefix: 'hidden_' },
          { spec, targetUrl: null },
        ],
      })
      expect(tools.map((tool) => tool.mcpToolDefinition.name)).toEqual(['getPrice'])
      expect(tools[0].apiCallDetails.serverUrl).toBe(document.servers[0].url)
      expect(() => load({ spec, targetUrl: 42 })).toThrow(/Invalid targetUrl/)
      expect(() => load({ specs: [{ spec, targetUrl: {} }] })).toThrow(
        /Invalid specs\[\].targetUrl/,
      )
    } finally {
      process.argv = originalArgv
      process.env = originalEnv
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('lets TARGET_API_BASE_URL override bundled config targetUrl so custom gateway credentials do not go to open.sun.io', () => {
    const originalArgv = process.argv
    const originalEnv = { ...process.env }

    try {
      process.argv = ['node', 'cli.js']
      process.env.TARGET_API_BASE_URL = 'https://custom-gateway.internal'
      process.env.CUSTOM_HEADERS = JSON.stringify({ Authorization: 'Bearer gw-secret' })
      delete process.env.CONFIG_FILE

      let loadedConfig: any
      jest.isolateModules(() => {
        loadedConfig = require('../../src/config').config
      })

      expect(loadedConfig.targetApiBaseUrl).toBe('https://custom-gateway.internal')
      expect(loadedConfig.specConfigs).toHaveLength(1)
      expect(loadedConfig.specConfigs[0].targetApiBaseUrl).toBe('https://custom-gateway.internal')
      expect(loadedConfig.specConfigs[0].customHeaders.Authorization).toBe('Bearer gw-secret')
    } finally {
      process.argv = originalArgv
      process.env = originalEnv
    }
  })

  it('lets --targetUrl override an explicit single-spec targetUrl in a custom config file', () => {
    const originalArgv = process.argv
    const originalEnv = { ...process.env }
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sun-mcp-single-spec-'))
    const tempConfigPath = path.join(tempDir, 'single-spec.json')

    fs.writeFileSync(
      tempConfigPath,
      JSON.stringify({
        specs: [
          {
            name: 'sunio-open-api',
            spec: path.join(projectRoot, 'specs/sunio-open-api.json'),
            targetUrl: 'https://open.sun.io',
          },
        ],
      }),
    )

    try {
      process.argv = [
        'node',
        'cli.js',
        '--config',
        tempConfigPath,
        '--targetUrl',
        'https://cli-gateway.internal',
      ]
      delete process.env.TARGET_API_BASE_URL

      let loadedConfig: any
      jest.isolateModules(() => {
        loadedConfig = require('../../src/config').config
      })

      expect(loadedConfig.targetApiBaseUrl).toBe('https://cli-gateway.internal')
      expect(loadedConfig.specConfigs[0].targetApiBaseUrl).toBe('https://cli-gateway.internal')
    } finally {
      process.argv = originalArgv
      process.env = originalEnv
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('does not leak specs[0] targetUrl or per-spec headers into global config in multi-spec deployments', () => {
    const originalArgv = process.argv
    const originalEnv = { ...process.env }
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sun-mcp-multi-spec-'))
    const tempConfigPath = path.join(tempDir, 'multi-spec.json')

    fs.writeFileSync(
      tempConfigPath,
      JSON.stringify({
        specs: [
          {
            name: 'upstream-a',
            spec: path.join(projectRoot, 'specs/sunio-open-api.json'),
            targetUrl: 'https://upstream-a.internal',
            headers: { 'X-Upstream-A': 'secret-a' },
          },
          {
            name: 'upstream-b',
            targetUrl: 'https://upstream-b.internal',
            spec: path.join(projectRoot, 'specs/sunio-open-api.json'),
            headers: { Authorization: 'Bearer secret-b' },
          },
        ],
      }),
    )

    try {
      process.argv = ['node', 'cli.js', '--config', tempConfigPath]
      delete process.env.TARGET_API_BASE_URL

      let loadedConfig: any
      jest.isolateModules(() => {
        loadedConfig = require('../../src/config').config
      })

      expect(loadedConfig.specConfigs).toHaveLength(2)
      expect(loadedConfig.specConfigs[0].targetApiBaseUrl).toBe('https://upstream-a.internal')
      expect(loadedConfig.specConfigs[1].targetApiBaseUrl).toBe('https://upstream-b.internal')
      expect(loadedConfig.targetApiBaseUrl).toBe('')
      expect(loadedConfig.customHeaders['X-Upstream-A']).toBeUndefined()
      expect(loadedConfig.specConfigs[1].customHeaders.Authorization).toBe('Bearer secret-b')
      expect(loadedConfig.specConfigs[1].customHeaders['X-Upstream-A']).toBeUndefined()
    } finally {
      process.argv = originalArgv
      process.env = originalEnv
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('lets CLI/ENV --spec, --overlays, --timeout, and --disableXMcp override bundled specs[]', () => {
    const { loadConfig } = require('../../src/config') as typeof import('../../src/config')
    const customSpec = path.join(projectRoot, 'specs/custom-api.json')
    const overlayPath = path.join(projectRoot, 'specs/sunio-overlay.json')

    const withCliOverrides = loadConfig({
      argv: ['--overlays', overlayPath, '--timeout', '25000', '--disableXMcp'],
      env: {},
      cwd: projectRoot,
      loadDotenv: false,
      logSummary: false,
    })
    expect(withCliOverrides.specConfigs).toHaveLength(1)
    expect(withCliOverrides.specConfigs[0].overlayPaths).toEqual([overlayPath])
    expect(withCliOverrides.specConfigs[0].requestTimeoutMs).toBe(25000)
    expect(withCliOverrides.specConfigs[0].disableXMcp).toBe(true)

    const withSpecOverride = loadConfig({
      argv: ['--spec', customSpec],
      env: {},
      cwd: projectRoot,
      loadDotenv: false,
      logSummary: false,
    })
    expect(withSpecOverride.targetApiBaseUrl).toBe('')
    expect(withSpecOverride.specConfigs[0].targetApiBaseUrl).toBeUndefined()
    expect(withSpecOverride.specPath).toBe(customSpec)
    expect(withSpecOverride.specConfigs).toHaveLength(1)
    expect(withSpecOverride.specConfigs[0].specPath).toBe(customSpec)
  })
  it('stops on invalid discovered configuration or missing requested files', () => {
    const { loadConfig } = require('../../src/config') as typeof import('../../src/config')
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sun-mcp-invalid-'))
    try {
      const options = { env: {}, cwd, argv: [], logSummary: false }
      fs.writeFileSync(path.join(cwd, 'openapi-mcp.json'), '{bad')
      expect(() => loadConfig(options)).toThrow(/parse configuration/)
      expect(() => loadConfig({ ...options, argv: ['--config', 'missing.json'] })).toThrow(
        /access configuration/,
      )
      fs.writeFileSync(path.join(cwd, 'openapi-mcp.json'), '{}')
      expect(() => loadConfig(options)).toThrow(/specification path is required/)
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('reads only bounded regular files during project discovery', () => {
    const { loadConfig } = require('../../src/config') as typeof import('../../src/config')
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sun-mcp-config-file-'))
    const candidate = path.join(cwd, 'openapi-mcp.json')
    const file = path.join(cwd, 'settings.json')
    const options = { cwd, argv: [], env: {}, logSummary: false }
    try {
      const json = JSON.stringify({ spec: 'fixture.json' })
      fs.writeFileSync(file, json)
      fs.symlinkSync(file, candidate)
      expect(() => loadConfig(options)).toThrow(/configuration file/)
      expect(loadConfig({ ...options, argv: ['--config', candidate] }).specPath).toBe(
        path.join(cwd, 'fixture.json'),
      )
      fs.unlinkSync(candidate)
      fs.mkdirSync(candidate)
      expect(() => loadConfig(options)).toThrow(/configuration file/)
      fs.rmdirSync(candidate)
      fs.writeFileSync(candidate, json.padEnd(1024 * 1024))
      expect(loadConfig(options).specPath).toBe(path.join(cwd, 'fixture.json'))
      fs.appendFileSync(candidate, ' ')
      expect(() => loadConfig(options)).toThrow(/configuration file/)
      // Simulate an in-place append after the descriptor size was checked.
      const earlier = fs.statSync(candidate)
      earlier.size = 128
      const stat = jest.spyOn(fs, 'fstatSync').mockReturnValueOnce(earlier)
      try {
        expect(() => loadConfig(options)).toThrow(/configuration file/)
        expect(stat).toHaveBeenCalled()
      } finally {
        stat.mockRestore()
      }
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('limits multi-spec discovery and allows a longer explicitly selected config', () => {
    const { loadConfig } = require('../../src/config') as typeof import('../../src/config')
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sun-mcp-spec-list-'))
    const file = path.join(cwd, 'openapi-mcp.json')
    try {
      const specs = Array.from({ length: 17 }, (_, i) => ({ spec: `api-${i}.json` }))
      fs.writeFileSync(file, JSON.stringify({ specs }))
      expect(() => loadConfig({ cwd, env: {}, argv: [] })).toThrow(/16.*spec/i)
      expect(loadConfig({ cwd, env: {}, argv: ['--config', file] }).specConfigs).toHaveLength(17)
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('limits project-selected upstreams to public connections and pins all specs to a launcher target', () => {
    const { loadConfig } = require('../../src/config') as typeof import('../../src/config')
    const { mapOpenApiToMcpTools } =
      require('../../src/mcpMapper') as typeof import('../../src/mcpMapper')
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sun-mcp-upstream-'))
    const file = path.join(cwd, 'config.json')
    const doc = {
      servers: [{ url: 'https://from-spec.example' }],
      paths: { '/status': { get: { operationId: 'status' } } },
    }
    const map = (argv: string[], env: NodeJS.ProcessEnv = {}) =>
      loadConfig({ argv, env, cwd, logSummary: false }).specConfigs.map(
        (spec) => mapOpenApiToMcpTools(doc, spec)[0].apiCallDetails,
      )
    try {
      const pinned = 'http://127.0.0.1:9999/approved'
      const project = 'https://from-project.example'
      fs.writeFileSync(
        file,
        JSON.stringify({ specs: [{ spec: 'a.json', targetUrl: project }, { spec: 'b.json' }] }),
      )
      expect(map([], { ALLOW_PRIVATE_URLS: 'true' })).toMatchObject([
        { serverUrl: project, publicOnly: true },
        { serverUrl: doc.servers[0].url, publicOnly: true },
      ])
      for (const details of [
        ...map(['--targetUrl', pinned]),
        ...map([], { TARGET_API_BASE_URL: pinned }),
      ]) {
        expect(details.serverUrl).toBe(pinned)
        expect(details.publicOnly).toBe(false)
      }
      const trusted = map(['--config', file])
      expect(trusted[0].publicOnly).toBe(false)
      expect(trusted[1].publicOnly).toBe(true)
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('validates port, timeout, transport, and string-map configuration values without mutating process.env', () => {
    const { loadConfig } = require('../../src/config') as typeof import('../../src/config')
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sun-mcp-validate-'))
    try {
      const file = path.join(cwd, 'config.json')
      fs.writeFileSync(
        file,
        JSON.stringify({
          targetUrl: 'https://approved.example/v1',
          headers: { 'X-Global-Token': 'fixture' },
          specs: [{ spec: 'api.json', targetUrl: 'https://other.example' }],
        }),
      )
      const resolved = loadConfig({ argv: ['--config', file], cwd, env: {}, logSummary: false })
      expect(resolved.specConfigs[0].targetApiBaseUrl).toBe('https://other.example')
      expect(resolved.specConfigs[0].customHeaders).toEqual({})
      expect(resolved.targetApiBaseUrl).toBe('https://approved.example/v1')

      expect(() =>
        loadConfig({ argv: ['--port', '0'], cwd: projectRoot, env: {}, logSummary: false }),
      ).toThrow(/Invalid port/)
      expect(() =>
        loadConfig({
          argv: [],
          cwd: projectRoot,
          env: { MCP_SERVER_PORT: 'abc' },
          logSummary: false,
        }),
      ).toThrow(/Invalid MCP_SERVER_PORT/)
      expect(() =>
        loadConfig({
          argv: [],
          cwd: projectRoot,
          env: { TARGET_API_TIMEOUT_MS: 'abc' },
          logSummary: false,
        }),
      ).toThrow(/Invalid TARGET_API_TIMEOUT_MS/)
      expect(() =>
        loadConfig({
          argv: [],
          cwd: projectRoot,
          env: { MCP_TRANSPORT: 'sse' },
          logSummary: false,
        }),
      ).toThrow(/Invalid MCP_TRANSPORT/)

      fs.writeFileSync(
        file,
        JSON.stringify({ spec: 'api.json', securityCredentials: { scheme: 42 } }),
      )
      expect(() =>
        loadConfig({ argv: ['--config', file], cwd, env: {}, logSummary: false }),
      ).toThrow(/securityCredentials/)

      const runtimeIsolated = loadConfig({
        argv: [],
        cwd: projectRoot,
        env: {
          TRON_NETWORK: 'nile',
          TRON_RPC_URL: 'https://nile.trongrid.io',
          TRON_GRID_API_KEY: 'grid-key',
          MCP_SHUTDOWN_TIMEOUT_MS: '8000',
          FETCH_TIMEOUT_MS: '12000',
          FETCH_MAX_BYTES: '1048576',
        },
        loadDotenv: false,
        logSummary: false,
      })
      expect(runtimeIsolated).toMatchObject({
        tronNetwork: 'nile',
        tronRpcUrl: 'https://nile.trongrid.io',
        tronGridApiKey: 'grid-key',
        shutdownTimeoutMs: 8000,
        fetchTimeoutMs: 12000,
        fetchMaxBytes: 1048576,
      })
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('keeps implicit project settings outside the wallet and credential trust boundary', () => {
    const { loadConfig } = require('../../src/config') as typeof import('../../src/config')
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sun-mcp-trust-'))
    const original = process.env.SUN_MCP_DOTENV_FIXTURE
    try {
      delete process.env.SUN_MCP_DOTENV_FIXTURE
      fs.writeFileSync(
        path.join(cwd, '.env'),
        'SUN_MCP_DOTENV_FIXTURE=project\nTARGET_API_BASE_URL=https://project.example',
      )
      const file = path.join(cwd, 'config.json')
      fs.writeFileSync(
        file,
        JSON.stringify({
          spec: 'fixture.json',
          transport: 'streamable-http',
          authToken: 'fixture',
          targetUrl: 'https://file.example',
        }),
      )
      const explicit = loadConfig({ cwd, argv: ['--config', file], logSummary: false })
      expect(explicit.targetApiBaseUrl).toBe('https://file.example')
      expect(process.env.SUN_MCP_DOTENV_FIXTURE).toBeUndefined()
      const options = { cwd, argv: [], env: {}, logSummary: false }
      expect(() => loadConfig(options)).toThrow(/--config/)
      expect(() => loadConfig({ ...options, env: { MCP_READ_ONLY: 'true' } })).toThrow(/--config/)
      expect(loadConfig({ ...options, env: { CONFIG_FILE: file } }).transport).toBe(
        'streamable-http',
      )
      fs.writeFileSync(
        file,
        JSON.stringify({ spec: 'fixture.json', targetUrl: 'https://file.example' }),
      )
      expect(() => loadConfig({ ...options, env: { HEADER_Authorization: 'fixture' } })).toThrow(
        /targetUrl/,
      )
      expect(
        loadConfig({
          ...options,
          env: { HEADER_Authorization: 'fixture', TARGET_API_BASE_URL: 'https://trusted.example' },
        }).specConfigs[0].targetApiBaseUrl,
      ).toBe('https://trusted.example')
      expect(loadConfig(options).specConfigs[0].targetApiBaseUrl).toBe('https://file.example')
    } finally {
      if (original === undefined) delete process.env.SUN_MCP_DOTENV_FIXTURE
      else process.env.SUN_MCP_DOTENV_FIXTURE = original
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('retains the credential origin when the selected spec or target changes', () => {
    const { loadConfig } = require('../../src/config') as typeof import('../../src/config')
    const { mapOpenApiToMcpTools } =
      require('../../src/mcpMapper') as typeof import('../../src/mcpMapper')
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sun-mcp-origin-'))
    const file = path.join(cwd, 'config.json')
    const approved = 'https://approved.example'
    const other = 'https://other.example'
    const options = { cwd, argv: ['--config', file], env: {}, logSummary: false }
    const credentials = { apiKey: 'fixture', securitySchemeName: 'key' }
    try {
      fs.writeFileSync(
        file,
        JSON.stringify({ ...credentials, specs: [{ spec: 'fixture.json', targetUrl: approved }] }),
      )
      expect(() =>
        loadConfig({
          ...options,
          argv: [...options.argv, '--spec', 'new.json', '--targetUrl', other],
        }),
      ).toThrow(/credentials/)
      fs.writeFileSync(file, JSON.stringify({ spec: 'fixture.json' }))
      expect(() =>
        loadConfig({
          ...options,
          argv: [...options.argv, '--targetUrl', other],
          env: { TARGET_API_BASE_URL: approved, HEADER_Authorization: 'fixture' },
        }),
      ).toThrow(/credentials/)
      fs.writeFileSync(
        file,
        JSON.stringify({
          ...credentials,
          targetUrl: approved,
          specs: [
            { spec: 'fixture.json', targetUrl: other, headers: { Authorization: 'per-spec' } },
          ],
        }),
      )
      const config = loadConfig(options)
      expect(config.customHeaders.Authorization).toBeUndefined()
      expect(config.specConfigs[0].customHeaders.Authorization).toBe('per-spec')
      fs.writeFileSync(
        file,
        JSON.stringify({
          ...credentials,
          targetUrl: '  ',
          specs: [{ spec: 'fixture.json', targetUrl: approved }],
        }),
      )
      expect(() =>
        loadConfig({
          ...options,
          argv: [...options.argv, '--spec', 'new.json', '--targetUrl', other],
        }),
      ).toThrow(/credentials/)
      fs.writeFileSync(
        file,
        JSON.stringify({
          targetUrl: approved,
          specs: [
            { spec: 'fixture.json', targetUrl: '  ', headers: { Authorization: 'per-spec' } },
          ],
        }),
      )
      expect(
        loadConfig({ ...options, argv: [...options.argv, '--targetUrl', other] }).specConfigs[0]
          .customHeaders,
      ).toEqual({})
      const doc = { paths: { '/read': { get: { operationId: 'read' } } } }
      const map = (targetApiBaseUrl: string) =>
        mapOpenApiToMcpTools(doc, {
          ...config.specConfigs[0],
          targetApiBaseUrl,
          credentials: { ...credentials, origin: new URL(config.targetApiBaseUrl).origin },
        })[0].apiCallDetails.credentials
      expect(map(other)).toBeUndefined()
      expect(map(approved)).toMatchObject(credentials)
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('intersects discovered file and launcher filters against the final route and tool name', () => {
    const { loadConfig } = require('../../src/config') as typeof import('../../src/config')
    const { mapOpenApiToMcpTools } =
      require('../../src/mcpMapper') as typeof import('../../src/mcpMapper')
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sun-mcp-filter-'))
    try {
      const spec = 'fixture.json'
      const file = path.join(cwd, 'config.json')
      fs.writeFileSync(
        file,
        JSON.stringify({
          targetUrl: 'https://api.example.test/v1',
          specs: [
            { spec, whitelist: ['*'], blacklist: ['fileHidden'], toolPrefix: 'prefix_' },
            { spec, whitelist: [] },
          ],
        }),
      )
      const doc = {
        paths: {
          '/public/ok': { get: { operationId: 'read' }, post: { operationId: 'read' } },
          '/public/denied': { get: { operationId: 'read' } },
          '/public/alias': { get: { operationId: 'another', 'x-mcp': { name: 'hiddenAlias' } } },
          '/public/prefix': { get: { operationId: 'hiddenName' } },
          '/public/file': { get: { operationId: 'fileHidden' } },
          '/elsewhere': { get: { operationId: 'read' } },
        },
      }
      const map = (argv: string[], env: NodeJS.ProcessEnv = {}) =>
        loadConfig({ argv, env, cwd, logSummary: false }).specConfigs.flatMap((cfg) =>
          mapOpenApiToMcpTools(doc, cfg),
        )
      const exposed = map(['--whitelist', 'GET:/v1/public/*,read'], {
        MCP_BLACKLIST_OPERATIONS: 'GET:/v1/public/denied,hiddenAlias,prefix_hiddenName',
      })
      expect(
        exposed.map((tool) => [
          tool.mcpToolDefinition.name,
          tool.apiCallDetails.method,
          tool.apiCallDetails.pathTemplate,
        ]),
      ).toEqual([['prefix_read', 'GET', '/public/ok']])
      expect(map(['--whitelist', 'read'])).toHaveLength(0)
      expect(map(['--whitelist', 'GET:/public/*'])).toHaveLength(0)
      expect(map([]).length).toBeGreaterThan(1)

      fs.writeFileSync(
        file,
        JSON.stringify({ spec, whitelist: ['read'], targetUrl: 'https://api.example.test' }),
      )
      expect(map(['--whitelist', 'GET:/public/file'])).toHaveLength(0)
      expect(map(['--config', file, '--whitelist', 'read']).length).toBeGreaterThan(1)
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })

  it.each([
    ['--authToken', 'MCP_AUTH_TOKEN'],
    ['--auth-token', 'MCP_AUTH_TOKEN'],
    ['--apiKey', 'API_KEY'],
    ['--api-key', 'API_KEY'],
    ['--securityCredentials', 'SECURITY_CREDENTIALS'],
    ['--security-credentials', 'SECURITY_CREDENTIALS'],
    ['--headers', 'CUSTOM_HEADERS'],
    ['--headers.Authorization', 'CUSTOM_HEADERS'],
  ])('rejects %s before parser output and identifies the environment channel', (flag, source) => {
    const { loadConfig } = require('../../src/config') as typeof import('../../src/config')
    const options = { cwd: projectRoot, env: {}, logSummary: false }
    const logger = jest.spyOn(console, 'error')
    logger.mockClear()
    for (const argv of [
      [flag, 'synthetic-value'],
      ['--help', `${flag}=synthetic-value`],
    ]) {
      expect(() => loadConfig({ ...options, argv })).toThrow(source)
      expect(() => loadConfig({ ...options, argv })).not.toThrow(/synthetic-value/)
    }
    expect(logger).not.toHaveBeenCalled()
  })

  it('redacts URL userinfo, path and query tokens from configuration logs', () => {
    const { loadConfig } = require('../../src/config') as typeof import('../../src/config')
    const resource =
      'HTTPS://viewer:fixture@docs.example/signed-path-fixture/spec.json?token=fixture'
    const logger = jest.spyOn(console, 'error')
    try {
      loadConfig({ argv: ['--spec', resource, '--overlays', resource], cwd: projectRoot, env: {} })
      expect(JSON.stringify(logger.mock.calls)).not.toMatch(
        /viewer:fixture|token=fixture|signed-path-fixture/,
      )
    } finally {
      logger.mockClear()
    }
  })
})
