import SwaggerParser from '@apidevtools/swagger-parser'
import { applyBoundedOverlay, OverlayApplier } from './overlay-applier'
import fs from 'fs/promises'
import path from 'path'
import { fileURLToPath } from 'node:url'
import YAML from 'js-yaml'
import { config } from './config'
import {
  isHttpUrl,
  fetchFromUrl,
  getFetchLimits,
  type FetchFromUrlOptions,
  type FetchTransferBudget,
} from './utils/httpClient'
import type { SpecConfig } from './config'
import { safeUrlForLogging } from './utils/logging'
import { readProjectDocument } from './utils/projectDocument'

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

function parseDocumentContent(
  content: string,
  pathOrUrl: string,
  remoteReference = false,
): unknown {
  const isRemote = isHttpUrl(pathOrUrl)
  const ext = path.extname(isRemote ? new URL(pathOrUrl).pathname : pathOrUrl).toLowerCase()

  // Keep SwaggerParser's external text and binary examples opaque, and use its YAML schema for
  // references. Root specs and overlay files retain their original YAML syntax.
  if (remoteReference && /^\.(txt|htm|html|md|xml|js|min|map|css|scss|less|svg)$/.test(ext)) {
    return content
  }
  if (remoteReference && /^\.(jpeg|jpg|gif|png|bmp|ico)$/.test(ext)) {
    return Buffer.from(content, 'utf8')
  }
  const yamlOptions = remoteReference ? { schema: YAML.JSON_SCHEMA } : undefined
  if (ext === '.yaml' || ext === '.yml') {
    return YAML.load(content, yamlOptions)
  }
  if (ext === '.json') {
    return JSON.parse(content)
  }
  if (isRemote) {
    try {
      return JSON.parse(content)
    } catch {
      return YAML.load(content, yamlOptions)
    }
  }
  throw new Error(`Unsupported document file extension: ${ext || '(none)'}`)
}

function qualifyRemoteReferences(document: unknown, baseRemoteUrl: string): void {
  const stack: unknown[] = [document]
  const visited = new WeakSet<object>()

  while (stack.length > 0) {
    const current = stack.pop()
    if (!current || typeof current !== 'object' || ArrayBuffer.isView(current)) continue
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
      // Named anchors are left to SwaggerParser; they are not JSON Pointers.
      if (rawRef.startsWith('#') && rawRef !== '#' && !rawRef.startsWith('#/')) {
        record.$ref = rawRef
      } else if (record.$ref.length > 0) {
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
        // Bind the checked target to its source document before the parser merges any $ref siblings.
        record.$ref = resolved.href.replace(/\\/g, '%5C')
      }
    }

    for (const value of Object.values(record)) {
      stack.push(value)
    }
  }
}

// All project-selected specs share these limits. Explicitly trusted specs budget their remote reads individually.
const MAX_DOCUMENTS = 32
const DEFAULT_GRAPH_BYTES = 8 * 1024 * 1024
const MAX_CONCURRENT_READS = 4
const DEFAULT_GRAPH_DEADLINE_MS = 30_000

class DocumentBudget {
  private readonly controller = new AbortController()
  private readonly waiters: Array<() => void> = []
  private documents = 0
  private bytes = 0
  private active = 0
  private expiresAt = Infinity
  private deadline?: NodeJS.Timeout

  private readonly maxBytes: number
  private readonly timeoutMs: number

  constructor(options: FetchFromUrlOptions) {
    const limits = getFetchLimits(options)
    this.maxBytes = Math.max(DEFAULT_GRAPH_BYTES, limits.maxBytes)
    this.timeoutMs = Math.max(DEFAULT_GRAPH_DEADLINE_MS, limits.timeoutMs)
  }

  private abort(message: string): never {
    const error = new Error(message)
    this.controller.abort(error)
    throw error
  }

  check(): void {
    this.controller.signal.throwIfAborted()
    if (performance.now() >= this.expiresAt) this.abort('OpenAPI load deadline exceeded')
  }

  get hasDocuments(): boolean {
    return this.documents > 0
  }

  async read<T>(load: (transfer: FetchTransferBudget) => Promise<T>): Promise<T> {
    this.check()
    if (++this.documents > MAX_DOCUMENTS) this.abort('OpenAPI document limit exceeded')
    if (!this.deadline) {
      this.expiresAt = performance.now() + this.timeoutMs
      this.deadline = setTimeout(() => {
        this.controller.abort(new Error('OpenAPI load deadline exceeded'))
      }, this.timeoutMs).unref()
    }
    if (this.active >= MAX_CONCURRENT_READS) {
      await new Promise<void>((resume) => this.waiters.push(resume))
    } else {
      this.active++
    }
    const signal = this.controller.signal
    let onAbort: (() => void) | undefined
    try {
      this.check()
      // A filesystem syscall already in progress can outlive the deadline. Release the
      // caller immediately; the loader still owns and closes its descriptor on completion.
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason)
        signal.addEventListener('abort', onAbort, { once: true })
      })
      const loaded = load({
        signal,
        consumeBytes: (count) => {
          this.check()
          this.bytes += count
          if (this.bytes > this.maxBytes) this.abort('OpenAPI byte limit exceeded')
        },
      })
      return await Promise.race([aborted, loaded])
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort)
      const next = this.waiters.shift()
      if (next) next()
      else this.active--
    }
  }

  close(): void {
    clearTimeout(this.deadline)
    this.controller.abort()
  }
}

function fetchOptions(spec: SpecConfig): FetchFromUrlOptions {
  return {
    timeoutMs: spec.fetchTimeoutMs,
    maxBytes: spec.fetchMaxBytes,
    allowPrivateUrls: spec.allowPrivateUrls,
  }
}

export function createProjectDocumentBudget(spec: SpecConfig) {
  return new DocumentBudget(fetchOptions(spec))
}

function readRemote(url: string, spec: SpecConfig, budget: DocumentBudget) {
  return budget.read((transfer) => fetchFromUrl(url, fetchOptions(spec), transfer))
}

function readLocal(filePath: string, spec: SpecConfig, budget: DocumentBudget) {
  const { projectRoot } = spec
  if (!projectRoot) return fs.readFile(filePath)
  const { maxBytes } = getFetchLimits(fetchOptions(spec))
  return budget.read((transfer) => readProjectDocument(filePath, projectRoot, maxBytes, transfer))
}

async function loadSpec(spec: SpecConfig, budget: DocumentBudget): Promise<any> {
  const { specPath: filePath, projectRoot } = spec
  const safeFilePath = resourceForLogging(filePath)
  console.error(`Loading OpenAPI spec from: ${safeFilePath}`)
  try {
    const readRemoteDocument = async (url: string, isReference: boolean) => {
      const content = await readRemote(url, spec, budget)
      const parsed = parseDocumentContent(content, url, isReference)
      qualifyRemoteReferences(parsed, url)
      return parsed
    }
    const remoteRoot = isHttpUrl(filePath)
    const checked = new WeakMap<SwaggerParser.FileInfo, unknown>()
    const remoteParser = {
      order: 1,
      allowEmpty: true,
      canParse: (file: SwaggerParser.FileInfo) => checked.has(file),
      async parse(file: SwaggerParser.FileInfo) {
        // Unknown local extensions can cause SwaggerParser to try every parser.
        if (!checked.has(file)) throw new Error('Expected a checked remote document')
        return checked.get(file)
      },
    }
    const options: SwaggerParser.Options = {
      parse: { remote: remoteParser },
      resolve: {
        file: remoteRoot
          ? false
          : projectRoot
            ? {
                async read(file) {
                  const localPath = /^file:/i.test(file.url)
                    ? fileURLToPath(file.url)
                    : decodeURIComponent(file.url)
                  return readLocal(localPath, spec, budget)
                },
              }
            : undefined,
        http: {
          order: 1,
          canRead: (file) => isHttpUrl(file.url),
          async read(file) {
            checked.set(file, await readRemoteDocument(file.url, true))
            // The paired parser consumes the checked value, including scalar and aliased values.
            return ''
          },
        },
      },
    }
    let api
    if (remoteRoot) {
      const document = await readRemoteDocument(filePath, false)
      if (!document || typeof document !== 'object' || Array.isArray(document)) {
        throw new Error('Expected an OpenAPI document object')
      }
      api = await SwaggerParser.dereference(filePath, document as any, options)
    } else {
      api = await SwaggerParser.dereference(filePath, options)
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
  spec: SpecConfig,
  budget: DocumentBudget,
): Promise<any> {
  const safeFilePath = resourceForLogging(filePath)
  console.error(`Loading overlay file: ${safeFilePath}`)
  try {
    const content = isHttpUrl(filePath)
      ? await readRemote(filePath, spec, budget)
      : await readLocal(filePath, spec, budget)
    const overlay = parseDocumentContent(content.toString(), filePath)
    validateOverlay(overlay)
    return overlay
  } catch (err: any) {
    console.error(`Error loading overlay file ${safeFilePath}`)
    throw err
  }
}

export async function getProcessedOpenApi(
  specConfig?: SpecConfig,
  sharedBudget?: DocumentBudget,
): Promise<any> {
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
  const budget = sharedBudget ?? createProjectDocumentBudget(selectedSpec)
  let baseApi
  try {
    baseApi = await loadSpec(selectedSpec, budget)

    if (selectedSpec.overlayPaths.length > 0) {
      console.error(`Applying overlays...`)
      const overlayApplier = new OverlayApplier()
      let remainingOverlayMs = 5000
      for (const overlayPath of selectedSpec.overlayPaths) {
        const overlayJson = await loadOverlay(overlayPath, selectedSpec, budget)
        try {
          if (budget.hasDocuments) {
            const started = performance.now()
            if (remainingOverlayMs <= 0) throw new Error('OpenAPI overlay time limit exceeded')
            baseApi = await applyBoundedOverlay(baseApi, overlayJson, Math.ceil(remainingOverlayMs))
            remainingOverlayMs -= performance.now() - started
          } else {
            baseApi = overlayApplier.apply(baseApi, overlayJson)
          }
          console.error(`Applied overlay: ${resourceForLogging(overlayPath)}`)
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err)
          throw new Error(`Failed to apply overlay ${resourceForLogging(overlayPath)}: ${detail}`)
        }
      }
      console.error('Overlays applied successfully.')
    }

    budget.check()
  } catch (err) {
    // SwaggerParser wraps resolver errors. Preserve the graph limit that cancelled the load.
    budget.check()
    throw err
  } finally {
    if (!sharedBudget) budget.close()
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
