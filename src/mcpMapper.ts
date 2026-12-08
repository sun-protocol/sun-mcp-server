import type { JSONSchema7 } from 'json-schema'
import type { OpenAPIV3 } from 'openapi-types'
import { minimatch } from 'minimatch'
import { z } from 'zod'
import type {
  ProcessedOpenAPI,
  MappedTool,
  ApiCallDetails,
  McpToolDefinition,
  ApiCredentials,
} from './types'
import { config, type SpecToolFilter, type ToolFilterConfig } from './config'
import { hasOutboundApiCredentials } from './utils/httpAuth'
import { allowsLauncherRoute, isValidOpenApiPath } from './utils/openApiPath'
import { createOpenApiCatalogBudget, createOpenApiSchemaCompiler } from './utils/openApiZod'

export interface MapperOptions {
  credentials?: ApiCredentials
  targetApiBaseUrl?: string
  publicOnly?: boolean
  requestTimeoutMs?: number
  customHeaders?: Record<string, string>
  disableXMcp?: boolean
  filter?: SpecToolFilter
  toolPrefix?: string
}

export function shouldIncludeOperation(
  operationId: string | undefined,
  path: string | undefined,
  method: string | undefined,
  filter: ToolFilterConfig,
  toolName?: string,
): boolean {
  const urlPattern = path && method ? `${method.toUpperCase()}:${path}` : undefined
  const matches = (pattern: string) =>
    Boolean(
      (operationId && minimatch(operationId, pattern)) ||
      (urlPattern && minimatch(urlPattern, pattern)),
    )
  return (
    !filter.blacklist.some(
      (pattern) => matches(pattern) || (toolName && minimatch(toolName, pattern)),
    ) &&
    (!filter.whitelist || filter.whitelist.some(matches))
  )
}

function isReferenceObject(obj: any): obj is OpenAPIV3.ReferenceObject {
  return Boolean(obj && typeof obj === 'object' && '$ref' in obj)
}

function isSchemaObject(obj: any): obj is OpenAPIV3.SchemaObject {
  return Boolean(obj && typeof obj === 'object' && !Array.isArray(obj) && !isReferenceObject(obj))
}

function isRequestBodyObject(obj: any): obj is OpenAPIV3.RequestBodyObject {
  return Boolean(obj && typeof obj === 'object' && !isReferenceObject(obj))
}

function isParameterObject(obj: any): obj is OpenAPIV3.ParameterObject {
  return Boolean(obj && typeof obj === 'object' && !isReferenceObject(obj))
}

function resolveMcpOverride(
  operationExtension: unknown,
  pathExtension: unknown,
  field: 'name' | 'description',
): string | undefined {
  for (const ext of [operationExtension, pathExtension]) {
    if (
      ext &&
      typeof ext === 'object' &&
      typeof (ext as Record<string, unknown>)[field] === 'string'
    ) {
      return (ext as Record<string, string>)[field]
    }
  }
  return undefined
}

function mergeOperationParameters(
  pathParams: ReadonlyArray<OpenAPIV3.ParameterObject | OpenAPIV3.ReferenceObject> = [],
  operationParams: ReadonlyArray<OpenAPIV3.ParameterObject | OpenAPIV3.ReferenceObject> = [],
): OpenAPIV3.ParameterObject[] {
  const merged = new Map<string, OpenAPIV3.ParameterObject>()
  for (const param of [...pathParams, ...operationParams]) {
    if (!isParameterObject(param) || !param.name) continue
    const key = `${param.in || 'query'}:${param.name}`
    merged.set(key, param)
  }
  return Array.from(merged.values())
}

export function mapOpenApiToMcpTools(
  openapi: ProcessedOpenAPI,
  options?: MapperOptions,
  catalog = createOpenApiCatalogBudget(),
): MappedTool[] {
  const mappedTools: MappedTool[] = []
  const globalSecurity = openapi.security || null
  const securitySchemes = openapi.components?.securitySchemes || undefined
  const effectiveFilter = options?.filter || config.filter

  if (!openapi.paths) {
    console.error('OpenAPI spec has no paths defined.')
    return []
  }

  const hasExplicitHeadersOption = Boolean(options && 'customHeaders' in options)
  const hasExplicitTargetOption = Boolean(options && 'targetApiBaseUrl' in options)
  const useOptionTarget = hasExplicitTargetOption || hasExplicitHeadersOption
  const target = useOptionTarget ? options?.targetApiBaseUrl : config.targetApiBaseUrl
  // OpenAPI servers may come from remote references or overlays, even in a local spec.
  const publicOnly =
    !target ||
    options?.publicOnly === true ||
    (!useOptionTarget && config.specConfigs?.[0]?.publicOnly === true)
  const baseServerUrl = (target || openapi.servers?.[0]?.url || '/').replace(/\/$/, '')
  const customHeaders = {
    ...(hasExplicitHeadersOption
      ? options?.customHeaders
      : target && URL.parse(target)?.origin === URL.parse(config.targetApiBaseUrl || '')?.origin
        ? config.customHeaders
        : {}),
  }
  if (!target && hasOutboundApiCredentials({ customHeaders })) {
    throw new Error('Configured headers require an explicit targetUrl')
  }
  const rawCredentials: ApiCredentials | undefined =
    options && 'credentials' in options
      ? options.credentials
      : {
          origin: URL.parse(config.targetApiBaseUrl || '')?.origin,
          apiKey: config.apiKey,
          securitySchemeName: config.securitySchemeName,
          securityCredentials: config.securityCredentials,
        }
  const credentials =
    target &&
    rawCredentials &&
    (rawCredentials.origin
      ? URL.parse(target)?.origin === rawCredentials.origin
      : options?.credentials !== undefined)
      ? {
          origin: URL.parse(target)?.origin,
          apiKey: rawCredentials.apiKey,
          securitySchemeName: rawCredentials.securitySchemeName,
          securityCredentials: rawCredentials.securityCredentials
            ? { ...rawCredentials.securityCredentials }
            : undefined,
        }
      : undefined

  const launcher = effectiveFilter.launcher
  const basePath = URL.parse(baseServerUrl)?.pathname.replace(/\/+$/, '')
  if (launcher?.whitelist?.length && !launcher.whitelist.some((rule) => rule.includes(':/'))) {
    console.error(
      'Use METHOD:/path rules in the launcher whitelist to expose OpenAPI operations from an automatically discovered project.',
    )
  }

  const httpMethods = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'])

  for (const path in openapi.paths) {
    if (!isValidOpenApiPath(path)) {
      console.error('Skipping unsafe or invalid OpenAPI path key.')
      continue
    }

    const pathItem = openapi.paths[path] as OpenAPIV3.PathItemObject
    for (const method in pathItem) {
      if (!httpMethods.has(method.toLowerCase())) continue

      const operation = pathItem[
        method as keyof OpenAPIV3.PathItemObject
      ] as OpenAPIV3.OperationObject
      if (!operation || typeof operation !== 'object') continue

      const operationId = operation.operationId
      if (!operationId) {
        console.error(`Skipping ${method.toUpperCase()} operation due to missing operationId.`)
        continue
      }

      const operationExt = (operation as Record<string, unknown>)['x-mcp']
      const pathExt = (pathItem as Record<string, unknown>)['x-mcp']

      const defaultName = options?.toolPrefix ? `${options.toolPrefix}${operationId}` : operationId
      const toolName = resolveMcpOverride(operationExt, pathExt, 'name') ?? defaultName
      if (!shouldIncludeOperation(operationId, path, method, effectiveFilter, toolName)) continue
      if (
        launcher &&
        (!shouldIncludeOperation(
          operationId,
          undefined,
          undefined,
          { whitelist: null, blacklist: launcher.blacklist },
          toolName,
        ) ||
          basePath === undefined ||
          !allowsLauncherRoute(launcher, method, `${basePath}${path}`))
      )
        continue

      const toolDescription =
        resolveMcpOverride(operationExt, pathExt, 'description') ||
        operation.description ||
        operation.summary ||
        pathItem.summary ||
        'No description available.'

      if (catalog.remainingTools <= 0) throw new Error('OpenAPI mapped tool limit exceeded')
      catalog.remainingTools--
      const compiler = createOpenApiSchemaCompiler(catalog)
      compiler.charge([toolName, toolDescription, path, baseServerUrl])
      const allParameters = mergeOperationParameters(pathItem.parameters, operation.parameters)

      const zodInputSchema: Record<string, z.ZodTypeAny> = {}
      const compiledParamSchemas: Record<string, z.ZodTypeAny> = {}
      let compiledBodySchema: z.ZodTypeAny | undefined

      for (const param of allParameters) {
        if (!param.name || !param.schema || !isSchemaObject(param.schema)) continue

        const location = param.in || 'query'
        const paramExtensions: Record<string, unknown> = { 'x-parameter-location': location }
        if (param.deprecated) paramExtensions.deprecated = true
        if (param.example !== undefined) paramExtensions.example = param.example
        for (const [key, val] of Object.entries(param)) {
          if (key.startsWith('x-')) paramExtensions[key] = val
        }

        const description =
          param.description || param.schema.description || `Parameter: ${param.name}`
        compiler.charge([param.name, description])
        let paramZod = compiler.compile(param.schema, paramExtensions)
        compiledParamSchemas[`${location}:${param.name}`] = paramZod
        paramZod = paramZod.describe(description)
        zodInputSchema[param.name] = param.required ? paramZod : paramZod.optional()
      }

      if (isRequestBodyObject(operation.requestBody)) {
        const jsonContent = operation.requestBody.content?.['application/json']?.schema
        if (isSchemaObject(jsonContent)) {
          const contentTypes = Object.keys(operation.requestBody.content || {})
          const bodyMeta: Record<string, unknown> =
            contentTypes.length > 0 ? { 'x-content-types': contentTypes } : {}
          let bodyZod = compiler.compile(jsonContent, bodyMeta)
          compiledBodySchema = bodyZod
          if (operation.requestBody.description) {
            compiler.charge(operation.requestBody.description)
            bodyZod = bodyZod.describe(operation.requestBody.description)
          }
          zodInputSchema['requestBody'] = operation.requestBody.required
            ? bodyZod
            : bodyZod.optional()
        }
      }

      const inputJsonSchema = z.toJSONSchema(z.object(zodInputSchema), {
        target: 'draft-7',
        unrepresentable: 'any',
      }) as JSONSchema7

      const mcpDefinition: McpToolDefinition = {
        name: toolName,
        description: toolDescription,
        inputSchema: inputJsonSchema,
        zodInputSchema,
        annotations: {
          'x-openapi-path': path,
          'x-openapi-method': method.toUpperCase(),
        },
      }

      const apiDetails: ApiCallDetails = {
        method: method.toUpperCase(),
        launcherFilter: launcher,
        pathTemplate: path,
        serverUrl: baseServerUrl,
        publicOnly,
        requestTimeoutMs: options?.requestTimeoutMs ?? config.requestTimeoutMs,
        credentials,
        customHeaders,
        disableXMcp: options?.disableXMcp ?? config.disableXMcp,
        parameters: allParameters,
        requestBody: isRequestBodyObject(operation.requestBody) ? operation.requestBody : undefined,
        compiledParamSchemas,
        compiledBodySchema,
        securityRequirements:
          operation.security !== undefined ? operation.security : globalSecurity,
        securitySchemes,
      }

      mappedTools.push({ mcpToolDefinition: mcpDefinition, apiCallDetails: apiDetails })
    }
  }

  console.error(`Total tools mapped: ${mappedTools.length}`)
  return mappedTools
}
