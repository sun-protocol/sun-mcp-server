import type { ApiCallDetails, ApiClientResponse } from './types'
import { config } from './config'
import type { OpenAPIV3 } from 'openapi-types'
import { safeErrorCode, safeUrlForLogging } from './utils/logging'
import { isValidOpenApiPath, isValidPathParameter } from './utils/openApiPath'
import { openApiSchemaToZod } from './utils/openApiZod'

interface OutboundRequestState {
  headers: Record<string, string>
  queryParams: Record<string, unknown>
}

async function applySecurity(
  requestState: OutboundRequestState,
  securityRequirements: OpenAPIV3.SecurityRequirementObject[] | null,
  securitySchemes: Record<string, OpenAPIV3.SecuritySchemeObject> | undefined,
): Promise<boolean> {
  if (!securityRequirements || securityRequirements.length === 0) {
    return true
  }

  if (!securitySchemes) {
    console.error('Security requirements defined but no security schemes available')
    return false
  }

  for (const requirement of securityRequirements) {
    const schemeNames = Object.keys(requirement)
    let allSchemesSatisfied = true

    for (const schemeName of schemeNames) {
      const scheme = securitySchemes[schemeName]
      if (!scheme) {
        allSchemesSatisfied = false
        break
      }

      const credential = config.securityCredentials?.[schemeName] || config.apiKey
      if (!credential) {
        allSchemesSatisfied = false
        break
      }

      switch (scheme.type) {
        case 'apiKey':
          if (scheme.in === 'header') {
            requestState.headers[scheme.name] = credential
          } else if (scheme.in === 'query') {
            requestState.queryParams[scheme.name] = credential
          } else if (scheme.in === 'cookie') {
            const cookieValue = `${scheme.name}=${credential}`
            requestState.headers['Cookie'] = requestState.headers['Cookie']
              ? `${requestState.headers['Cookie']}; ${cookieValue}`
              : cookieValue
          }
          break

        case 'http':
          if (scheme.scheme?.toLowerCase() === 'basic') {
            const encoded = credential.includes(':')
              ? Buffer.from(credential).toString('base64')
              : Buffer.from(`${credential}:`).toString('base64')
            requestState.headers['Authorization'] = `Basic ${encoded}`
          } else if (scheme.scheme?.toLowerCase() === 'bearer') {
            requestState.headers['Authorization'] = `Bearer ${credential}`
          } else {
            allSchemesSatisfied = false
          }
          break

        case 'oauth2':
        case 'openIdConnect':
          requestState.headers['Authorization'] = `Bearer ${credential}`
          break

        default:
          allSchemesSatisfied = false
      }

      if (!allSchemesSatisfied) break
    }

    if (allSchemesSatisfied) {
      return true
    }
  }

  console.error('Could not satisfy any security requirements. API call may fail.')
  return false
}

function parseResponseData(rawText: string, contentType: string | null): unknown {
  if (!rawText) return undefined
  const trimmed = rawText.trim()
  if (contentType?.toLowerCase().includes('json') || /^[[{]/.test(trimmed)) {
    try {
      return JSON.parse(rawText)
    } catch {
      return rawText
    }
  }
  return rawText
}

function isTimeoutError(error: any): boolean {
  const name = error?.name
  const code = error?.cause?.code ?? error?.code
  return (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT' ||
    code === 'ETIMEDOUT'
  )
}

export async function executeApiCall(
  details: ApiCallDetails,
  mcpInput: Record<string, any>,
): Promise<ApiClientResponse> {
  const {
    method,
    pathTemplate,
    serverUrl,
    requestTimeoutMs,
    customHeaders,
    disableXMcp,
    parameters,
    requestBody,
    securityRequirements,
    securitySchemes,
  } = details

  if (!method) {
    return { success: false, statusCode: 400, error: 'API call details missing HTTP method' }
  }
  if (!pathTemplate) {
    return { success: false, statusCode: 400, error: 'API call details missing path template' }
  }
  if (!serverUrl) {
    return { success: false, statusCode: 400, error: 'API call details missing server URL' }
  }
  if (!isValidOpenApiPath(pathTemplate)) {
    return {
      success: false,
      statusCode: 400,
      error: 'Invalid OpenAPI path template: must be a relative path starting with a single "/"',
    }
  }

  let expectedServerUrl: URL
  try {
    expectedServerUrl = new URL(serverUrl)
  } catch {
    return {
      success: false,
      statusCode: 400,
      error: 'Invalid target server URL: must be an absolute HTTP(S) URL',
    }
  }

  if (expectedServerUrl.protocol !== 'http:' && expectedServerUrl.protocol !== 'https:') {
    return {
      success: false,
      statusCode: 400,
      error: `Unsupported target server protocol: ${expectedServerUrl.protocol}`,
    }
  }

  if (!mcpInput || typeof mcpInput !== 'object' || Array.isArray(mcpInput)) {
    return { success: false, statusCode: 400, error: 'Invalid input: expected an object' }
  }

  const normalizedInput = { ...mcpInput }
  const expectedBasePath = expectedServerUrl.pathname.replace(/\/+$/, '')
  let substitutedPath = pathTemplate
  const queryParams: Record<string, unknown> = {}
  const headers: Record<string, string> = {}
  let body: unknown = undefined

  for (const paramDef of parameters) {
    const paramName = paramDef.name
    const paramValue = normalizedInput[paramName]

    if (paramValue !== undefined) {
      if (paramDef.schema && !('$ref' in paramDef.schema)) {
        const parsed = openApiSchemaToZod(paramDef.schema).safeParse(paramValue)
        if (!parsed.success) {
          const issue = parsed.error.issues[0]?.message || 'invalid value'
          return {
            success: false,
            statusCode: 400,
            error: `Parameter '${paramName}': ${issue}`,
          }
        }
      }

      switch (paramDef.in) {
        case 'path': {
          const rawSegment = String(paramValue)
          if (!isValidPathParameter(rawSegment)) {
            return {
              success: false,
              statusCode: 400,
              error: `Invalid path parameter value for: ${paramName}`,
            }
          }
          substitutedPath = substitutedPath.replace(`{${paramName}}`, () =>
            encodeURIComponent(rawSegment),
          )
          break
        }
        case 'query':
          queryParams[paramName] = paramValue
          break
        case 'header': {
          const headerValue = String(paramValue)
          if (/[\r\n]/.test(headerValue)) {
            return {
              success: false,
              statusCode: 400,
              error: `Invalid header value for parameter: ${paramName}`,
            }
          }
          headers[paramName] = headerValue
          break
        }
        case 'cookie':
          console.error(`Cookie parameter '${paramName}' handling not implemented.`)
          break
      }
    } else if (paramDef.required) {
      return { success: false, statusCode: 400, error: `Missing required parameter: ${paramName}` }
    }
  }

  if (requestBody && normalizedInput.requestBody !== undefined) {
    const jsonSchema = requestBody.content?.['application/json']?.schema
    if (jsonSchema && !('$ref' in jsonSchema)) {
      const parsedBody = openApiSchemaToZod(jsonSchema).safeParse(normalizedInput.requestBody)
      if (!parsedBody.success) {
        const issue = parsedBody.error.issues[0]?.message || 'invalid request body'
        return {
          success: false,
          statusCode: 400,
          error: `Request body validation failed: ${issue}`,
        }
      }
    }
    body = normalizedInput.requestBody
    headers['Content-Type'] = 'application/json'
  } else if (requestBody?.required) {
    return { success: false, statusCode: 400, error: 'Missing required request body' }
  }

  if (substitutedPath !== pathTemplate && !isValidOpenApiPath(substitutedPath)) {
    return { success: false, statusCode: 400, error: 'Invalid substituted OpenAPI path' }
  }

  let finalUrl: URL
  try {
    if (expectedServerUrl.search || expectedServerUrl.hash) {
      finalUrl = new URL(expectedServerUrl.toString())
      finalUrl.pathname = `${expectedBasePath}${substitutedPath}`
    } else {
      finalUrl = new URL(`${serverUrl.replace(/\/+$/, '')}${substitutedPath}`)
    }
  } catch {
    return {
      success: false,
      statusCode: 400,
      error: 'Failed to construct a valid request URL',
    }
  }

  if (
    finalUrl.protocol !== expectedServerUrl.protocol ||
    finalUrl.origin !== expectedServerUrl.origin ||
    finalUrl.username !== expectedServerUrl.username ||
    finalUrl.password !== expectedServerUrl.password ||
    (expectedBasePath !== '' &&
      finalUrl.pathname !== expectedBasePath &&
      !finalUrl.pathname.startsWith(`${expectedBasePath}/`))
  ) {
    return {
      success: false,
      statusCode: 400,
      error: 'Resolved request URL origin or base path does not match configured serverUrl',
    }
  }

  const effectiveHeaders: Record<string, string> = {
    Accept: 'application/json',
    ...headers,
    ...(customHeaders ?? config.customHeaders),
  }

  const shouldDisableXMcp = disableXMcp ?? config.disableXMcp
  if (!shouldDisableXMcp) {
    effectiveHeaders['X-MCP'] = '1'
  }

  const requestState: OutboundRequestState = {
    headers: effectiveHeaders,
    queryParams,
  }

  try {
    const securityApplied = await applySecurity(requestState, securityRequirements, securitySchemes)
    if (!securityApplied && securityRequirements && securityRequirements.length > 0) {
      return {
        success: false,
        statusCode: 401,
        error: 'Required API security credentials are missing or invalid',
      }
    }
  } catch {
    return { success: false, statusCode: 401, error: 'Security setup failed' }
  }

  const requestUrl = new URL(finalUrl.toString())
  for (const [key, val] of Object.entries(requestState.queryParams)) {
    if (val === undefined || val === null) continue
    if (Array.isArray(val)) {
      for (const item of val) {
        requestUrl.searchParams.append(key, String(item))
      }
    } else {
      requestUrl.searchParams.append(key, String(val))
    }
  }

  if (requestUrl.username || requestUrl.password) {
    const hasAuthHeader = Object.keys(requestState.headers).some(
      (name) => name.toLowerCase() === 'authorization',
    )
    if (!hasAuthHeader) {
      const userPass = `${decodeURIComponent(requestUrl.username)}:${decodeURIComponent(requestUrl.password)}`
      requestState.headers['Authorization'] = `Basic ${Buffer.from(userPass).toString('base64')}`
    }
    requestUrl.username = ''
    requestUrl.password = ''
  }

  const timeoutMs = requestTimeoutMs ?? config.requestTimeoutMs

  console.error('Making HTTP request:', {
    method: method.toUpperCase(),
    origin: safeUrlForLogging(finalUrl.toString()),
    pathTemplate,
    queryParameterNames: Object.keys(requestState.queryParams),
    headerNames: Object.keys(requestState.headers),
    hasBody: body !== undefined,
  })

  try {
    const response = await globalThis.fetch(requestUrl.toString(), {
      method: method.toUpperCase(),
      headers: requestState.headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })

    const rawText = await response.text()
    const data = parseResponseData(rawText, response.headers.get('content-type'))

    if (response.status >= 200 && response.status < 300) {
      return {
        success: true,
        statusCode: response.status,
        data,
      }
    }

    return {
      success: false,
      statusCode: response.status,
      error: `API Error ${response.status}`,
      data,
    }
  } catch (error: any) {
    console.error('API call failed', {
      code: safeErrorCode(error?.cause?.code ?? error?.code),
    })

    if (isTimeoutError(error)) {
      return {
        success: false,
        statusCode: 504,
        error: `Target API timeout after ${timeoutMs}ms`,
      }
    }

    return {
      success: false,
      statusCode: 503,
      error: 'Network or request setup error',
    }
  }
}
