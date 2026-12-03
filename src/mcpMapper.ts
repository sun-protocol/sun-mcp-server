import type { JSONSchema7 } from 'json-schema'
import type { OpenAPIV3 } from 'openapi-types'
import { minimatch } from 'minimatch'
import { z } from 'zod'
import type { ProcessedOpenAPI, MappedTool, ApiCallDetails, McpToolDefinition } from './types'
import { config } from './config'
import { isValidOpenApiPath } from './utils/openApiPath'
import { openApiSchemaToZod } from './utils/openApiZod'

export interface MapperOptions {
  targetApiBaseUrl?: string
  requestTimeoutMs?: number
  customHeaders?: Record<string, string>
  disableXMcp?: boolean
  filter?: {
    whitelist: string[] | null
    blacklist: string[]
  }
  toolPrefix?: string
}

function shouldIncludeOperation(
  operationId: string | undefined,
  path: string,
  method: string,
  filter: { whitelist: string[] | null; blacklist: string[] },
): boolean {
  const urlPattern = `${method.toUpperCase()}:${path}`

  if (filter.whitelist) {
    return filter.whitelist.some(
      (pattern) =>
        (operationId && minimatch(operationId, pattern)) || minimatch(urlPattern, pattern),
    )
  }

  if (filter.blacklist.length > 0) {
    return !filter.blacklist.some(
      (pattern) =>
        (operationId && minimatch(operationId, pattern)) || minimatch(urlPattern, pattern),
    )
  }

  return true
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

export function mapOpenApiToMcpTools(
  openapi: ProcessedOpenAPI,
  options?: MapperOptions,
): MappedTool[] {
  const mappedTools: MappedTool[] = []
  const globalSecurity = openapi.security || null
  const securitySchemes = openapi.components?.securitySchemes || undefined
  const effectiveFilter = options?.filter || config.filter

  if (!openapi.paths) {
    console.error('OpenAPI spec has no paths defined.')
    return []
  }

  const hasExplicitTargetOption = Boolean(options && 'targetApiBaseUrl' in options)
  let baseServerUrl = hasExplicitTargetOption ? options?.targetApiBaseUrl : config.targetApiBaseUrl
  if (!baseServerUrl) {
    baseServerUrl = openapi.servers?.[0]?.url ?? '/'
  }
  baseServerUrl = (baseServerUrl || '/').replace(/\/$/, '')

  const httpMethods = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'])

  for (const path in openapi.paths) {
    if (!isValidOpenApiPath(path)) {
      console.error(`Skipping unsafe or invalid OpenAPI path key: ${path}`)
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
      if (!shouldIncludeOperation(operationId, path, method, effectiveFilter)) {
        continue
      }
      if (!operationId) {
        console.error(
          `Skipping operation ${method.toUpperCase()} ${path} due to missing operationId.`,
        )
        continue
      }

      const operationExt = (operation as Record<string, unknown>)['x-mcp']
      const pathExt = (pathItem as Record<string, unknown>)['x-mcp']

      const defaultName = options?.toolPrefix ? `${options.toolPrefix}${operationId}` : operationId
      const toolName = resolveMcpOverride(operationExt, pathExt, 'name') ?? defaultName
      const toolDescription =
        resolveMcpOverride(operationExt, pathExt, 'description') ||
        operation.description ||
        operation.summary ||
        pathItem.summary ||
        'No description available.'

      const allParameters: OpenAPIV3.ParameterObject[] = [
        ...(pathItem.parameters || []),
        ...(operation.parameters || []),
      ].filter(isParameterObject)

      const zodInputSchema: Record<string, z.ZodTypeAny> = {}

      for (const param of allParameters) {
        if (!param.name || !param.schema || !isSchemaObject(param.schema)) continue

        const location = param.in || 'query'
        const paramExtensions: Record<string, unknown> = { 'x-parameter-location': location }
        if (param.deprecated) paramExtensions.deprecated = true
        if (param.example !== undefined) paramExtensions.example = param.example
        for (const [key, val] of Object.entries(param)) {
          if (key.startsWith('x-')) paramExtensions[key] = val
        }

        let paramZod = openApiSchemaToZod(param.schema, paramExtensions)
        const description =
          param.description || param.schema.description || `Parameter: ${param.name}`
        paramZod = paramZod.describe(description)
        zodInputSchema[param.name] = param.required ? paramZod : paramZod.optional()
      }

      if (isRequestBodyObject(operation.requestBody)) {
        const jsonContent = operation.requestBody.content?.['application/json']?.schema
        const anyContent = Object.values(operation.requestBody.content || {})[0]?.schema
        const requestBodySchema = jsonContent || anyContent

        if (isSchemaObject(requestBodySchema)) {
          const contentTypes = Object.keys(operation.requestBody.content || {})
          const bodyMeta: Record<string, unknown> =
            contentTypes.length > 0 ? { 'x-content-types': contentTypes } : {}
          let bodyZod = openApiSchemaToZod(requestBodySchema, bodyMeta)
          if (operation.requestBody.description) {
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

      const hasExplicitHeadersOption = Boolean(options && 'customHeaders' in options)
      const apiDetails: ApiCallDetails = {
        method: method.toUpperCase(),
        pathTemplate: path,
        serverUrl: baseServerUrl,
        requestTimeoutMs: options?.requestTimeoutMs ?? config.requestTimeoutMs,
        customHeaders: hasExplicitHeadersOption
          ? (options?.customHeaders ?? {})
          : config.customHeaders,
        disableXMcp: options?.disableXMcp ?? config.disableXMcp,
        parameters: allParameters,
        requestBody: isRequestBodyObject(operation.requestBody) ? operation.requestBody : undefined,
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
