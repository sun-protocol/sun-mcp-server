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

  it('redacts URL userinfo and query tokens from configuration logs', () => {
    const { loadConfig } = require('../../src/config') as typeof import('../../src/config')
    const resource = 'https://viewer:fixture@docs.example/public/spec.json?token=fixture'
    const logger = jest.spyOn(console, 'error')
    try {
      loadConfig({ argv: ['--spec', resource, '--overlays', resource], cwd: projectRoot, env: {} })
      expect(JSON.stringify(logger.mock.calls)).not.toMatch(/viewer:fixture|token=fixture/)
    } finally {
      logger.mockClear()
    }
  })
})
