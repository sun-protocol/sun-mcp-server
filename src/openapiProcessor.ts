import SwaggerParser from '@apidevtools/swagger-parser'
import { OverlayApplier } from './overlay-applier'
import fs from 'fs/promises'
import path from 'path'
import { fileURLToPath } from 'node:url'
import YAML from 'js-yaml'
import { config } from './config'
import { isHttpUrl, fetchFromUrl, type FetchFromUrlOptions } from './utils/httpClient'
import type { SpecConfig } from './config'
import { safeUrlForLogging } from './utils/logging'

const resourceForLogging = (resource: string): string =>
  isHttpUrl(resource) ? safeUrlForLogging(resource) : resource

function validateOpenApiSpec(api: any): void {
  if (!api) {
    throw new Error('OpenAPI specification is null or undefined')
  }
  if (!api.openapi) {
    throw new Error(
      "Missing OpenAPI version identifier. This doesn't appear to be a valid OpenAPI spec.",
    )
  }
  if (!api.info) {
    throw new Error('Missing info section in OpenAPI spec')
  }
  if (!api.paths || Object.keys(api.paths).length === 0) {
    throw new Error('No paths defined in OpenAPI spec. There are no operations to expose as tools.')
  }

  let hasValidOperation = false
  const httpMethods = ['get', 'post', 'put', 'delete', 'patch', 'options', 'head', 'trace']

  for (const pathItem of Object.values(api.paths) as any[]) {
    if (!pathItem) continue
    for (const key of Object.keys(pathItem)) {
      if (httpMethods.includes(key.toLowerCase()) && pathItem[key]) {
        hasValidOperation = true
      }
    }
  }

  if (!hasValidOperation) {
    throw new Error('No valid operations found in any path. Cannot create tools.')
  }

  console.error('OpenAPI specification validation passed')
}

function parseDocumentContent(content: string, pathOrUrl: string): unknown {
  const isRemote = isHttpUrl(pathOrUrl)
  const ext = path.extname(isRemote ? new URL(pathOrUrl).pathname : pathOrUrl).toLowerCase()

  if (ext === '.yaml' || ext === '.yml') {
    return YAML.load(content)
  }
  if (ext === '.json') {
    return JSON.parse(content)
  }
  if (isRemote) {
    try {
      return JSON.parse(content)
    } catch {
      return YAML.load(content)
    }
  }
  throw new Error(`Unsupported document file extension: ${ext || '(none)'}`)
}

function assertOnlyHttpRefsInRemoteDocument(document: unknown, baseRemoteUrl: string): void {
  const stack: unknown[] = [document]
  const visited = new WeakSet<object>()

  while (stack.length > 0) {
    const current = stack.pop()
    if (!current || typeof current !== 'object') continue
    if (visited.has(current)) continue
    visited.add(current)

    if (Array.isArray(current)) {
      for (const item of current) {
        stack.push(item)
      }
      continue
    }

    const record = current as Record<string, unknown>
    if (typeof record.$ref === 'string') {
      const rawRef = record.$ref.trim()
      if (rawRef && !rawRef.startsWith('#')) {
        if (/^[a-zA-Z]:[\\/]/.test(rawRef) || rawRef.startsWith('\\\\')) {
          throw new Error(`Blocked local path $ref in remote OpenAPI document: ${rawRef}`)
        }
        let resolved: URL
        try {
          resolved = new URL(rawRef, baseRemoteUrl)
        } catch {
          throw new Error(`Invalid $ref URL in remote OpenAPI document: ${rawRef}`)
        }
        if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
          throw new Error(
            `Blocked non-HTTP(S) $ref protocol "${resolved.protocol}" in remote OpenAPI document.`,
          )
        }
      }
    }

    for (const value of Object.values(record)) {
      stack.push(value)
    }
  }
}

function createSafeRemoteHttpResolver(
  fetchOptions: FetchFromUrlOptions,
): SwaggerParser.HTTPResolverOptions {
  return {
    order: 1,
    canRead: (file: SwaggerParser.FileInfo) => isHttpUrl(file.url),
    read: async (file: SwaggerParser.FileInfo) => {
      const content = await fetchFromUrl(file.url, fetchOptions)
      const parsed = parseDocumentContent(content, file.url)
      assertOnlyHttpRefsInRemoteDocument(parsed, file.url)
      return Buffer.from(content, 'utf8')
    },
  }
}

async function resolveProjectFile(filePath: string, projectRoot: string): Promise<string> {
  const realPath = await fs.realpath(filePath)
  const relative = path.relative(projectRoot, realPath)
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('Local OpenAPI files must stay within the project directory.')
  }
  return realPath
}

async function loadSpec(
  filePath: string,
  fetchOptions: FetchFromUrlOptions,
  projectRoot?: string,
): Promise<any> {
  const safeFilePath = resourceForLogging(filePath)
  console.error(`Loading OpenAPI spec from: ${safeFilePath}`)
  try {
    let api
    const remoteHttpResolver = createSafeRemoteHttpResolver(fetchOptions)

    if (isHttpUrl(filePath)) {
      console.error(`Detected HTTP URL for spec: ${safeFilePath}`)
      const content = await fetchFromUrl(filePath, fetchOptions)
      api = parseDocumentContent(content, filePath)
      assertOnlyHttpRefsInRemoteDocument(api, filePath)

      api = await SwaggerParser.dereference(filePath, api as any, {
        resolve: {
          file: false,
          http: remoteHttpResolver,
        },
      })
    } else {
      api = await SwaggerParser.dereference(filePath, {
        resolve: {
          // The parser uses this reader for both the root document and nested local references.
          file: projectRoot
            ? {
                async read(file) {
                  const localPath = /^file:/i.test(file.url)
                    ? fileURLToPath(file.url)
                    : decodeURIComponent(file.url)
                  return fs.readFile(await resolveProjectFile(localPath, projectRoot))
                },
              }
            : undefined,
          http: remoteHttpResolver,
        },
      })
    }

    validateOpenApiSpec(api)
    console.error(
      `Successfully loaded and dereferenced spec: ${api.info.title} v${api.info.version}`,
    )
    return api
  } catch (err: any) {
    console.error(`Error loading/parsing OpenAPI spec: ${safeFilePath}`)
    throw err
  }
}

function validateOverlay(overlay: any): boolean {
  if (!overlay || typeof overlay !== 'object') {
    throw new Error('Overlay is null or undefined')
  }
  if (typeof overlay.overlay !== 'string' || !overlay.overlay.trim()) {
    throw new Error('Overlay version must be a non-empty string (e.g., "1.0.0")')
  }
  if (!overlay.info || typeof overlay.info !== 'object') {
    throw new Error('Formal overlay is missing info object')
  }
  if (!overlay.info.title || !overlay.info.version) {
    throw new Error('Overlay info must contain title and version')
  }
  if (!overlay.actions || !Array.isArray(overlay.actions)) {
    throw new Error('Formal overlay must have an actions array')
  }

  for (const action of overlay.actions) {
    if (!action || typeof action !== 'object' || !action.target) {
      throw new Error('Each action must have a target JSONPath')
    }
    if (action.remove === undefined && action.update === undefined) {
      throw new Error('Each action must have either update or remove property')
    }
    if (action.remove !== undefined && typeof action.remove !== 'boolean') {
      throw new Error('Action remove property must be a boolean')
    }
  }

  return true
}

async function loadOverlay(
  filePath: string,
  fetchOptions: FetchFromUrlOptions,
  projectRoot?: string,
): Promise<any> {
  const safeFilePath = resourceForLogging(filePath)
  console.error(`Loading overlay file: ${safeFilePath}`)
  try {
    const content = isHttpUrl(filePath)
      ? await fetchFromUrl(filePath, fetchOptions)
      : await fs.readFile(
          projectRoot ? await resolveProjectFile(filePath, projectRoot) : filePath,
          'utf-8',
        )
    const overlay = parseDocumentContent(content, filePath)
    validateOverlay(overlay)
    return overlay
  } catch (err: any) {
    console.error(`Error loading overlay file ${safeFilePath}`)
    throw err
  }
}

export async function getProcessedOpenApi(specConfig?: SpecConfig): Promise<any> {
  const selectedSpec: SpecConfig = specConfig ??
    config.specConfigs?.[0] ?? {
      specPath: config.specPath,
      overlayPaths: config.overlayPaths || [],
      targetApiBaseUrl: config.targetApiBaseUrl || undefined,
      requestTimeoutMs: config.requestTimeoutMs,
      customHeaders: config.customHeaders || {},
      disableXMcp: config.disableXMcp ?? false,
      filter: config.filter || { whitelist: null, blacklist: [] },
    }
  const fetchOptions: FetchFromUrlOptions = {
    timeoutMs: selectedSpec.fetchTimeoutMs,
    maxBytes: selectedSpec.fetchMaxBytes,
    allowPrivateUrls: selectedSpec.allowPrivateUrls,
  }
  let baseApi = await loadSpec(selectedSpec.specPath, fetchOptions, selectedSpec.projectRoot)

  if (selectedSpec.overlayPaths.length > 0) {
    console.error(`Applying overlays...`)
    const overlayApplier = new OverlayApplier()
    for (const overlayPath of selectedSpec.overlayPaths) {
      const overlayJson = await loadOverlay(overlayPath, fetchOptions, selectedSpec.projectRoot)
      try {
        baseApi = overlayApplier.apply(baseApi, overlayJson)
        console.error(`Applied overlay: ${resourceForLogging(overlayPath)}`)
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        throw new Error(`Failed to apply overlay ${resourceForLogging(overlayPath)}: ${detail}`)
      }
    }
    console.error('Overlays applied successfully.')
  }

  if (!selectedSpec.targetApiBaseUrl && (!baseApi.servers || baseApi.servers.length === 0)) {
    console.error(
      'Warning: No targetApiBaseUrl configured and OpenAPI spec has no servers defined.',
    )
    throw new Error(
      'Cannot determine target API URL. Either configure targetApiBaseUrl or ensure OpenAPI spec includes servers.',
    )
  } else if (!selectedSpec.targetApiBaseUrl) {
    console.error(
      `Using server URL from OpenAPI spec: ${safeUrlForLogging(baseApi.servers[0].url)}`,
    )
  }

  return baseApi
}
