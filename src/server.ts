import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js'
import { config, loadedConfigPath } from './config'
import { getProcessedOpenApi } from './openapiProcessor'
import { mapOpenApiToMcpTools } from './mcpMapper'
import { executeApiCall } from './apiClient'
import type { MappedTool, RegisterToolFn } from './types'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { createServer } from 'http'
import type { IncomingMessage, Server, ServerResponse } from 'http'
import { minimatch } from 'minimatch'
import { z } from 'zod'
import { registerSunswapTools } from './tools'
import {
  initWallet,
  isWalletConfigured,
  getWallet,
  resetWallet,
  toSunKitNetworkName,
} from './wallet'
import { SunKit, SunAPI } from '@sun-protocol/sun-kit'
import { writeHealthcheckProbeState } from './utils/healthcheckProbe'
import {
  assertHttpTransportSecurityPolicy,
  hasOutboundApiCredentials,
  isAllowedHttpHostHeader,
  verifyBearerAuthHeader,
} from './utils/httpAuth'
import { getCompatibleMcpPaths } from './utils/mcpPath'

const MCP_ALLOWED_HEADERS =
  'Content-Type, Accept, Authorization, MCP-Protocol-Version, MCP-Session-Id, Last-Event-ID'
const MCP_ALLOWED_METHODS = 'POST, OPTIONS'
const MCP_ALLOWED_HEADER_NAMES = new Set(
  MCP_ALLOWED_HEADERS.split(',').map((header) => header.trim().toLowerCase()),
)
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5000
const MAX_MCP_REQUEST_BODY_SIZE = 1024 * 1024
const MAX_TOOL_INPUT_ELEMENTS = 10_000

export interface RunningServer {
  close(): Promise<void>
  forceClose(): Promise<void>
  getInFlightRequestCount(): number
}

function applyCorsHeaders(req: IncomingMessage, res: ServerResponse): boolean {
  const requestOrigin = req.headers.origin
  const allowAllOrigins = config.mcpCorsOrigins.includes('*')
  const allowedOrigin = allowAllOrigins
    ? '*'
    : requestOrigin && config.mcpCorsOrigins.includes(requestOrigin)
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

interface ServerPolicyOptions {
  walletConfigured: boolean
  readOnly: boolean
  builtinFilter: {
    whitelist: string[] | null
    blacklist: string[]
  }
}

const SUNSWAP_WRITE_TOOL_NAMES = [
  'sunswap_v3_collect',
  'sunswap_swap_exact_input',
  'sunswap_v2_add_liquidity',
  'sunswap_v2_remove_liquidity',
  'sunswap_v3_mint_position',
  'sunswap_v3_increase_liquidity',
  'sunswap_v3_decrease_liquidity',
  'sunswap_v4_mint_position',
  'sunswap_v4_increase_liquidity',
  'sunswap_v4_decrease_liquidity',
  'sunswap_v4_collect',
  'sunswap_swap',
] as const

function isReadOnlyHttpMethod(method: string): boolean {
  return ['GET', 'HEAD', 'OPTIONS'].includes((method || 'GET').toUpperCase())
}

function hasActiveWriteTools(
  mappedTools: ReadonlyArray<MappedTool>,
  policyOptions: ServerPolicyOptions,
): boolean {
  if (policyOptions.readOnly) {
    return false
  }

  if (
    policyOptions.walletConfigured &&
    SUNSWAP_WRITE_TOOL_NAMES.some((name) =>
      shouldAllowToolByFilter(name, policyOptions.builtinFilter),
    )
  ) {
    return true
  }

  return mappedTools.some((tool) => !isReadOnlyHttpMethod(tool.apiCallDetails.method))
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

function toProtocolAnnotations(annotations?: {
  title?: string
  readOnlyHint?: boolean
  requiresWallet?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}): Record<string, unknown> | undefined {
  if (!annotations) return undefined
  const { requiresWallet: _requiresWallet, ...protocolAnnotations } = annotations
  return Object.keys(protocolAnnotations).length > 0 ? protocolAnnotations : undefined
}

function resolveBuiltinFilterFromConfig(): { whitelist: string[] | null; blacklist: string[] } {
  return (
    (config as { builtinFilter?: { whitelist: string[] | null; blacklist: string[] } })
      .builtinFilter ??
    config.filter ?? { whitelist: null, blacklist: [] }
  )
}

function createMcpServer(
  primarySpec: any,
  mappedTools: MappedTool[],
  deps: { api: SunAPI; kit: SunKit },
  logRegistrations = true,
  policyOptions?: ServerPolicyOptions,
): { server: McpServer; hasWriteTools: boolean } {
  const effectivePolicy: ServerPolicyOptions = policyOptions ?? {
    walletConfigured: isWalletConfigured(),
    readOnly: Boolean(config.mcpReadOnly),
    builtinFilter: resolveBuiltinFilterFromConfig(),
  }

  const server = new McpServer(
    {
      name:
        config.specConfigs.length > 1
          ? 'OpenAPI to MCP Generator (Multi-Spec)'
          : primarySpec.info?.title || 'OpenAPI to MCP Generator',
      version: primarySpec.info?.version || '1.0.0',
    },
    // Bound collection traversal before schema validation on both HTTP and stdio.
    { maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS },
  )

  let hasWriteTools = false
  const registeredToolNames = new Set<string>()
  const registerResolvedTool: RegisterToolFn = (name, definition, handler) => {
    if (registeredToolNames.has(name)) {
      console.error(
        `Skipping duplicate tool name: ${name}. Use 'toolPrefix' in specs config to avoid collisions.`,
      )
      return
    }

    const isWriteTool = definition.annotations?.readOnlyHint === false
    registeredToolNames.add(name)
    if (isWriteTool) {
      hasWriteTools = true
    }

    try {
      const paramsSchema = (definition.inputSchema || {}) as z.ZodRawShape
      const protocolAnnotations = toProtocolAnnotations(definition.annotations)
      const wrappedHandler = async (toolParams: any) => handler(toolParams)

      if (definition.description && protocolAnnotations) {
        ;(server.tool as any)(
          name,
          definition.description,
          paramsSchema,
          protocolAnnotations,
          wrappedHandler,
        )
      } else if (definition.description) {
        ;(server.tool as any)(name, definition.description, paramsSchema, wrappedHandler)
      } else if (protocolAnnotations) {
        ;(server.tool as any)(name, paramsSchema, protocolAnnotations, wrappedHandler)
      } else {
        ;(server.tool as any)(name, paramsSchema, wrappedHandler)
      }
      if (logRegistrations) {
        console.error(`Registered Tool: ${name}`)
      }
    } catch (registerError) {
      console.error(`Failed to register tool ${name}:`, registerError)
    }
  }

  const registerBuiltinTool: RegisterToolFn = (name, definition, handler) => {
    const isWriteTool = definition.annotations?.readOnlyHint === false
    const requiresWallet = definition.annotations?.requiresWallet === true

    if (effectivePolicy.readOnly && (isWriteTool || requiresWallet)) {
      if (logRegistrations) {
        console.error(`Skipping non-read-only or wallet tool in read-only mode: ${name}`)
      }
      return
    }

    if (!effectivePolicy.walletConfigured && (isWriteTool || requiresWallet)) {
      if (logRegistrations) {
        console.error(`Skipping wallet-dependent tool when no wallet is configured: ${name}`)
      }
      return
    }

    if (!shouldAllowToolByFilter(name, effectivePolicy.builtinFilter)) {
      if (logRegistrations) {
        console.error(`Skipping custom tool ${name} due to filter rules.`)
      }
      return
    }

    registerResolvedTool(name, definition, handler)
  }

  registerSunswapTools(registerBuiltinTool, deps)

  for (const tool of mappedTools) {
    const { mcpToolDefinition, apiCallDetails } = tool
    const upperMethod = (apiCallDetails.method || 'GET').toUpperCase()
    const isReadOnlyMethod = isReadOnlyHttpMethod(upperMethod)

    if (effectivePolicy.readOnly && !isReadOnlyMethod) {
      if (logRegistrations) {
        console.error(
          `Skipping non-read-only OpenAPI tool in read-only mode: ${mcpToolDefinition.name} (${upperMethod})`,
        )
      }
      continue
    }

    if (logRegistrations) {
      console.error(`Registering MCP tool: ${mcpToolDefinition.name}`)
    }

    try {
      const params: any = {}

      if (mcpToolDefinition.inputSchema && mcpToolDefinition.inputSchema.properties) {
        for (const [propName, propSchema] of Object.entries(
          mcpToolDefinition.inputSchema.properties,
        )) {
          if (typeof propSchema !== 'object') continue

          const description = (propSchema.description as string) || `Parameter: ${propName}`
          const required = mcpToolDefinition.inputSchema.required?.includes(propName) || false

          let zodSchema
          const schemaType = Array.isArray(propSchema.type) ? propSchema.type[0] : propSchema.type

          switch (schemaType) {
            case 'integer':
              zodSchema = z.number().int().describe(description)
              break
            case 'number':
              zodSchema = z.number().describe(description)
              break
            case 'boolean':
              zodSchema = z.boolean().describe(description)
              break
            case 'object':
              zodSchema = z.object({}).passthrough().describe(description)
              break
            case 'array':
              zodSchema = z.array(z.any()).describe(description)
              break
            case 'string':
            default:
              zodSchema = z.string().describe(description)
              break
          }

          params[propName] = required ? zodSchema : zodSchema.optional()
        }
      }

      registerResolvedTool(
        mcpToolDefinition.name,
        {
          inputSchema: params,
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
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify(result.data),
                  },
                ],
              }
            } else {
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
            }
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
    } catch (registerError) {
      console.error(`Failed to register tool ${mcpToolDefinition.name}:`, registerError)
    }
  }

  return { server, hasWriteTools }
}

async function startServer(): Promise<RunningServer> {
  console.error('Starting Dynamic OpenAPI MCP Server...')

  const openapiSpecs: any[] = []
  let mappedTools: MappedTool[] = []
  try {
    for (const [index, specCfg] of config.specConfigs.entries()) {
      console.error(
        `Loading spec [${index + 1}/${config.specConfigs.length}] from: ${specCfg.specPath}`,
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
  } catch (error) {
    console.error('Failed to initialize/mapping OpenAPI specifications. Server cannot start.')
    throw error
  }

  if (mappedTools.length === 0) {
    console.error(
      'No tools were mapped from the configured specs based on current configuration/filtering.',
    )
  }
  if (openapiSpecs.length === 0) {
    console.error('No OpenAPI specs available after processing. Server cannot start.')
    throw new Error('No OpenAPI specs available after processing')
  }

  const primarySpec = openapiSpecs[0]

  if (primarySpec.info?.description) {
    console.error(`API Description: ${primarySpec.info.description}`)
  }

  const readOnlyMode = Boolean(config.mcpReadOnly)
  if (readOnlyMode) {
    resetWallet()
  } else {
    // Initialize global wallet singleton (agent-wallet > read-only)
    await initWallet()
  }

  const walletConfigured = !readOnlyMode && isWalletConfigured()
  const policyOptions: ServerPolicyOptions = {
    walletConfigured,
    readOnly: readOnlyMode,
    builtinFilter: resolveBuiltinFilterFromConfig(),
  }

  // Create SunKit / SunAPI instances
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

  console.error('Starting MCP server...')

  try {
    if (config.transport === 'streamable-http') {
      const mcpAuthTokens = config.mcpAuthTokens ?? []
      const allowUnauthenticatedHttp = Boolean(config.mcpAllowUnauthenticatedHttp)
      const hasApiCredentials = hasOutboundApiCredentials({
        ...config,
        tronGridApiKey,
      })

      assertHttpTransportSecurityPolicy({
        authTokens: mcpAuthTokens,
        allowUnauthenticatedHttp,
        walletConfigured,
        hasApiCredentials,
        hasWriteTools: hasActiveWriteTools(mappedTools, policyOptions),
      })

      // Inspect the mapper's effective destination, including OpenAPI servers[] fallbacks.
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

      const compatibleMcpPaths = getCompatibleMcpPaths(config.mcpPath)
      const inFlightRequests = new Set<Promise<void>>()
      let shuttingDown = false
      let closePromise: Promise<void> | undefined

      const handleHttpRequest = async (req: IncomingMessage, res: ServerResponse) => {
        try {
          if (!isAllowedHttpHostHeader(req.headers.host, config.mcpHost)) {
            res.setHeader('Connection', 'close')
            writeJsonRpcError(res, 403, 'Forbidden: Host header is not allowed')
            return
          }

          const requestUrl = new URL(req.url || '/', `http://${req.headers.host}`)
          if (!compatibleMcpPaths.has(requestUrl.pathname)) {
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Not found' }))
            return
          }

          if (!applyCorsHeaders(req, res)) {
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
          const { server } = createMcpServer(
            primarySpec,
            mappedTools,
            { api, kit },
            false,
            policyOptions,
          )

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
        httpServer.listen(config.mcpPort, config.mcpHost, () => resolve())
      })

      const boundAddress =
        typeof httpServer.address === 'function' ? httpServer.address() : undefined
      const boundPort =
        boundAddress && typeof boundAddress === 'object' && typeof boundAddress.port === 'number'
          ? boundAddress.port
          : config.mcpPort
      const cleanupProbeState = writeHealthcheckProbeState({
        configFile: loadedConfigPath,
        port: boundPort,
        mcpPath: config.mcpPath,
        authTokens: mcpAuthTokens,
      })

      console.error(`MCP Server started and ready for connections`)
      console.error(
        `Listening on ${Array.from(compatibleMcpPaths)
          .map((mcpPath) => `http://${config.mcpHost}:${config.mcpPort}${mcpPath}`)
          .join(', ')}`,
      )
      return {
        close(): Promise<void> {
          if (closePromise) return closePromise

          shuttingDown = true
          cleanupProbeState()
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
          cleanupProbeState()
          httpServer.closeAllConnections?.()
          console.error('Forced MCP HTTP connection shutdown')
        },
        getInFlightRequestCount(): number {
          return inFlightRequests.size
        },
      }
    }

    const { server } = createMcpServer(primarySpec, mappedTools, { api, kit }, true, policyOptions)
    const transport = new StdioServerTransport()
    await server.connect(transport)
    console.error(`MCP Server started and ready for connections`)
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
  } catch (error) {
    console.error('Error starting MCP server')
    throw error
  }
}

async function runCli(): Promise<void> {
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

export { runCli, startServer }
