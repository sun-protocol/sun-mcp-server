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
      expect(loadedConfig.specConfigs[1].targetApiBaseUrl).toBeUndefined()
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
})
