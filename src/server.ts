import {
  CancelledNotificationSchema,
  isJSONRPCNotification,
  isJSONRPCRequest,
  type RequestId,
} from '@modelcontextprotocol/sdk/types.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { createServer } from 'http'
import type { IncomingMessage, Server, ServerResponse } from 'http'
import type { OpenAPIV3 } from 'openapi-types'
import { z } from 'zod'
import { SunKit, SunAPI } from '@sun-protocol/sun-kit'
import { config, type AppConfig } from './config'
import { getProcessedOpenApi } from './openapiProcessor'
import { mapOpenApiToMcpTools, shouldIncludeOperation } from './mcpMapper'
import { executeApiCall } from './apiClient'
import type { ApiClientResponse, MappedTool, RegisterToolFn, ToolAnnotations } from './types'
import { registerSunswapTools } from './tools'
import { initWallet, resolveTronRpcOptions, toSunKitNetworkName } from './wallet'
import { safeErrorCode, safeUrlForLogging } from './utils/logging'
import { isHttpUrl, isPrivateOrLocalHost } from './utils/httpClient'
import {
  assertHttpTransportSecurityPolicy,
  hasOutboundApiCredentials,
  isAllowedHttpHostHeader,
  verifyBearerAuthHeader,
} from './utils/httpAuth'
import { getCompatibleMcpPaths } from './utils/mcpPath'
import { openApiSchemaToZod } from './utils/openApiZod'

const MCP_ALLOWED_HEADERS =
  'Content-Type, Accept, Authorization, MCP-Protocol-Version, MCP-Session-Id, Last-Event-ID'
const MCP_ALLOWED_METHODS = 'POST, OPTIONS'
const MCP_ALLOWED_HEADER_NAMES = new Set(
  MCP_ALLOWED_HEADERS.split(',').map((header) => header.trim().toLowerCase()),
)
const HEALTHCHECK_PATH = '/healthz'
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5000
const MAX_CONCURRENT_HTTP_REQUESTS = 64
const MAX_MCP_REQUEST_BODY_SIZE = 1024 * 1024
const MAX_TOOL_INPUT_ELEMENTS = 10_000

export interface RunningServer {
  close(): Promise<void>
  forceClose(): Promise<void>
  getInFlightRequestCount(): number
}

export interface ServerPolicyOptions {
  rpcNetwork?: string
  walletConfigured: boolean
  readOnly: boolean
  builtinFilter: {
    whitelist: string[] | null
    blacklist: string[]
  }
}

interface CompiledTool {
  name: string
  description?: string
  inputSchema: z.ZodRawShape
  protocolAnnotations?: Record<string, unknown>
  handler: (toolParams: any) => Promise<any>
}

interface CompiledToolRegistry {
  tools: ReadonlyArray<CompiledTool>
  hasWriteTools: boolean
}

function applyCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  corsOrigins: readonly string[],
): boolean {
  const requestOrigin = req.headers.origin
  const allowAllOrigins = corsOrigins.includes('*')
  const allowedOrigin = allowAllOrigins
    ? '*'
    : requestOrigin && corsOrigins.includes(requestOrigin)
      ? requestOrigin
      : undefined

  if (allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin)
  }
  if (!allowAllOrigins && requestOrigin) {
    res.setHeader('Vary', 'Origin')
  }

  res.setHeader('Access-Control-Allow-Methods', MCP_ALLOWED_METHODS)
  res.setHeader('Access-Control-Allow-Headers', MCP_ALLOWED_HEADERS)
  res.setHeader('Access-Control-Expose-Headers', 'MCP-Session-Id')
  res.setHeader('Access-Control-Max-Age', '86400')

  return !requestOrigin || allowedOrigin !== undefined
}

function getHeaderValue(header: string | string[] | undefined): string {
  return Array.isArray(header) ? header.join(',') : header || ''
}

function validateCorsPreflight(req: IncomingMessage): string | null {
  const requestedMethod = getHeaderValue(req.headers['access-control-request-method'])
  if (requestedMethod && requestedMethod.toUpperCase() !== 'POST') {
    return 'Forbidden: requested CORS method is not allowed'
  }

  const requestedHeaders = getHeaderValue(req.headers['access-control-request-headers'])
    .split(',')
    .map((header) => header.trim().toLowerCase())
    .filter(Boolean)
  const unknownHeader = requestedHeaders.find((header) => !MCP_ALLOWED_HEADER_NAMES.has(header))
  return unknownHeader ? 'Forbidden: requested CORS header is not allowed' : null
}

function writeJsonRpcError(res: ServerResponse, statusCode: number, message: string): void {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' })
  res.end(
    JSON.stringify({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message,
      },
      id: null,
    }),
  )
}

// A stateless JSON transport receives exactly one POST. Inspect cancellation notices
// from that envelope before starting its tools: the SDK otherwise suppresses the
// cancelled response while its JSON writer still waits for every batch member.
function handleStatelessPost(
  transport: StreamableHTTPServerTransport,
  req: IncomingMessage,
  res: ServerResponse,
) {
  const dispatch = transport.onmessage
  const cancelled = new Set<RequestId>()
  const requestIds = new Set<RequestId>()
  const duplicateIds = new Set<RequestId>()
  transport.onmessage = (message, extra) => {
    if (isJSONRPCNotification(message) && message.method === 'notifications/cancelled') {
      const notice = CancelledNotificationSchema.safeParse(message)
      if (notice.success && notice.data.params.requestId !== undefined)
        cancelled.add(notice.data.params.requestId)
      return
    }
    if (isJSONRPCRequest(message)) {
      if (requestIds.has(message.id)) {
        duplicateIds.add(message.id)
        return
      }
      requestIds.add(message.id)
      queueMicrotask(() => {
        const duplicate = duplicateIds.has(message.id)
        if (duplicate || (message.method !== 'initialize' && cancelled.has(message.id))) {
          void transport
            .send({
              jsonrpc: '2.0',
              id: message.id,
              error: duplicate
                ? { code: -32600, message: 'Duplicate request ID in batch' }
                : { code: -32000, message: 'Request cancelled' },
            })
            .catch((error: Error) => transport.onerror?.(error))
        } else {
          dispatch?.(message, extra)
        }
      })
    } else {
      dispatch?.(message, extra)
    }
  }
  return transport.handleRequest(req, res)
}

function closeHttpServer(httpServer: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    httpServer.close((error) => {
      if (error) reject(error)
      else resolve()
    })
    httpServer.closeIdleConnections?.()
  })
}

function getShutdownTimeoutMs(configuredTimeoutMs?: number): number {
  if (
    typeof configuredTimeoutMs === 'number' &&
    Number.isInteger(configuredTimeoutMs) &&
    configuredTimeoutMs > 0
  ) {
    return configuredTimeoutMs
  }
  const parsed = Number(process.env.MCP_SHUTDOWN_TIMEOUT_MS || DEFAULT_SHUTDOWN_TIMEOUT_MS)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_SHUTDOWN_TIMEOUT_MS
}

function toToolErrorResult(message: string) {
  return {
    content: [{ type: 'text' as const, text: message }],
    isError: true,
  }
}

function formatOpenApiErrorMessage(result: ApiClientResponse): string {
  const base =
    result.statusCode === 400
      ? `Invalid parameters: ${result.error || 'Bad Request'}`
      : result.statusCode === 404
        ? `Resource not found: ${result.error || 'Not Found'}`
        : result.error || `API Error ${result.statusCode}`

  if (result.data && typeof result.data === 'object') {
    const record = result.data as Record<string, unknown>
    const detail = [record.message, record.error, record.msg].find(
      (val): val is string => typeof val === 'string' && val.trim().length > 0,
    )
    if (detail && !base.includes(detail.trim())) {
      return `${base} (${detail.trim()})`
    }
  } else if (typeof result.data === 'string' && result.data.trim()) {
    const snippet = result.data.trim().slice(0, 200)
    if (!base.includes(snippet)) {
      return `${base} (${snippet})`
    }
  }

  return base
}

function isReadOnlyHttpMethod(method: string): boolean {
  return ['GET', 'HEAD', 'OPTIONS'].includes((method || 'GET').toUpperCase())
}

function toProtocolAnnotations(annotations?: ToolAnnotations): Record<string, unknown> | undefined {
  if (!annotations) return undefined
  const { requiresWallet: _requiresWallet, ...protocolAnnotations } = annotations
  return Object.keys(protocolAnnotations).length > 0 ? protocolAnnotations : undefined
}

function resolveBuiltinFilterFromConfig(activeConfig: Partial<AppConfig>): {
  whitelist: string[] | null
  blacklist: string[]
} {
  return activeConfig.builtinFilter ?? activeConfig.filter ?? { whitelist: null, blacklist: [] }
}

function buildZodShapeFromOpenApiTool(tool: MappedTool): z.ZodRawShape {
  if (tool.mcpToolDefinition.zodInputSchema) {
    return tool.mcpToolDefinition.zodInputSchema
  }

  const shape: Record<string, z.ZodTypeAny> = {}
  const inputSchema = tool.mcpToolDefinition.inputSchema
  if (!inputSchema?.properties) return shape

  const required = new Set(inputSchema.required ?? [])
  for (const [propName, propSchema] of Object.entries(inputSchema.properties)) {
    if (!propSchema || typeof propSchema !== 'object') continue
    const zodProp = openApiSchemaToZod(propSchema as OpenAPIV3.SchemaObject).describe(
      (propSchema.description as string) || `Parameter: ${propName}`,
    )
    shape[propName] = required.has(propName) ? zodProp : zodProp.optional()
  }
  return shape
}

function compileToolRegistry(
  mappedTools: ReadonlyArray<MappedTool>,
  deps: { api: SunAPI; kit: SunKit },
  policyOptions: ServerPolicyOptions,
  logRegistrations: boolean,
  maxConcurrentToolCalls = Infinity,
): CompiledToolRegistry {
  let activeToolCalls = 0
  let hasWriteTools = false
  const registeredToolNames = new Set<string>()
  const compiledTools: CompiledTool[] = []

  const collectTool: RegisterToolFn = (name, definition, handler) => {
    if (registeredToolNames.has(name)) {
      console.error(
        `Skipping duplicate tool name: ${name}. Use 'toolPrefix' in specs config to avoid collisions.`,
      )
      return
    }

    registeredToolNames.add(name)
    if (definition.annotations?.readOnlyHint === false) {
      hasWriteTools = true
    }

    compiledTools.push({
      name,
      description: definition.description,
      inputSchema: (definition.inputSchema || {}) as z.ZodRawShape,
      protocolAnnotations: toProtocolAnnotations(definition.annotations),
      handler: async (toolParams: any) => {
        if (activeToolCalls >= maxConcurrentToolCalls) return toToolErrorResult('Server is busy')
        activeToolCalls++
        try {
          return await handler(toolParams)
        } finally {
          activeToolCalls--
        }
      },
    })

    if (logRegistrations) {
      console.error(`Registered Tool: ${name}`)
    }
  }

  const registerBuiltinTool: RegisterToolFn = (name, definition, handler) => {
    const isWriteTool = definition.annotations?.readOnlyHint === false
    const requiresWallet = definition.annotations?.requiresWallet === true

    if (policyOptions.readOnly && (isWriteTool || requiresWallet)) {
      return
    }
    if (!policyOptions.walletConfigured && (isWriteTool || requiresWallet)) {
      return
    }
    if (!shouldIncludeOperation(name, undefined, undefined, policyOptions.builtinFilter)) {
      return
    }

    collectTool(name, definition, async (input) => {
      const rawNetwork = 'network' in input ? input.network : undefined
      const trimmedNetwork = typeof rawNetwork === 'string' ? rawNetwork.trim() : ''
      if (
        policyOptions.rpcNetwork &&
        trimmedNetwork &&
        toSunKitNetworkName(trimmedNetwork) !== policyOptions.rpcNetwork
      ) {
        return toToolErrorResult(`Configured RPC is bound to ${policyOptions.rpcNetwork}`)
      }
      return handler(input)
    })
  }

  registerSunswapTools(registerBuiltinTool, deps)

  for (const tool of mappedTools) {
    const { mcpToolDefinition, apiCallDetails } = tool
    const upperMethod = (apiCallDetails.method || 'GET').toUpperCase()
    const isReadOnlyMethod = isReadOnlyHttpMethod(upperMethod)

    if (policyOptions.readOnly && !isReadOnlyMethod) {
      continue
    }

    collectTool(
      mcpToolDefinition.name,
      {
        inputSchema: buildZodShapeFromOpenApiTool(tool),
        description: mcpToolDefinition.description,
        annotations: {
          title: mcpToolDefinition.name,
          readOnlyHint: isReadOnlyMethod,
          destructiveHint: !isReadOnlyMethod,
          idempotentHint: ['GET', 'PUT', 'DELETE', 'HEAD', 'OPTIONS'].includes(upperMethod),
          openWorldHint: true,
        },
      },
      async (toolParams: any) => {
        try {
          const result = await executeApiCall(apiCallDetails, toolParams)
          if (result.success) {
            return {
              content:
                result.data === undefined
                  ? []
                  : [{ type: 'text', text: JSON.stringify(result.data) }],
            }
          }
          return toToolErrorResult(formatOpenApiErrorMessage(result))
        } catch (invocationError: any) {
          const detail =
            invocationError instanceof Error ? invocationError.message : String(invocationError)
          return toToolErrorResult(`Internal server error: ${detail}`)
        }
      },
    )
  }

  return { tools: compiledTools, hasWriteTools }
}

function instantiateMcpServer(
  serverInfo: { name: string; version: string },
  registry: CompiledToolRegistry,
): McpServer {
  const server = new McpServer(serverInfo, { maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS })

  for (const tool of registry.tools) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.protocolAnnotations,
      },
      tool.handler,
    )
  }

  return server
}

function resolveServerInfo(primarySpec: any, specCount: number): { name: string; version: string } {
  return {
    name:
      specCount > 1
        ? 'SUN.IO MCP Server (Multi-Spec)'
        : primarySpec?.info?.title || 'SUN.IO MCP Server',
    version: primarySpec?.info?.version || '1.0.0',
  }
}

export function createMcpServer(
  primarySpec: any,
  mappedTools: MappedTool[],
  deps: { api: SunAPI; kit: SunKit },
  logRegistrations = true,
  policyOptions?: ServerPolicyOptions,
  specCount?: number,
): { server: McpServer; hasWriteTools: boolean } {
  const effectivePolicy: ServerPolicyOptions = policyOptions ?? {
    walletConfigured: Boolean(deps.kit.wallet),
    readOnly: Boolean(config.mcpReadOnly),
    builtinFilter: resolveBuiltinFilterFromConfig(config),
  }
  const effectiveSpecCount = specCount ?? (policyOptions ? 1 : (config.specConfigs?.length ?? 1))
  const registry = compileToolRegistry(mappedTools, deps, effectivePolicy, logRegistrations)
  const serverInfo = resolveServerInfo(primarySpec, effectiveSpecCount)
  return {
    server: instantiateMcpServer(serverInfo, registry),
    hasWriteTools: registry.hasWriteTools,
  }
}

export async function startServer(customConfig?: AppConfig): Promise<RunningServer> {
  const activeConfig = customConfig ?? config
  console.error('Starting SUN.IO MCP Server...')

  const publicOnly =
    activeConfig.transport === 'streamable-http' &&
    !activeConfig.mcpAuthTokens?.length &&
    Boolean(activeConfig.mcpAllowUnauthenticatedHttp)
  const credentialOrigin = URL.parse(
    activeConfig.targetApiBaseUrl ||
      (activeConfig.specConfigs.length === 1 && activeConfig.specConfigs[0].targetApiBaseUrl) ||
      '',
  )?.origin
  const openapiSpecs: any[] = []
  let mappedTools: MappedTool[] = []
  for (const [index, specCfg] of activeConfig.specConfigs.entries()) {
    const specLabel = isHttpUrl(specCfg.specPath)
      ? safeUrlForLogging(specCfg.specPath)
      : specCfg.specPath
    console.error(
      `Loading spec [${index + 1}/${activeConfig.specConfigs.length}] from: ${specLabel}`,
    )
    const openapiSpec = await getProcessedOpenApi(specCfg)
    openapiSpecs.push(openapiSpec)

    const mapped = mapOpenApiToMcpTools(openapiSpec, {
      targetApiBaseUrl: specCfg.targetApiBaseUrl,
      requestTimeoutMs: specCfg.requestTimeoutMs,
      customHeaders: specCfg.customHeaders,
      disableXMcp: specCfg.disableXMcp,
      filter: specCfg.filter,
      toolPrefix: specCfg.toolPrefix,
      credentials: credentialOrigin
        ? {
            origin: credentialOrigin,
            apiKey: activeConfig.apiKey,
            securitySchemeName: activeConfig.securitySchemeName,
            securityCredentials: activeConfig.securityCredentials,
          }
        : undefined,
    })
    if (publicOnly) {
      const approvedOrigin = specCfg.targetApiBaseUrl && URL.parse(specCfg.targetApiBaseUrl)?.origin
      for (const { apiCallDetails } of mapped) {
        if (!isReadOnlyHttpMethod(apiCallDetails.method)) continue
        const target = URL.parse(apiCallDetails.serverUrl)
        if (
          !target ||
          !['http:', 'https:'].includes(target.protocol) ||
          target.origin !== approvedOrigin ||
          isPrivateOrLocalHost(target.hostname) ||
          target.username ||
          target.password ||
          target.pathname !== '/' ||
          target.search ||
          apiCallDetails.pathTemplate.includes('?')
        ) {
          throw new Error(
            'Anonymous HTTP requires explicitly configured public upstream URLs with a root base path and no credentials or fixed query parameters.',
          )
        }
        apiCallDetails.publicOnly = true
      }
    }
    mappedTools = mappedTools.concat(mapped)
  }

  if (openapiSpecs.length === 0) {
    throw new Error('No OpenAPI specs available after processing')
  }

  const primarySpec = openapiSpecs[0]
  const rawNetwork =
    'tronNetwork' in activeConfig ? activeConfig.tronNetwork : process.env.TRON_NETWORK
  const rawRpcUrl =
    'tronRpcUrl' in activeConfig ? activeConfig.tronRpcUrl : process.env.TRON_RPC_URL
  const rawTronGridApiKey =
    'tronGridApiKey' in activeConfig ? activeConfig.tronGridApiKey : process.env.TRON_GRID_API_KEY
  const network = toSunKitNetworkName(rawNetwork)
  const rpcOptions = resolveTronRpcOptions(network, {
    rpcUrl: rawRpcUrl,
    tronGridApiKey: rawTronGridApiKey,
  })
  const readOnlyMode = Boolean(activeConfig.mcpReadOnly)
  const wallet = readOnlyMode ? undefined : await initWallet(network, rpcOptions)
  const walletConfigured = Boolean(wallet)
  const policyOptions: ServerPolicyOptions = {
    rpcNetwork: rpcOptions.rpcUrl ? network : undefined,
    walletConfigured,
    readOnly: readOnlyMode,
    builtinFilter: resolveBuiltinFilterFromConfig(activeConfig),
  }

  const api = new SunAPI()
  const kit = new SunKit({ wallet, network, ...rpcOptions })

  // Compile tools & schemas once at startup rather than on every HTTP request.
  const compiledRegistry = compileToolRegistry(
    mappedTools,
    { api, kit },
    policyOptions,
    activeConfig.transport !== 'streamable-http',
    activeConfig.transport === 'streamable-http' ? MAX_CONCURRENT_HTTP_REQUESTS : Infinity,
  )
  const serverInfo = resolveServerInfo(primarySpec, activeConfig.specConfigs.length)

  if (activeConfig.transport === 'streamable-http') {
    const mcpAuthTokens = activeConfig.mcpAuthTokens ?? []
    const allowUnauthenticatedHttp = Boolean(activeConfig.mcpAllowUnauthenticatedHttp)
    const hasApiCredentials = hasOutboundApiCredentials({
      ...activeConfig,
      tronGridApiKey: rawTronGridApiKey,
      rpcUrl: rpcOptions.rpcUrl,
    })

    assertHttpTransportSecurityPolicy({
      authTokens: mcpAuthTokens,
      allowUnauthenticatedHttp,
      walletConfigured,
      hasApiCredentials,
      hasWriteTools: compiledRegistry.hasWriteTools,
    })

    const compatibleMcpPaths = getCompatibleMcpPaths(activeConfig.mcpPath)
    const inFlightRequests = new Set<Promise<void>>()
    let shuttingDown = false
    let closePromise: Promise<void> | undefined

    const handleHttpRequest = async (req: IncomingMessage, res: ServerResponse) => {
      try {
        if (!isAllowedHttpHostHeader(req.headers.host, activeConfig.mcpHost)) {
          res.setHeader('Connection', 'close')
          writeJsonRpcError(res, 403, 'Forbidden: Host header is not allowed')
          return
        }

        let requestUrl: URL
        try {
          requestUrl = new URL(req.url || '/', `http://${req.headers.host}`)
        } catch {
          writeJsonRpcError(res, 400, 'Bad Request: Malformed request URL')
          return
        }

        const isMcpPath = compatibleMcpPaths.has(requestUrl.pathname)
        const isHealthMethod = req.method === 'GET' || req.method === 'HEAD'
        if (requestUrl.pathname === HEALTHCHECK_PATH && (isHealthMethod || !isMcpPath)) {
          if (!isHealthMethod) {
            res.setHeader('Allow', 'GET, HEAD')
            res.writeHead(405, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Method not allowed' }))
            return
          }
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
          })
          res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ status: 'ok' }))
          return
        }

        if (!isMcpPath) {
          res.writeHead(404, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'Not found' }))
          return
        }

        if (!applyCorsHeaders(req, res, activeConfig.mcpCorsOrigins)) {
          writeJsonRpcError(res, 403, 'Forbidden: Origin is not allowed')
          return
        }

        if (req.method === 'OPTIONS') {
          const preflightError = validateCorsPreflight(req)
          if (preflightError) {
            writeJsonRpcError(res, 403, preflightError)
            return
          }
          res.writeHead(204)
          res.end()
          return
        }

        if (req.method !== 'POST') {
          res.setHeader('Allow', MCP_ALLOWED_METHODS)
          writeJsonRpcError(res, 405, 'Method not allowed.')
          return
        }

        if (
          mcpAuthTokens.length > 0 &&
          !verifyBearerAuthHeader(req.headers.authorization, mcpAuthTokens)
        ) {
          res.setHeader('WWW-Authenticate', 'Bearer')
          res.setHeader('Connection', 'close')
          writeJsonRpcError(res, 401, 'Unauthorized: Missing or invalid Bearer token')
          return
        }

        if (inFlightRequests.size >= MAX_CONCURRENT_HTTP_REQUESTS) {
          res.setHeader('Connection', 'close')
          writeJsonRpcError(res, 503, 'Server is busy')
          return
        }

        const requestTask = (async () => {
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: true,
            maxRequestBodySize: MAX_MCP_REQUEST_BODY_SIZE,
          })
          const server = instantiateMcpServer(serverInfo, compiledRegistry)

          transport.onerror = (transportError: Error) => {
            console.error('MCP transport error:', transportError.name)
          }

          try {
            await server.connect(transport)
            await handleStatelessPost(transport, req, res)
          } finally {
            await server.close().catch(() => {
              console.error('Failed to close per-request MCP server')
            })
          }
        })().finally(() => {
          inFlightRequests.delete(requestTask)
        })
        inFlightRequests.add(requestTask)
        await requestTask
      } catch (err: any) {
        console.error('Error handling HTTP MCP request:', safeErrorCode(err?.code))
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
        }
        if (!res.writableEnded) {
          res.end(JSON.stringify({ error: 'Internal server error' }))
        }
      }
    }

    const httpServer = createServer(async (req, res) => {
      if (shuttingDown) {
        res.setHeader('Connection', 'close')
        writeJsonRpcError(res, 503, 'Server is shutting down')
        return
      }

      await handleHttpRequest(req, res)
    })

    await new Promise<void>((resolve, reject) => {
      httpServer.on('error', reject)
      httpServer.listen(activeConfig.mcpPort, activeConfig.mcpHost, () => resolve())
    })

    console.error('MCP Server started and ready for connections')
    console.error(
      `Listening on ${Array.from(compatibleMcpPaths)
        .map((mcpPath) => `http://${activeConfig.mcpHost}:${activeConfig.mcpPort}${mcpPath}`)
        .join(', ')}`,
    )

    return {
      close(): Promise<void> {
        if (closePromise) return closePromise

        shuttingDown = true
        closePromise = (async () => {
          const activeRequests = Array.from(inFlightRequests)
          console.error(`Draining ${activeRequests.length} in-flight MCP request(s)`)
          const stopListening = closeHttpServer(httpServer)
          await Promise.allSettled(activeRequests)
          await stopListening
          console.error('MCP HTTP server shutdown complete')
        })()
        return closePromise
      },
      async forceClose(): Promise<void> {
        shuttingDown = true
        httpServer.closeAllConnections?.()
        console.error('Forced MCP HTTP connection shutdown')
      },
      getInFlightRequestCount(): number {
        return inFlightRequests.size
      },
    }
  }

  const server = instantiateMcpServer(serverInfo, compiledRegistry)
  const transport = new StdioServerTransport()
  await server.connect(transport)
  console.error('MCP Server started and ready for connections')

  let closePromise: Promise<void> | undefined
  return {
    close(): Promise<void> {
      closePromise ??= server.close()
      return closePromise
    },
    async forceClose(): Promise<void> {
      await server.close().catch(() => undefined)
    },
    getInFlightRequestCount(): number {
      return 0
    },
  }
}

export async function runCli(): Promise<void> {
  const activeConfig = config
  const runningServer = await startServer(activeConfig)
  let shutdownStarted = false

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shutdownStarted) {
      console.error(`Received ${signal} during shutdown; forcing exit`)
      await runningServer.forceClose()
      process.exit(1)
    }
    shutdownStarted = true

    const timeoutMs = getShutdownTimeoutMs(activeConfig.shutdownTimeoutMs)
    console.error(
      `Received ${signal}; starting graceful shutdown with ${runningServer.getInFlightRequestCount()} in-flight request(s)`,
    )

    let timeout: NodeJS.Timeout | undefined
    const outcome = await Promise.race([
      runningServer.close().then(() => 'closed' as const),
      new Promise<'timeout'>((resolve) => {
        timeout = setTimeout(() => resolve('timeout'), timeoutMs)
      }),
    ])

    if (timeout) clearTimeout(timeout)
    if (outcome === 'timeout') {
      console.error(`Graceful shutdown exceeded ${timeoutMs}ms; forcing exit`)
      await runningServer.forceClose()
      process.exit(1)
    }

    process.exit(0)
  }

  process.once('SIGTERM', () => void shutdown('SIGTERM'))
  process.once('SIGINT', () => void shutdown('SIGINT'))
}
