import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { createServer } from 'http'
import type { IncomingMessage, Server, ServerResponse } from 'http'
import { minimatch } from 'minimatch'
import type { OpenAPIV3 } from 'openapi-types'
import { z } from 'zod'
import { SunKit, SunAPI } from '@sun-protocol/sun-kit'
import { config, type AppConfig } from './config'
import { getProcessedOpenApi } from './openapiProcessor'
import { mapOpenApiToMcpTools } from './mcpMapper'
import { executeApiCall } from './apiClient'
import type { MappedTool, RegisterToolFn, ToolAnnotations } from './types'
import { registerSunswapTools } from './tools'
import {
  initWallet,
  isWalletConfigured,
  getWallet,
  resetWallet,
  toSunKitNetworkName,
} from './wallet'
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
const MAX_MCP_REQUEST_BODY_SIZE = 1024 * 1024
const MAX_TOOL_INPUT_ELEMENTS = 10_000

export interface RunningServer {
  close(): Promise<void>
  forceClose(): Promise<void>
  getInFlightRequestCount(): number
}

export interface ServerPolicyOptions {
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

function closeHttpServer(httpServer: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    httpServer.close((error) => {
      if (error) reject(error)
      else resolve()
    })
    httpServer.closeIdleConnections?.()
  })
}

function getShutdownTimeoutMs(): number {
  const parsed = Number(process.env.MCP_SHUTDOWN_TIMEOUT_MS || DEFAULT_SHUTDOWN_TIMEOUT_MS)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_SHUTDOWN_TIMEOUT_MS
}

function isReadOnlyHttpMethod(method: string): boolean {
  return ['GET', 'HEAD', 'OPTIONS'].includes((method || 'GET').toUpperCase())
}

function shouldAllowToolByFilter(
  toolName: string,
  filter: { whitelist: string[] | null; blacklist: string[] },
): boolean {
  if (filter.whitelist) {
    return filter.whitelist.some((pattern) => minimatch(toolName, pattern))
  }
  if (filter.blacklist.length > 0) {
    return !filter.blacklist.some((pattern) => minimatch(toolName, pattern))
  }
  return true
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
): CompiledToolRegistry {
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
      handler: async (toolParams: any) => handler(toolParams),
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
    if (!shouldAllowToolByFilter(name, policyOptions.builtinFilter)) {
      return
    }

    collectTool(name, definition, handler)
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
              content: [{ type: 'text', text: JSON.stringify(result.data) }],
            }
          }

          let errorCode = ErrorCode.InternalError
          let errorMessage = result.error || `API Error ${result.statusCode}`
          if (result.statusCode === 400) {
            errorCode = ErrorCode.InvalidParams
            errorMessage = `Invalid parameters: ${result.error}`
          } else if (result.statusCode === 404) {
            errorCode = ErrorCode.InvalidParams
            errorMessage = `Resource not found: ${result.error}`
          }

          throw new McpError(errorCode, errorMessage, result.data)
        } catch (invocationError: any) {
          if (invocationError instanceof McpError) {
            throw invocationError
          }
          throw new McpError(
            ErrorCode.InternalError,
            `Internal server error: ${invocationError.message}`,
          )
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
    try {
      if (tool.description && tool.protocolAnnotations) {
        ;(server.tool as any)(
          tool.name,
          tool.description,
          tool.inputSchema,
          tool.protocolAnnotations,
          tool.handler,
        )
      } else if (tool.description) {
        ;(server.tool as any)(tool.name, tool.description, tool.inputSchema, tool.handler)
      } else if (tool.protocolAnnotations) {
        ;(server.tool as any)(tool.name, tool.inputSchema, tool.protocolAnnotations, tool.handler)
      } else {
        ;(server.tool as any)(tool.name, tool.inputSchema, tool.handler)
      }
    } catch (registerError) {
      console.error(`Failed to register tool ${tool.name}:`, registerError)
    }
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
): { server: McpServer; hasWriteTools: boolean } {
  const effectivePolicy: ServerPolicyOptions = policyOptions ?? {
    walletConfigured: isWalletConfigured(),
    readOnly: Boolean(config.mcpReadOnly),
    builtinFilter: resolveBuiltinFilterFromConfig(config),
  }
  const registry = compileToolRegistry(mappedTools, deps, effectivePolicy, logRegistrations)
  const serverInfo = resolveServerInfo(primarySpec, config.specConfigs?.length ?? 1)
  return {
    server: instantiateMcpServer(serverInfo, registry),
    hasWriteTools: registry.hasWriteTools,
  }
}

export async function startServer(customConfig?: AppConfig): Promise<RunningServer> {
  const activeConfig = customConfig ?? config
  console.error('Starting SUN.IO MCP Server...')

  const openapiSpecs: any[] = []
  let mappedTools: MappedTool[] = []
  for (const [index, specCfg] of activeConfig.specConfigs.entries()) {
    console.error(
      `Loading spec [${index + 1}/${activeConfig.specConfigs.length}] from: ${specCfg.specPath}`,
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
    })
    mappedTools = mappedTools.concat(mapped)
  }

  if (openapiSpecs.length === 0) {
    throw new Error('No OpenAPI specs available after processing')
  }

  const primarySpec = openapiSpecs[0]
  const readOnlyMode = Boolean(activeConfig.mcpReadOnly)
  if (readOnlyMode) {
    resetWallet()
  } else {
    await initWallet()
  }

  const walletConfigured = !readOnlyMode && isWalletConfigured()
  const policyOptions: ServerPolicyOptions = {
    walletConfigured,
    readOnly: readOnlyMode,
    builtinFilter: resolveBuiltinFilterFromConfig(activeConfig),
  }

  const tronGridApiKey = process.env.TRON_GRID_API_KEY
  const api = new SunAPI()
  const kit = new SunKit({
    wallet: walletConfigured ? getWallet() : undefined,
    network:
      typeof toSunKitNetworkName === 'function'
        ? toSunKitNetworkName(process.env.TRON_NETWORK)
        : process.env.TRON_NETWORK || 'mainnet',
    tronGridApiKey,
    rpcUrl: process.env.TRON_RPC_URL,
  })

  // Compile tools & schemas once at startup rather than on every HTTP request.
  const compiledRegistry = compileToolRegistry(
    mappedTools,
    { api, kit },
    policyOptions,
    activeConfig.transport !== 'streamable-http',
  )
  const serverInfo = resolveServerInfo(primarySpec, activeConfig.specConfigs.length)

  if (activeConfig.transport === 'streamable-http') {
    const mcpAuthTokens = activeConfig.mcpAuthTokens ?? []
    const allowUnauthenticatedHttp = Boolean(activeConfig.mcpAllowUnauthenticatedHttp)
    const hasApiCredentials = hasOutboundApiCredentials({
      ...activeConfig,
      tronGridApiKey,
    })

    assertHttpTransportSecurityPolicy({
      authTokens: mcpAuthTokens,
      allowUnauthenticatedHttp,
      walletConfigured,
      hasApiCredentials,
      hasWriteTools: compiledRegistry.hasWriteTools,
    })

    if (mcpAuthTokens.length === 0) {
      for (const { apiCallDetails } of mappedTools) {
        if (!isReadOnlyHttpMethod(apiCallDetails.method)) continue
        const target = URL.parse(apiCallDetails.serverUrl)
        if (
          target &&
          (target.username ||
            target.password ||
            target.search ||
            apiCallDetails.pathTemplate.includes('?'))
        ) {
          throw new Error(
            'Anonymous HTTP requires public upstream URLs without credentials or fixed query parameters. Configure MCP_AUTH_TOKEN for a private upstream.',
          )
        }
      }
    }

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

        const requestUrl = new URL(req.url || '/', `http://${req.headers.host}`)

        if (requestUrl.pathname === HEALTHCHECK_PATH && !compatibleMcpPaths.has(HEALTHCHECK_PATH)) {
          if (req.method !== 'GET' && req.method !== 'HEAD') {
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

        if (!compatibleMcpPaths.has(requestUrl.pathname)) {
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
          await transport.handleRequest(req, res)
        } finally {
          await server.close().catch(() => {
            console.error('Failed to close per-request MCP server')
          })
        }
      } catch {
        console.error('Error handling HTTP MCP request')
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

      const requestPromise = handleHttpRequest(req, res).finally(() => {
        inFlightRequests.delete(requestPromise)
      })
      inFlightRequests.add(requestPromise)
      await requestPromise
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
  const runningServer = await startServer()
  let shutdownStarted = false

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shutdownStarted) {
      console.error(`Received ${signal} during shutdown; forcing exit`)
      await runningServer.forceClose()
      process.exit(1)
    }
    shutdownStarted = true

    const timeoutMs = getShutdownTimeoutMs()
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
