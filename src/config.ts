import dotenv from 'dotenv'
import fs from 'fs'
import path from 'path'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import { isHttpUrl } from './utils/httpClient'
import { getConfigPaths, getPackageDirectory } from './utils/packagePaths'
import { safeUrlForLogging } from './utils/logging'
import {
  getValueWithPriority,
  parseOptionalBooleanEnv,
  selectScopedConfigValue,
} from './utils/configValues'
import { parseAuthTokens } from './utils/httpAuth'
import { normalizeMcpPath } from './utils/mcpPath'

export type TransportMode = 'stdio' | 'streamable-http'

export interface ToolFilterConfig {
  whitelist: string[] | null
  blacklist: string[]
}

export interface SpecConfig {
  name?: string
  specPath: string
  overlayPaths: string[]
  targetApiBaseUrl?: string
  requestTimeoutMs: number
  customHeaders: Record<string, string>
  disableXMcp: boolean
  filter: ToolFilterConfig
  toolPrefix?: string
}

export interface AppConfig {
  specPath: string
  overlayPaths: string[]
  specConfigs: SpecConfig[]
  mcpPort: number
  mcpHost: string
  mcpPath: string
  mcpCorsOrigins: string[]
  mcpAuthTokens: string[]
  mcpAllowUnauthenticatedHttp: boolean
  mcpReadOnly: boolean
  transport: TransportMode
  targetApiBaseUrl: string
  requestTimeoutMs: number
  apiKey: string
  securitySchemeName: string
  securityCredentials: Record<string, string>
  customHeaders: Record<string, string>
  disableXMcp: boolean
  filter: ToolFilterConfig
  builtinFilter: ToolFilterConfig
}

export interface LoadConfigOptions {
  argv?: readonly string[]
  env?: NodeJS.ProcessEnv
  cwd?: string
  loadDotenv?: boolean
  logSummary?: boolean
}

const parsePatternList = (value: unknown): string[] | null => {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    const items = value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
    return items.length > 0 ? items : null
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => String(item).trim()).filter(Boolean)
    return items.length > 0 ? items : null
  }
  return null
}

function parseWhitelist(value: unknown): string[] | null {
  return parsePatternList(value) ?? (Array.isArray(value) ? [] : null)
}

function optionalTargetUrl(value: unknown, field: string): string | undefined {
  if (value === null || value === undefined) return undefined
  if (typeof value !== 'string') throw new Error(`Invalid ${field}: expected a string or null`)
  return value.trim() || undefined
}

const parseHeaders = (input: unknown): Record<string, string> => {
  if (!input) return {}
  if (typeof input === 'string') {
    try {
      const parsed = JSON.parse(input)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]))
      }
    } catch (error) {
      console.error('Failed to parse headers JSON:', error)
    }
    return {}
  }

  if (typeof input === 'object' && !Array.isArray(input)) {
    return Object.fromEntries(
      Object.entries(input as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
    )
  }

  return {}
}

function parseSecurityCredentials(input: unknown, sourceLabel: string): Record<string, string> {
  if (!input) return {}
  if (typeof input === 'string') {
    try {
      const parsed = JSON.parse(input)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, string>
      }
    } catch (e) {
      console.error(`Failed to parse security credentials JSON from ${sourceLabel}:`, e)
    }
    return {}
  }
  if (typeof input === 'object' && !Array.isArray(input)) {
    return input as Record<string, string>
  }
  return {}
}

function loadJsonConfig(configPath: string): Record<string, any> {
  try {
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'))
      console.error(`Loaded configuration from ${configPath}`)
      return parsed
    }
  } catch (error) {
    console.error(`Error loading JSON config from ${configPath}:`, error)
  }
  return {}
}

const resolveSpecPath = (value: string, baseDirectory: string): string =>
  isHttpUrl(value) ? value : path.resolve(baseDirectory, value)

const resolvePathList = (input: unknown, baseDirectory: string): string[] => {
  const raw = parsePatternList(input)
  if (!raw) return []
  return raw.map((p) => (isHttpUrl(p) ? p : path.resolve(baseDirectory, p)))
}

function parseCliArguments(rawArgv: readonly string[]) {
  return yargs([...rawArgv])
    .option('config', {
      alias: 'c',
      type: 'string',
      description: 'Path to JSON configuration file',
    })
    .option('spec', {
      alias: 's',
      type: 'string',
      description: 'Path to the OpenAPI specification file',
    })
    .option('overlays', {
      alias: 'o',
      type: 'string',
      description: 'Comma-separated paths to OpenAPI overlay files',
    })
    .option('port', { alias: 'p', type: 'number', description: 'Port for the MCP server' })
    .option('host', { type: 'string', description: 'Host for streamable HTTP MCP server' })
    .option('mcpPath', {
      type: 'string',
      description: 'HTTP path for streamable HTTP MCP endpoint',
    })
    .option('corsOrigins', {
      type: 'string',
      description: 'Comma-separated allowed origins for streamable HTTP CORS',
    })
    .option('authToken', {
      type: 'string',
      description: 'Bearer token(s) required for streamable HTTP MCP requests',
    })
    .option('allowUnauthenticatedHttp', {
      type: 'boolean',
      description: 'Allow unauthenticated HTTP ONLY for credential-free read-only deployments',
    })
    .option('readOnly', {
      type: 'boolean',
      description: 'Disable wallet initialization and expose only read-only MCP tools',
    })
    .option('transport', {
      type: 'string',
      choices: ['stdio', 'streamable-http'],
      description: 'MCP transport mode',
    })
    .option('targetUrl', {
      alias: 'u',
      type: 'string',
      description: 'Target API base URL (overrides OpenAPI servers)',
    })
    .option('timeout', {
      type: 'number',
      description: 'Timeout for outbound target API requests in milliseconds',
    })
    .option('whitelist', {
      alias: 'w',
      type: 'string',
      description: 'Comma-separated operationIds or URL paths to include',
    })
    .option('blacklist', {
      alias: 'b',
      type: 'string',
      description: 'Comma-separated operationIds or URL paths to exclude',
    })
    .option('apiKey', { type: 'string', description: 'API Key for the target API' })
    .option('securitySchemeName', {
      type: 'string',
      description: 'Name of the security scheme requiring the API Key',
    })
    .option('securityCredentials', {
      type: 'string',
      description: 'JSON string containing security credentials',
    })
    .option('headers', { type: 'string', description: 'JSON string containing custom headers' })
    .option('disableXMcp', {
      type: 'boolean',
      description: 'Disable adding X-MCP: 1 header to all API requests',
    })
    .help()
    .parseSync()
}

function logConfigSummary(resolved: AppConfig): void {
  console.error('Configuration loaded:')
  if (resolved.specConfigs.length > 1) {
    console.error(`- OpenAPI Specs: ${resolved.specConfigs.length} entries`)
    resolved.specConfigs.forEach((specCfg, idx) => {
      console.error(`  [${idx + 1}] Spec: ${specCfg.specPath}`)
      if (specCfg.overlayPaths.length > 0) {
        console.error(`      Overlays: ${specCfg.overlayPaths.join(', ')}`)
      }
      if (specCfg.targetApiBaseUrl) {
        console.error(`      Target API Base URL: ${safeUrlForLogging(specCfg.targetApiBaseUrl)}`)
      }
    })
  } else {
    console.error(`- OpenAPI Spec: ${resolved.specPath}`)
    if (resolved.overlayPaths.length > 0) {
      console.error(`- Overlays: ${resolved.overlayPaths.join(', ')}`)
    }
  }
  console.error(`- MCP Transport: ${resolved.transport}`)
  console.error(`- MCP Read-Only Mode: ${resolved.mcpReadOnly ? 'Enabled' : 'Auto'}`)
  if (resolved.transport === 'streamable-http') {
    console.error(
      `- MCP HTTP Endpoint: http://${resolved.mcpHost}:${resolved.mcpPort}${resolved.mcpPath}`,
    )
  }
  if (resolved.targetApiBaseUrl) {
    console.error(`- Target API Base URL: ${safeUrlForLogging(resolved.targetApiBaseUrl)}`)
  }
}

/**
 * Pure/explicit configuration loader with no import-time side effects.
 */
export function loadConfig(options: LoadConfigOptions = {}): AppConfig {
  const shouldLoadDotenv = options.loadDotenv ?? options.env === undefined
  if (shouldLoadDotenv) {
    dotenv.config()
  }

  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const argv = parseCliArguments(options.argv ?? hideBin(process.argv))

  const customHeadersFromEnv: Record<string, string> = {}
  for (const [key, val] of Object.entries(env)) {
    if (key.startsWith('HEADER_')) {
      customHeadersFromEnv[key.substring(7)] = val || ''
    }
  }

  let jsonConfig: Record<string, any> = {}
  let loadedConfigPath: string | null = null
  const bundledPackageDirectory = getPackageDirectory()

  if (argv.config) {
    const configPath = path.resolve(cwd, argv.config)
    jsonConfig = loadJsonConfig(configPath)
    loadedConfigPath = Object.keys(jsonConfig).length > 0 ? configPath : null
  } else if (env.CONFIG_FILE) {
    const configPath = path.resolve(cwd, env.CONFIG_FILE)
    jsonConfig = loadJsonConfig(configPath)
    loadedConfigPath = Object.keys(jsonConfig).length > 0 ? configPath : null
  } else {
    for (const configPath of getConfigPaths(cwd, bundledPackageDirectory)) {
      const cfg = loadJsonConfig(configPath)
      if (Object.keys(cfg).length > 0) {
        jsonConfig = cfg
        loadedConfigPath = configPath
        break
      }
    }
  }

  const isBundledConfig = Boolean(
    bundledPackageDirectory &&
    loadedConfigPath &&
    path.resolve(loadedConfigPath) === path.resolve(bundledPackageDirectory, 'config.json'),
  )
  const configBaseDirectory = loadedConfigPath ? path.dirname(loadedConfigPath) : cwd

  const envValues = {
    specPath: env.OPENAPI_SPEC_PATH,
    overlays: env.OPENAPI_OVERLAY_PATHS,
    port: env.MCP_SERVER_PORT ? parseInt(env.MCP_SERVER_PORT, 10) : undefined,
    host: env.MCP_SERVER_HOST,
    mcpPath: env.MCP_SERVER_PATH,
    corsOrigins: env.MCP_CORS_ORIGINS,
    authToken: env.MCP_AUTH_TOKEN,
    allowUnauthenticatedHttp: parseOptionalBooleanEnv(
      env.MCP_ALLOW_UNAUTHENTICATED_HTTP,
      'MCP_ALLOW_UNAUTHENTICATED_HTTP',
    ),
    readOnly: parseOptionalBooleanEnv(env.MCP_READ_ONLY, 'MCP_READ_ONLY'),
    transport: env.MCP_TRANSPORT as TransportMode | undefined,
    targetUrl: env.TARGET_API_BASE_URL,
    timeout: env.TARGET_API_TIMEOUT_MS ? parseInt(env.TARGET_API_TIMEOUT_MS, 10) : undefined,
    whitelist: env.MCP_WHITELIST_OPERATIONS,
    blacklist: env.MCP_BLACKLIST_OPERATIONS,
    apiKey: env.API_KEY,
    securitySchemeName: env.SECURITY_SCHEME_NAME,
    securityCredentials: env.SECURITY_CREDENTIALS,
    headers: env.CUSTOM_HEADERS,
    disableXMcp: parseOptionalBooleanEnv(env.DISABLE_X_MCP, 'DISABLE_X_MCP'),
  }

  const specPath = getValueWithPriority(argv.spec, envValues.specPath, jsonConfig.spec, '')
  const overlays = getValueWithPriority(argv.overlays, envValues.overlays, jsonConfig.overlays, '')
  const specPathBaseDirectory =
    argv.spec !== undefined || envValues.specPath !== undefined ? cwd : configBaseDirectory
  const overlaysBaseDirectory =
    argv.overlays !== undefined || envValues.overlays !== undefined ? cwd : configBaseDirectory
  const port = getValueWithPriority(argv.port, envValues.port, jsonConfig.port, 8080)
  const host = getValueWithPriority(argv.host, envValues.host, jsonConfig.host, '127.0.0.1')
  const mcpPathRaw = getValueWithPriority(argv.mcpPath, envValues.mcpPath, jsonConfig.mcpPath, '/')
  const corsOriginsRaw = getValueWithPriority(
    argv.corsOrigins,
    envValues.corsOrigins,
    jsonConfig.corsOrigins,
    '',
  )
  const mcpCorsOrigins = parsePatternList(corsOriginsRaw) ?? []
  const authTokenRaw = getValueWithPriority<unknown>(
    argv.authToken,
    envValues.authToken,
    jsonConfig.authToken,
    '',
  )
  const mcpAuthTokens = parseAuthTokens(authTokenRaw)
  const mcpAllowUnauthenticatedHttp = getValueWithPriority(
    argv.allowUnauthenticatedHttp,
    envValues.allowUnauthenticatedHttp,
    typeof jsonConfig.allowUnauthenticatedHttp === 'boolean'
      ? jsonConfig.allowUnauthenticatedHttp
      : undefined,
    false,
  )
  const mcpReadOnly = getValueWithPriority(
    argv.readOnly,
    envValues.readOnly,
    typeof jsonConfig.readOnly === 'boolean' ? jsonConfig.readOnly : undefined,
    false,
  )
  const transport = getValueWithPriority(
    argv.transport as TransportMode | undefined,
    envValues.transport,
    jsonConfig.transport as TransportMode | undefined,
    'stdio',
  )
  const explicitTargetUrlRaw = getValueWithPriority(
    argv.targetUrl,
    envValues.targetUrl,
    undefined,
    '',
  )
  const explicitCliOrEnvTargetUrl =
    typeof explicitTargetUrlRaw === 'string' && explicitTargetUrlRaw.trim()
      ? explicitTargetUrlRaw.trim()
      : undefined
  const targetUrl = optionalTargetUrl(
    getValueWithPriority(argv.targetUrl, envValues.targetUrl, jsonConfig.targetUrl, undefined),
    'targetUrl',
  )
  const requestTimeoutMs = getValueWithPriority(
    argv.timeout,
    envValues.timeout,
    jsonConfig.timeout,
    30000,
  )
  const whitelist = getValueWithPriority(
    argv.whitelist,
    envValues.whitelist,
    jsonConfig.whitelist,
    '',
  )
  const blacklist = getValueWithPriority(
    argv.blacklist,
    envValues.blacklist,
    jsonConfig.blacklist,
    '',
  )
  const apiKey = getValueWithPriority(argv.apiKey, envValues.apiKey, jsonConfig.apiKey, '')
  const securitySchemeName = getValueWithPriority(
    argv.securitySchemeName,
    envValues.securitySchemeName,
    jsonConfig.securitySchemeName,
    '',
  )

  const hasMultiSpecsInJson = Array.isArray(jsonConfig.specs) && jsonConfig.specs.length > 0
  if (!specPath && !hasMultiSpecsInJson) {
    throw new Error(
      'OpenAPI specification path is required. Set OPENAPI_SPEC_PATH, use --spec, or specify in config file.',
    )
  }

  const securityCredentials = argv.securityCredentials
    ? parseSecurityCredentials(argv.securityCredentials, 'CLI')
    : envValues.securityCredentials
      ? parseSecurityCredentials(envValues.securityCredentials, 'ENV')
      : parseSecurityCredentials(jsonConfig.securityCredentials, 'config file')

  const headerSource = argv.headers ?? envValues.headers ?? jsonConfig.headers
  const customHeaders: Record<string, string> = {
    ...customHeadersFromEnv,
    ...parseHeaders(headerSource),
  }

  const disableXMcp = getValueWithPriority(
    argv.disableXMcp,
    envValues.disableXMcp,
    typeof jsonConfig.disableXMcp === 'boolean' ? jsonConfig.disableXMcp : undefined,
    false,
  )

  const globalWhitelistPatterns = parseWhitelist(whitelist)
  const globalBlacklistPatterns = parsePatternList(blacklist) || []

  const validSpecEntries = hasMultiSpecsInJson
    ? jsonConfig.specs.filter(
        (specEntry: any) =>
          specEntry && typeof specEntry.spec === 'string' && specEntry.spec.trim(),
      )
    : []

  const resolvedSpecConfigs: SpecConfig[] = hasMultiSpecsInJson
    ? validSpecEntries.map((specEntry: any): SpecConfig => {
        const perSpecHeaders = parseHeaders(specEntry.headers)
        const selectedOverlays = selectScopedConfigValue(
          specEntry.overlays,
          overlays,
          configBaseDirectory,
          overlaysBaseDirectory,
        )
        const resolvedTargetApiBaseUrl =
          (isBundledConfig || validSpecEntries.length === 1) && explicitCliOrEnvTargetUrl
            ? explicitCliOrEnvTargetUrl
            : (optionalTargetUrl(specEntry.targetUrl, 'specs[].targetUrl') ?? targetUrl)

        return {
          name: typeof specEntry.name === 'string' ? specEntry.name.trim() : undefined,
          specPath: resolveSpecPath(specEntry.spec.trim(), configBaseDirectory),
          overlayPaths: resolvePathList(selectedOverlays.value, selectedOverlays.baseDirectory),
          targetApiBaseUrl: resolvedTargetApiBaseUrl,
          requestTimeoutMs:
            typeof specEntry.timeout === 'number' ? specEntry.timeout : requestTimeoutMs,
          customHeaders: { ...customHeaders, ...perSpecHeaders },
          disableXMcp:
            typeof specEntry.disableXMcp === 'boolean' ? specEntry.disableXMcp : disableXMcp,
          filter: {
            whitelist: parseWhitelist(specEntry.whitelist) ?? globalWhitelistPatterns,
            blacklist: parsePatternList(specEntry.blacklist) ?? globalBlacklistPatterns,
          },
          toolPrefix: typeof specEntry.toolPrefix === 'string' ? specEntry.toolPrefix : undefined,
        }
      })
    : [
        {
          specPath: resolveSpecPath(specPath, specPathBaseDirectory),
          overlayPaths: resolvePathList(overlays, overlaysBaseDirectory),
          targetApiBaseUrl: targetUrl,
          requestTimeoutMs,
          customHeaders,
          disableXMcp,
          filter: {
            whitelist: globalWhitelistPatterns,
            blacklist: globalBlacklistPatterns,
          },
        },
      ]

  if (resolvedSpecConfigs.length === 0) {
    throw new Error(
      "No valid spec entries found. Provide 'spec' or at least one valid item in 'specs'.",
    )
  }

  const isMultiSpecDeployment = resolvedSpecConfigs.length > 1
  const resolved: AppConfig = {
    specPath: resolvedSpecConfigs[0].specPath,
    overlayPaths: resolvedSpecConfigs[0].overlayPaths,
    specConfigs: resolvedSpecConfigs,
    mcpPort: port,
    mcpHost: host,
    mcpPath: normalizeMcpPath(mcpPathRaw),
    mcpCorsOrigins,
    mcpAuthTokens,
    mcpAllowUnauthenticatedHttp,
    mcpReadOnly,
    transport,
    targetApiBaseUrl: isMultiSpecDeployment
      ? (targetUrl ?? '')
      : resolvedSpecConfigs[0].targetApiBaseUrl || '',
    requestTimeoutMs: isMultiSpecDeployment
      ? requestTimeoutMs
      : resolvedSpecConfigs[0].requestTimeoutMs,
    apiKey,
    securitySchemeName,
    securityCredentials,
    customHeaders: isMultiSpecDeployment ? customHeaders : resolvedSpecConfigs[0].customHeaders,
    disableXMcp: isMultiSpecDeployment ? disableXMcp : resolvedSpecConfigs[0].disableXMcp,
    filter: {
      whitelist: resolvedSpecConfigs[0].filter.whitelist,
      blacklist: resolvedSpecConfigs[0].filter.blacklist,
    },
    builtinFilter: {
      whitelist: globalWhitelistPatterns,
      blacklist: globalBlacklistPatterns,
    },
  }

  if (options.logSummary ?? true) {
    logConfigSummary(resolved)
  }

  return resolved
}

let cachedConfig: AppConfig | null = null

export function getConfig(): AppConfig {
  cachedConfig ??= loadConfig()
  return cachedConfig
}

export function resetConfigCache(): void {
  cachedConfig = null
}

/**
 * Lazy proxy so importing `./config` never parses CLI args, reads disk, or logs until accessed.
 */
export const config: AppConfig = new Proxy({} as AppConfig, {
  get(_target, prop) {
    return Reflect.get(getConfig(), prop)
  },
  set(_target, prop, value) {
    return Reflect.set(getConfig(), prop, value)
  },
  has(_target, prop) {
    return Reflect.has(getConfig(), prop)
  },
  ownKeys() {
    return Reflect.ownKeys(getConfig())
  },
  getOwnPropertyDescriptor(_target, prop) {
    return Reflect.getOwnPropertyDescriptor(getConfig(), prop)
  },
})
