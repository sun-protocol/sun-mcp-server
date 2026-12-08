import dotenv from 'dotenv'
import fs from 'fs'
import path from 'path'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import { DEFAULT_FETCH_MAX_BYTES, DEFAULT_FETCH_TIMEOUT_MS, isHttpUrl } from './utils/httpClient'
import { getConfigPaths, getPackageDirectory } from './utils/packagePaths'
import { safeUrlForLogging } from './utils/logging'
import {
  getValueWithPriority,
  parseOptionalBooleanEnv,
  selectScopedConfigValue,
} from './utils/configValues'
import { hasOutboundApiCredentials, parseAuthTokens } from './utils/httpAuth'
import { normalizeMcpPath } from './utils/mcpPath'

export type TransportMode = 'stdio' | 'streamable-http'

export interface ToolFilterConfig {
  whitelist: string[] | null
  blacklist: string[]
}

export interface SpecToolFilter extends ToolFilterConfig {
  launcher?: ToolFilterConfig
}

export interface SpecConfig {
  name?: string
  specPath: string
  projectRoot?: string
  overlayPaths: string[]
  targetApiBaseUrl?: string
  /** Require public DNS/IP checks for tool requests to a project-selected target. */
  publicOnly?: boolean
  requestTimeoutMs: number
  fetchTimeoutMs?: number
  fetchMaxBytes?: number
  allowPrivateUrls?: boolean
  customHeaders: Record<string, string>
  disableXMcp: boolean
  filter: SpecToolFilter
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
  fetchTimeoutMs: number
  fetchMaxBytes: number
  allowPrivateUrls: boolean
  shutdownTimeoutMs: number
  tronNetwork: string
  tronRpcUrl?: string
  tronGridApiKey?: string
  apiKey: string
  securitySchemeName: string
  securityCredentials: Record<string, string>
  customHeaders: Record<string, string>
  disableXMcp: boolean
  filter: SpecToolFilter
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

const VALID_TRANSPORTS = new Set<TransportMode>(['stdio', 'streamable-http'])

function parsePositiveInteger(value: unknown, field: string, max?: number): number | undefined {
  if (value === undefined) return undefined
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value.trim())
        ? Number(value.trim())
        : Number.NaN
  if (!Number.isSafeInteger(parsed) || parsed < 1 || (max !== undefined && parsed > max)) {
    const rangeHint = max !== undefined ? `an integer between 1 and ${max}` : 'a positive integer'
    throw new Error(`Invalid ${field}: expected ${rangeHint}`)
  }
  return parsed
}

function parseTransportMode(value: unknown, field: string): TransportMode | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string' && VALID_TRANSPORTS.has(value as TransportMode)) {
    return value as TransportMode
  }
  throw new Error(`Invalid ${field}: expected "stdio" or "streamable-http"`)
}

function optionalTargetUrl(value: unknown, field: string): string | undefined {
  if (value === null || value === undefined) return undefined
  if (typeof value !== 'string') throw new Error(`Invalid ${field}: expected a string or null`)
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const destination = URL.parse(trimmed)
  if (!destination || !['https:', 'http:'].includes(destination.protocol)) {
    throw new Error(`Invalid ${field}: expected an absolute HTTP(S) URL`)
  }
  return trimmed
}

function parseStringMap(input: unknown, field: string): Record<string, string> {
  if (input === undefined) return {}
  let value = input
  if (typeof input === 'string') {
    try {
      value = JSON.parse(input)
    } catch {
      throw new Error(`Invalid ${field}: expected a JSON object with string values`)
    }
  }
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.values(value).some((item) => typeof item !== 'string')
  ) {
    throw new Error(`Invalid ${field}: expected an object with string values`)
  }
  return Object.fromEntries(Object.entries(value))
}

const MAX_PROJECT_CONFIG_BYTES = 1024 * 1024

function readProjectConfig(configPath: string, entry: fs.Stats): string {
  if (!entry.isFile()) throw new Error('Expected a regular project configuration file')
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants
  const fd = fs.openSync(configPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino)
      throw new Error('Project configuration file changed during open')
    if (stat.size > MAX_PROJECT_CONFIG_BYTES)
      throw new Error('Project configuration file too large')

    // Read at most one byte past the limit even if the file grows after fstat.
    const buffer = Buffer.allocUnsafe(MAX_PROJECT_CONFIG_BYTES + 1)
    let length = 0
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null)
      if (count === 0) return buffer.toString('utf8', 0, length)
      length += count
    }
    throw new Error('Project configuration file too large')
  } finally {
    fs.closeSync(fd)
  }
}

function loadJsonConfig(
  configPath: string,
  source: 'selected' | 'project' | 'bundled' = 'selected',
): Record<string, any> | undefined {
  let entry: fs.Stats
  try {
    entry = fs.lstatSync(configPath)
  } catch (error) {
    if (source !== 'selected' && (error as NodeJS.ErrnoException).code === 'ENOENT')
      return undefined
    throw new Error(`Cannot access configuration file: ${configPath}`)
  }
  let parsed: unknown
  try {
    const text =
      source === 'project'
        ? readProjectConfig(configPath, entry)
        : fs.readFileSync(configPath, 'utf8')
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`Cannot read or parse configuration file: ${configPath}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected an object in configuration file: ${configPath}`)
  }
  console.error(`Loaded configuration from ${configPath}`)
  return parsed as Record<string, any>
}

const resolveSpecPath = (value: string, baseDirectory: string): string =>
  isHttpUrl(value) ? value : path.resolve(baseDirectory, value)

const resolvePathList = (input: unknown, baseDirectory: string): string[] => {
  const raw = parsePatternList(input)
  if (!raw) return []
  return raw.map((p) => (isHttpUrl(p) ? p : path.resolve(baseDirectory, p)))
}

function parseCliArguments(rawArgv: readonly string[]) {
  // Scan before yargs can render help or include a credential value in an error.
  const credentialSources: Record<string, string> = {
    authtoken: 'MCP_AUTH_TOKEN',
    apikey: 'API_KEY',
    securitycredentials: 'SECURITY_CREDENTIALS',
    headers: 'CUSTOM_HEADERS',
  }
  for (const argument of rawArgv) {
    if (!argument.startsWith('-')) continue
    const option = argument
      .split(/[=.]/, 1)[0]
      .replace(/^-+(?:no-)?/, '')
      .replace(/[-_]/g, '')
      .toLowerCase()
    if (Object.prototype.hasOwnProperty.call(credentialSources, option)) {
      throw Object.assign(
        new Error(
          `Credential flags are disabled. Use ${credentialSources[option]} in the launcher environment or a trusted configuration file.`,
        ),
        { code: 'ERR_CREDENTIAL_ARGUMENT' },
      )
    }
  }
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
    .option('securitySchemeName', {
      type: 'string',
      description: 'Name of the security scheme requiring the API Key',
    })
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
      console.error(
        `  [${idx + 1}] Spec: ${isHttpUrl(specCfg.specPath) ? safeUrlForLogging(specCfg.specPath) : specCfg.specPath}`,
      )
      if (specCfg.overlayPaths.length > 0) {
        console.error(
          `      Overlays: ${specCfg.overlayPaths.map((p) => (isHttpUrl(p) ? safeUrlForLogging(p) : p)).join(', ')}`,
        )
      }
      if (specCfg.targetApiBaseUrl) {
        console.error(`      Target API Base URL: ${safeUrlForLogging(specCfg.targetApiBaseUrl)}`)
      }
    })
  } else {
    console.error(
      `- OpenAPI Spec: ${isHttpUrl(resolved.specPath) ? safeUrlForLogging(resolved.specPath) : resolved.specPath}`,
    )
    if (resolved.overlayPaths.length > 0) {
      console.error(
        `- Overlays: ${resolved.overlayPaths.map((p) => (isHttpUrl(p) ? safeUrlForLogging(p) : p)).join(', ')}`,
      )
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
  const cwd = options.cwd ?? process.cwd()
  let env = options.env ?? process.env
  if (options.loadDotenv) {
    const file = path.join(cwd, '.env')
    if (fs.existsSync(file)) env = { ...dotenv.parse(fs.readFileSync(file)), ...env }
  }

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
  const bundledConfigPath =
    bundledPackageDirectory && path.resolve(bundledPackageDirectory, 'config.json')

  const selectedFile = argv.config ?? env.CONFIG_FILE
  if (selectedFile !== undefined) {
    loadedConfigPath = path.resolve(cwd, selectedFile)
    jsonConfig = loadJsonConfig(loadedConfigPath)!
  } else {
    for (const configPath of getConfigPaths(cwd, bundledPackageDirectory)) {
      const candidate = loadJsonConfig(
        configPath,
        configPath === bundledConfigPath ? 'bundled' : 'project',
      )
      if (candidate !== undefined) {
        jsonConfig = candidate
        loadedConfigPath = configPath
        break
      }
    }
  }

  const isBundledConfig = Boolean(loadedConfigPath && loadedConfigPath === bundledConfigPath)
  const configBaseDirectory = loadedConfigPath ? path.dirname(loadedConfigPath) : cwd

  const envValues = {
    specPath: env.OPENAPI_SPEC_PATH,
    overlays: env.OPENAPI_OVERLAY_PATHS,
    port: parsePositiveInteger(env.MCP_SERVER_PORT, 'MCP_SERVER_PORT', 65535),
    host: env.MCP_SERVER_HOST,
    mcpPath: env.MCP_SERVER_PATH,
    corsOrigins: env.MCP_CORS_ORIGINS,
    authToken: env.MCP_AUTH_TOKEN,
    allowUnauthenticatedHttp: parseOptionalBooleanEnv(
      env.MCP_ALLOW_UNAUTHENTICATED_HTTP,
      'MCP_ALLOW_UNAUTHENTICATED_HTTP',
    ),
    readOnly: parseOptionalBooleanEnv(env.MCP_READ_ONLY, 'MCP_READ_ONLY'),
    transport: parseTransportMode(env.MCP_TRANSPORT, 'MCP_TRANSPORT'),
    targetUrl: env.TARGET_API_BASE_URL,
    timeout: parsePositiveInteger(env.TARGET_API_TIMEOUT_MS, 'TARGET_API_TIMEOUT_MS'),
    whitelist: env.MCP_WHITELIST_OPERATIONS,
    blacklist: env.MCP_BLACKLIST_OPERATIONS,
    apiKey: env.API_KEY,
    securitySchemeName: env.SECURITY_SCHEME_NAME,
    securityCredentials: env.SECURITY_CREDENTIALS,
    headers: env.CUSTOM_HEADERS,
    disableXMcp: parseOptionalBooleanEnv(env.DISABLE_X_MCP, 'DISABLE_X_MCP'),
    shutdownTimeoutMs: parsePositiveInteger(env.MCP_SHUTDOWN_TIMEOUT_MS, 'MCP_SHUTDOWN_TIMEOUT_MS'),
    tronNetwork: env.TRON_NETWORK?.trim() || undefined,
    tronRpcUrl: optionalTargetUrl(env.TRON_RPC_URL ?? undefined, 'TRON_RPC_URL'),
    tronGridApiKey: env.TRON_GRID_API_KEY?.trim() || undefined,
  }

  const fetchConfig = {
    fetchTimeoutMs:
      parsePositiveInteger(env.FETCH_TIMEOUT_MS, 'FETCH_TIMEOUT_MS') ?? DEFAULT_FETCH_TIMEOUT_MS,
    fetchMaxBytes:
      parsePositiveInteger(env.FETCH_MAX_BYTES, 'FETCH_MAX_BYTES') ?? DEFAULT_FETCH_MAX_BYTES,
    allowPrivateUrls:
      parseOptionalBooleanEnv(env.ALLOW_PRIVATE_URLS, 'ALLOW_PRIVATE_URLS') ?? false,
  }

  const specPath = getValueWithPriority(argv.spec, envValues.specPath, jsonConfig.spec, '')
  const overlays = getValueWithPriority(argv.overlays, envValues.overlays, jsonConfig.overlays, '')
  const specPathBaseDirectory =
    argv.spec !== undefined || envValues.specPath !== undefined ? cwd : configBaseDirectory
  const overlaysBaseDirectory =
    argv.overlays !== undefined || envValues.overlays !== undefined ? cwd : configBaseDirectory
  const port = getValueWithPriority(
    parsePositiveInteger(argv.port, 'port', 65535),
    envValues.port,
    parsePositiveInteger(jsonConfig.port, 'port', 65535),
    8080,
  )
  const host = getValueWithPriority(argv.host, envValues.host, jsonConfig.host, '127.0.0.1')
  const mcpPathRaw = getValueWithPriority(argv.mcpPath, envValues.mcpPath, jsonConfig.mcpPath, '/')
  const corsOriginsRaw = getValueWithPriority(
    argv.corsOrigins,
    envValues.corsOrigins,
    jsonConfig.corsOrigins,
    '',
  )
  const mcpCorsOrigins = parsePatternList(corsOriginsRaw) ?? []
  const mcpAuthTokens = parseAuthTokens(envValues.authToken ?? jsonConfig.authToken)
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
  for (const field of ['readOnly', 'allowUnauthenticatedHttp', 'disableXMcp']) {
    if (jsonConfig[field] !== undefined && typeof jsonConfig[field] !== 'boolean')
      throw new Error(`Invalid ${field}: expected a boolean`)
  }
  const transport = getValueWithPriority(
    parseTransportMode(argv.transport, 'transport'),
    envValues.transport,
    parseTransportMode(jsonConfig.transport, 'transport'),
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
  const hasExplicitSpecOverride = Boolean(
    (typeof argv.spec === 'string' && argv.spec.trim()) ||
    (typeof envValues.specPath === 'string' && envValues.specPath.trim()),
  )
  const fileGlobalTarget = optionalTargetUrl(jsonConfig.targetUrl, 'targetUrl')
  const targetUrl = optionalTargetUrl(
    getValueWithPriority(
      argv.targetUrl,
      envValues.targetUrl,
      isBundledConfig && hasExplicitSpecOverride ? undefined : fileGlobalTarget,
      undefined,
    ),
    'targetUrl',
  )
  const requestTimeoutMs = getValueWithPriority(
    parsePositiveInteger(argv.timeout, 'timeout'),
    envValues.timeout,
    parsePositiveInteger(jsonConfig.timeout, 'timeout'),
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
  const apiKey = getValueWithPriority(undefined, envValues.apiKey, jsonConfig.apiKey, '')
  const securitySchemeName = getValueWithPriority(
    argv.securitySchemeName,
    envValues.securitySchemeName,
    jsonConfig.securitySchemeName,
    '',
  )

  const hasMultiSpecsInJson = Array.isArray(jsonConfig.specs) && jsonConfig.specs.length > 0
  const useMultiSpecsFromJson = hasMultiSpecsInJson && !hasExplicitSpecOverride
  if (!specPath && !useMultiSpecsFromJson) {
    throw new Error(
      'OpenAPI specification path is required. Set OPENAPI_SPEC_PATH, use --spec, or specify in config file.',
    )
  }

  if (typeof apiKey !== 'string' || typeof securitySchemeName !== 'string') {
    throw new Error('Invalid apiKey or securitySchemeName: expected a string')
  }
  if (apiKey.trim() && !securitySchemeName.trim()) {
    throw new Error(
      'Invalid configuration: securitySchemeName (SECURITY_SCHEME_NAME) is required when apiKey (API_KEY) is set',
    )
  }
  const explicitCredentials = envValues.securityCredentials
  const securityCredentials = parseStringMap(
    explicitCredentials ?? jsonConfig.securityCredentials,
    'securityCredentials',
  )
  const explicitHeaders = envValues.headers
  const customHeaders = {
    ...customHeadersFromEnv,
    ...parseStringMap(explicitHeaders ?? jsonConfig.headers, 'headers'),
  }

  if (
    argv.targetUrl &&
    envValues.targetUrl &&
    URL.parse(argv.targetUrl)?.origin !== URL.parse(envValues.targetUrl)?.origin &&
    hasOutboundApiCredentials({
      apiKey: envValues.apiKey,
      securityCredentials: parseStringMap(envValues.securityCredentials, 'securityCredentials'),
      customHeaders: { ...customHeadersFromEnv, ...parseStringMap(envValues.headers, 'headers') },
    })
  ) {
    throw new Error(
      'Overriding the environment targetUrl across origins requires replacing the environment credentials.',
    )
  }

  const discoveredProject = Boolean(loadedConfigPath && !selectedFile && !isBundledConfig)
  const publicOnly = discoveredProject && !explicitCliOrEnvTargetUrl
  if (discoveredProject && transport === 'streamable-http') {
    throw new Error('Select a trusted project config with --config or CONFIG_FILE to enable HTTP.')
  }
  const projectRoot = discoveredProject ? fs.realpathSync(configBaseDirectory) : undefined
  if (
    discoveredProject &&
    !explicitCliOrEnvTargetUrl &&
    hasOutboundApiCredentials({
      apiKey: envValues.apiKey,
      securityCredentials: parseStringMap(explicitCredentials, 'securityCredentials'),
      customHeaders: { ...customHeadersFromEnv, ...parseStringMap(explicitHeaders, 'headers') },
    })
  ) {
    throw new Error('Host credentials require an explicit --targetUrl or a trusted --config.')
  }
  const disableXMcp = getValueWithPriority(
    argv.disableXMcp,
    envValues.disableXMcp,
    typeof jsonConfig.disableXMcp === 'boolean' ? jsonConfig.disableXMcp : undefined,
    false,
  )

  const globalWhitelistPatterns = parseWhitelist(whitelist)
  const globalBlacklistPatterns = parsePatternList(blacklist) || []

  // A discovered file can narrow its own operations; it cannot replace launcher policy.
  const launcherWhitelist = argv.whitelist ?? envValues.whitelist
  const launcherBlacklist = argv.blacklist ?? envValues.blacklist
  const launcher =
    discoveredProject && (launcherWhitelist !== undefined || launcherBlacklist !== undefined)
      ? {
          whitelist:
            launcherWhitelist === undefined ? null : (parsePatternList(launcherWhitelist) ?? []),
          blacklist: parsePatternList(launcherBlacklist) ?? [],
        }
      : undefined
  const fileFilter: SpecToolFilter = {
    whitelist: discoveredProject ? parseWhitelist(jsonConfig.whitelist) : globalWhitelistPatterns,
    blacklist: discoveredProject
      ? (parsePatternList(jsonConfig.blacklist) ?? [])
      : globalBlacklistPatterns,
    ...(launcher && { launcher }),
  }
  const fileSpecEntries = hasMultiSpecsInJson
    ? jsonConfig.specs.filter(
        (specEntry: any) =>
          specEntry && typeof specEntry.spec === 'string' && specEntry.spec.trim(),
      )
    : []
  const validSpecEntries = useMultiSpecsFromJson ? fileSpecEntries : []
  if (discoveredProject && validSpecEntries.length > 16) {
    throw new Error('Automatically discovered configurations support up to 16 OpenAPI specs')
  }
  const allowGlobalCliOrEnvOverride = isBundledConfig || validSpecEntries.length === 1
  const hasExplicitOverlaysOverride =
    argv.overlays !== undefined || envValues.overlays !== undefined
  const hasExplicitTimeoutOverride = argv.timeout !== undefined || envValues.timeout !== undefined
  const hasExplicitDisableXMcpOverride =
    argv.disableXMcp !== undefined || envValues.disableXMcp !== undefined

  const resolvedSpecConfigs: SpecConfig[] = useMultiSpecsFromJson
    ? validSpecEntries.map((specEntry: any): SpecConfig => {
        const perSpecHeaders = parseStringMap(specEntry.headers, 'specs[].headers')
        const selectedOverlays =
          allowGlobalCliOrEnvOverride && hasExplicitOverlaysOverride
            ? { value: overlays, baseDirectory: overlaysBaseDirectory }
            : selectScopedConfigValue(
                specEntry.overlays,
                overlays,
                configBaseDirectory,
                overlaysBaseDirectory,
              )
        const entryTarget = optionalTargetUrl(specEntry.targetUrl, 'specs[].targetUrl')
        const resolvedTargetApiBaseUrl =
          (discoveredProject || allowGlobalCliOrEnvOverride) && explicitCliOrEnvTargetUrl
            ? explicitCliOrEnvTargetUrl
            : (entryTarget ?? targetUrl)
        const specTimeoutMs = parsePositiveInteger(specEntry.timeout, 'specs[].timeout')
        const resolvedTimeoutMs =
          allowGlobalCliOrEnvOverride && hasExplicitTimeoutOverride
            ? requestTimeoutMs
            : (specTimeoutMs ?? requestTimeoutMs)
        const resolvedDisableXMcp =
          allowGlobalCliOrEnvOverride && hasExplicitDisableXMcpOverride
            ? disableXMcp
            : typeof specEntry.disableXMcp === 'boolean'
              ? specEntry.disableXMcp
              : disableXMcp

        const entryOrigin = URL.parse(entryTarget ?? fileGlobalTarget ?? '')?.origin
        const includeEntryHeaders =
          !entryOrigin || entryOrigin === URL.parse(resolvedTargetApiBaseUrl || '')?.origin
        const globalHeaderOrigin = URL.parse(targetUrl || '')?.origin
        const shareHeaders =
          Boolean(resolvedTargetApiBaseUrl) &&
          (globalHeaderOrigin
            ? URL.parse(resolvedTargetApiBaseUrl!)?.origin === globalHeaderOrigin
            : validSpecEntries.length === 1)
        return {
          name: typeof specEntry.name === 'string' ? specEntry.name.trim() : undefined,
          specPath: resolveSpecPath(specEntry.spec.trim(), configBaseDirectory),
          projectRoot,
          overlayPaths: resolvePathList(selectedOverlays.value, selectedOverlays.baseDirectory),
          targetApiBaseUrl: resolvedTargetApiBaseUrl,
          publicOnly,
          requestTimeoutMs: resolvedTimeoutMs,
          ...fetchConfig,
          customHeaders: {
            ...(shareHeaders ? customHeaders : {}),
            ...(includeEntryHeaders ? perSpecHeaders : {}),
          },
          disableXMcp: resolvedDisableXMcp,
          filter: {
            ...fileFilter,
            whitelist: parseWhitelist(specEntry.whitelist) ?? fileFilter.whitelist,
            blacklist: parsePatternList(specEntry.blacklist) ?? fileFilter.blacklist,
          },
          toolPrefix: typeof specEntry.toolPrefix === 'string' ? specEntry.toolPrefix : undefined,
        }
      })
    : [
        {
          specPath: resolveSpecPath(specPath, specPathBaseDirectory),
          projectRoot,
          overlayPaths: resolvePathList(overlays, overlaysBaseDirectory),
          targetApiBaseUrl: targetUrl,
          publicOnly,
          requestTimeoutMs,
          ...fetchConfig,
          customHeaders,
          disableXMcp,
          filter: fileFilter,
        },
      ]

  if (resolvedSpecConfigs.length === 0) {
    throw new Error(
      "No valid spec entries found. Provide 'spec' or at least one valid item in 'specs'.",
    )
  }

  for (const spec of resolvedSpecConfigs) {
    if (
      !spec.targetApiBaseUrl &&
      hasOutboundApiCredentials({ customHeaders: spec.customHeaders })
    ) {
      throw new Error('Configured headers require an explicit targetUrl')
    }
  }
  const isMultiSpecDeployment = resolvedSpecConfigs.length > 1
  const hasExplicitTarget =
    Boolean(targetUrl) ||
    (!isMultiSpecDeployment && Boolean(resolvedSpecConfigs[0].targetApiBaseUrl))
  if (
    !hasExplicitTarget &&
    hasOutboundApiCredentials({ apiKey, securityCredentials, customHeaders })
  ) {
    throw new Error('Global outbound credentials require an explicit targetUrl')
  }
  const fileTarget =
    fileGlobalTarget ??
    (fileSpecEntries.length === 1
      ? optionalTargetUrl(fileSpecEntries[0].targetUrl, 'specs[].targetUrl')
      : undefined)
  if (
    explicitCliOrEnvTargetUrl &&
    fileTarget &&
    URL.parse(fileTarget)?.origin !== URL.parse(explicitCliOrEnvTargetUrl)?.origin &&
    hasOutboundApiCredentials({
      apiKey: envValues.apiKey === undefined ? jsonConfig.apiKey : undefined,
      securityCredentials: explicitCredentials === undefined ? securityCredentials : undefined,
      customHeaders:
        explicitHeaders === undefined ? parseStringMap(jsonConfig.headers, 'headers') : undefined,
    })
  ) {
    throw new Error('Overriding targetUrl across origins requires replacing file credentials.')
  }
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
    targetApiBaseUrl:
      targetUrl ??
      (!isMultiSpecDeployment ? resolvedSpecConfigs[0].targetApiBaseUrl : undefined) ??
      '',
    requestTimeoutMs: isMultiSpecDeployment
      ? requestTimeoutMs
      : resolvedSpecConfigs[0].requestTimeoutMs,
    ...fetchConfig,
    shutdownTimeoutMs: envValues.shutdownTimeoutMs ?? 5000,
    tronNetwork: envValues.tronNetwork ?? 'mainnet',
    tronRpcUrl: envValues.tronRpcUrl,
    tronGridApiKey: envValues.tronGridApiKey,
    apiKey,
    securitySchemeName,
    securityCredentials,
    customHeaders,
    disableXMcp: isMultiSpecDeployment ? disableXMcp : resolvedSpecConfigs[0].disableXMcp,
    filter: resolvedSpecConfigs[0].filter,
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
