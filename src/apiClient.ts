import type { ApiCallDetails, ApiClientResponse, ApiCredentials } from './types'
import { fetchWithNetworkPolicy, readBoundedResponseText } from './utils/httpClient'
import type { OpenAPIV3 } from 'openapi-types'
import { safeErrorCode, safeUrlForLogging } from './utils/logging'
import { allowsLauncherRoute, isValidOpenApiPath, isValidPathParameter } from './utils/openApiPath'
import { openApiSchemaToZod } from './utils/openApiZod'

interface OutboundRequestState {
  headers: Record<string, string>
  queryParams: URLSearchParams
}

function applySecurity(
  requestState: OutboundRequestState,
  securityRequirements: OpenAPIV3.SecurityRequirementObject[] | null,
  securitySchemes: Record<string, OpenAPIV3.SecuritySchemeObject> | undefined,
  credentials?: ApiCredentials,
): boolean {
  if (!securityRequirements || securityRequirements.length === 0) {
    return true
  }

  for (const requirement of securityRequirements) {
    const headers = { ...requestState.headers }
    const queryParams = new URLSearchParams(requestState.queryParams)
    const schemeNames = Object.keys(requirement)
    let allSchemesSatisfied = true

    for (const schemeName of schemeNames) {
      const scheme =
        securitySchemes && Object.prototype.hasOwnProperty.call(securitySchemes, schemeName)
          ? securitySchemes[schemeName]
          : undefined
      if (!scheme) {
        allSchemesSatisfied = false
        break
      }

      const named = credentials?.securityCredentials
      const configuredScheme = credentials?.securitySchemeName?.trim()
      const apiKeyFallback =
        configuredScheme && configuredScheme === schemeName ? credentials?.apiKey : undefined
      const credential =
        named && Object.prototype.hasOwnProperty.call(named, schemeName)
          ? named[schemeName]
          : apiKeyFallback
      if (typeof credential !== 'string' || !credential.trim()) {
        allSchemesSatisfied = false
        break
      }

      switch (scheme.type) {
        case 'apiKey':
          if (scheme.in === 'header') {
            headers[scheme.name] = credential
          } else if (scheme.in === 'query') {
            queryParams.set(scheme.name, credential)
          } else if (scheme.in === 'cookie') {
            const cookieValue = `${scheme.name}=${credential}`
            headers['Cookie'] = headers['Cookie']
              ? `${headers['Cookie']}; ${cookieValue}`
              : cookieValue
          } else {
            allSchemesSatisfied = false
          }
          break

        case 'http':
          if (scheme.scheme?.toLowerCase() === 'basic') {
            const encoded = credential.includes(':')
              ? Buffer.from(credential).toString('base64')
              : Buffer.from(`${credential}:`).toString('base64')
            headers['Authorization'] = `Basic ${encoded}`
          } else if (scheme.scheme?.toLowerCase() === 'bearer') {
            headers['Authorization'] = `Bearer ${credential}`
          } else {
            allSchemesSatisfied = false
          }
          break

        case 'oauth2':
        case 'openIdConnect':
          headers['Authorization'] = `Bearer ${credential}`
          break

        default:
          allSchemesSatisfied = false
      }

      if (!allSchemesSatisfied) break
    }

    if (allSchemesSatisfied) {
      requestState.headers = headers
      requestState.queryParams = queryParams
      return true
    }
  }

  return false
}

function appendQueryParameter(
  query: URLSearchParams,
  { name, style = 'form', explode = style === 'form' }: OpenAPIV3.ParameterObject,
  value: unknown,
): void {
  if (value === undefined || value === null) return
  if (typeof value !== 'object') {
    query.append(name, String(value))
    return
  }

  const entries = Object.entries(value)
  if (entries.some(([, item]) => item !== null && typeof item === 'object')) {
    throw new Error('Nested query values have no defined OpenAPI serialization')
  }
  const separator = style === 'spaceDelimited' ? ' ' : style === 'pipeDelimited' ? '|' : ','
  if (Array.isArray(value)) {
    if (explode) {
      for (const item of value) query.append(name, String(item))
    } else {
      query.append(name, value.join(separator))
    }
  } else if (style === 'deepObject' || explode) {
    for (const [key, item] of entries) {
      query.append(style === 'deepObject' ? `${name}[${key}]` : key, String(item))
    }
  } else {
    query.append(name, entries.flat().join(separator))
  }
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
    compiledParamSchemas,
    compiledBodySchema,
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
  const queryParams = new URLSearchParams()
  const headers: Record<string, string> = {}
  let body: unknown = undefined

  for (const paramDef of parameters) {
    const paramName = paramDef.name
    const paramValue = normalizedInput[paramName]

    if (paramValue !== undefined) {
      const location = paramDef.in || 'query'
      const validator =
        compiledParamSchemas?.[`${location}:${paramName}`] ??
        (paramDef.schema && !('$ref' in paramDef.schema)
          ? openApiSchemaToZod(paramDef.schema)
          : undefined)
      if (validator) {
        const parsed = validator.safeParse(paramValue)
        if (!parsed.success) {
          const issue = parsed.error.issues[0]?.message || 'invalid value'
          return {
            success: false,
            statusCode: 400,
            error: `Parameter '${paramName}': ${issue}`,
          }
        }
      }

      switch (location) {
        case 'path': {
          const rawSegment = String(paramValue)
          if (!isValidPathParameter(rawSegment)) {
            return {
              success: false,
              statusCode: 400,
              error: `Invalid path parameter value for: ${paramName}`,
            }
          }
          substitutedPath = substitutedPath
            .split(`{${paramName}}`)
            .join(encodeURIComponent(rawSegment))
          break
        }
        case 'query':
          try {
            appendQueryParameter(queryParams, paramDef, paramValue)
          } catch {
            return {
              success: false,
              statusCode: 400,
              error: `Unsupported nested query parameter: ${paramName}`,
            }
          }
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
        case 'cookie': {
          const cookieVal = String(paramValue)
          if (/[\r\n;]/.test(cookieVal)) {
            return {
              success: false,
              statusCode: 400,
              error: `Invalid cookie value for parameter: ${paramName}`,
            }
          }
          const cookiePair = `${paramName}=${cookieVal}`
          headers['Cookie'] = headers['Cookie'] ? `${headers['Cookie']}; ${cookiePair}` : cookiePair
          break
        }
      }
    } else if (paramDef.required) {
      return { success: false, statusCode: 400, error: `Missing required parameter: ${paramName}` }
    }
  }

  if (requestBody && normalizedInput.requestBody !== undefined) {
    const jsonSchema = requestBody.content?.['application/json']?.schema
    const bodyValidator =
      compiledBodySchema ??
      (jsonSchema && !('$ref' in jsonSchema) ? openApiSchemaToZod(jsonSchema) : undefined)
    if (bodyValidator) {
      const parsedBody = bodyValidator.safeParse(normalizedInput.requestBody)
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

  if (
    details.launcherFilter &&
    !allowsLauncherRoute(details.launcherFilter, method, finalUrl.pathname)
  ) {
    return {
      success: false,
      statusCode: 403,
      error: 'Request path is restricted by launcher policy',
    }
  }

  const effectiveHeaders: Record<string, string> = {
    Accept: 'application/json',
    ...headers,
    ...customHeaders,
  }

  if (!disableXMcp) {
    effectiveHeaders['X-MCP'] = '1'
  }

  const requestState: OutboundRequestState = {
    headers: effectiveHeaders,
    queryParams,
  }

  try {
    const securityApplied = applySecurity(
      requestState,
      securityRequirements,
      securitySchemes,
      !details.credentials?.origin || details.credentials.origin === finalUrl.origin
        ? details.credentials
        : undefined,
    )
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
  for (const [key, value] of requestState.queryParams) {
    requestUrl.searchParams.append(key, value)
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

  const timeoutMs = requestTimeoutMs ?? 30_000

  console.error('Making HTTP request:', {
    method: method.toUpperCase(),
    origin: safeUrlForLogging(finalUrl.origin),
    queryParameterNames: parameters
      .filter((param) => param.in === 'query' && normalizedInput[param.name] !== undefined)
      .map((param) => param.name),
    headerNames: Object.keys(requestState.headers),
    hasBody: body !== undefined,
  })

  try {
    const response = await fetchWithNetworkPolicy(
      requestUrl,
      {
        method: method.toUpperCase(),
        headers: requestState.headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      },
      details.publicOnly === true,
    )

    const rawText = await readBoundedResponseText(response, 4 * 1024 * 1024)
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
