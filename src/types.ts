import type { JSONSchema7 } from 'json-schema'
import type { OpenAPIV3 } from 'openapi-types'
import type { z } from 'zod'
import type { ToolFilterConfig } from './config'

export interface MappedTool {
  mcpToolDefinition: McpToolDefinition
  apiCallDetails: ApiCallDetails
}

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: JSONSchema7
  zodInputSchema?: z.ZodRawShape
  annotations?: Record<string, any>
}

export interface ApiCredentials {
  origin?: string
  apiKey?: string
  securitySchemeName?: string
  securityCredentials?: Readonly<Record<string, string>>
}

export interface ApiCallDetails {
  launcherFilter?: ToolFilterConfig
  credentials?: ApiCredentials
  publicOnly?: boolean
  method: string
  pathTemplate: string
  serverUrl: string
  requestTimeoutMs?: number
  customHeaders?: Record<string, string>
  disableXMcp?: boolean
  parameters: OpenAPIV3.ParameterObject[]
  requestBody?: OpenAPIV3.RequestBodyObject
  compiledParamSchemas?: Readonly<Record<string, z.ZodTypeAny>>
  compiledBodySchema?: z.ZodTypeAny
  securityRequirements: OpenAPIV3.SecurityRequirementObject[] | null
  securitySchemes?: Record<string, OpenAPIV3.SecuritySchemeObject>
}

export type ProcessedOpenAPI = any

export interface ApiClientResponse {
  success: boolean
  statusCode: number
  data?: any
  error?: string
}

export interface ToolAnnotations {
  title?: string
  readOnlyHint?: boolean
  requiresWallet?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export type RegisterToolFn = <T extends z.ZodRawShape>(
  name: string,
  definition: {
    inputSchema?: T
    description?: string
    annotations?: ToolAnnotations
  },
  handler: (args: z.infer<z.ZodObject<T>>) => Promise<any>,
) => void
