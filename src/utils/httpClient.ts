import dns from 'node:dns'
import { BlockList, isIP } from 'node:net'
import { Agent } from 'undici'
import { sanitizeErrorText, safeUrlForLogging } from './logging'

export const DEFAULT_FETCH_TIMEOUT_MS = 10000
export const DEFAULT_FETCH_MAX_BYTES = 2 * 1024 * 1024 // 2MB
const MAX_REDIRECT_HOPS = 5
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308])

const nonPublic = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  nonPublic.addSubnet(address, prefix, 'ipv4')
}

const globalUnicastV6 = new BlockList()
globalUnicastV6.addSubnet('2000::', 3, 'ipv6')
for (const [address, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const) {
  nonPublic.addSubnet(address, prefix, 'ipv6')
}

export function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
  if (!host || host === 'localhost' || host.endsWith('.localhost')) return true
  const family = isIP(host)
  if (family === 4) return nonPublic.check(host, 'ipv4')
  if (family === 6) return !globalUnicastV6.check(host, 'ipv6') || nonPublic.check(host, 'ipv6')
  return false
}

function parsePositiveEnvInt(raw: string | undefined, fallback: number): number {
  if (!raw || !/^\d+$/.test(raw.trim())) return fallback
  const parsed = Number(raw.trim())
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback
}

// net.connect receives these exact answers, including during dual-stack fallback.
// Keeping the hostname in the URL preserves Host, TLS SNI and certificate validation.
const publicAgent = new Agent({
  connect: {
    lookup(hostname, options, callback) {
      dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
        if (error) return callback(error, [])
        if (
          !addresses.length ||
          addresses.some(
            ({ address, family }) => isIP(address) !== family || isPrivateOrLocalHost(address),
          )
        ) {
          return callback(new Error('Blocked non-public DNS result'), [])
        }
        if (options.all) return callback(null, addresses)
        callback(null, addresses[0].address, addresses[0].family)
      })
    },
  },
})

export function fetchWithNetworkPolicy(
  url: URL,
  init: RequestInit & { redirect: 'error' | 'manual' },
  publicOnly: boolean,
): Promise<Response> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${url.protocol}`)
  }
  if (publicOnly && isPrivateOrLocalHost(url.hostname)) {
    throw new Error(`Blocked private/local URL host: ${url.hostname}`)
  }
  const options = publicOnly ? { ...init, dispatcher: publicAgent } : init
  return globalThis.fetch(url.href, options)
}

/** Counts bytes from fetch's decoded body stream, independent of Content-Length and UTF-16 length. */
export async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  consumeBytes?: (count: number) => void,
): Promise<string> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error('Invalid response byte limit')
  }
  if (!response.body) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return text + decoder.decode()
      bytes += value.byteLength
      consumeBytes?.(value.byteLength)
      if (bytes > maxBytes) {
        throw new Error(`Response exceeds ${maxBytes} bytes`)
      }
      text += decoder.decode(value, { stream: true })
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    throw error
  } finally {
    reader.releaseLock()
  }
}

export interface FetchFromUrlOptions {
  timeoutMs?: number
  maxBytes?: number
  allowPrivateUrls?: boolean
}

export function getFetchLimits(options?: FetchFromUrlOptions) {
  const timeoutMs =
    options?.timeoutMs ??
    parsePositiveEnvInt(process.env.FETCH_TIMEOUT_MS, DEFAULT_FETCH_TIMEOUT_MS)
  const maxBytes =
    options?.maxBytes ?? parsePositiveEnvInt(process.env.FETCH_MAX_BYTES, DEFAULT_FETCH_MAX_BYTES)
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 0x7fffffff) {
    throw new Error('Invalid remote fetch timeout')
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new Error('Invalid response byte limit')
  return { timeoutMs, maxBytes }
}

export interface FetchTransferBudget {
  signal: AbortSignal
  consumeBytes: (count: number) => void
}

/**
 * Fetches content from an HTTP URL using Node's built-in fetch.
 */
export async function fetchFromUrl(
  url: string,
  options?: FetchFromUrlOptions,
  transfer?: FetchTransferBudget,
): Promise<string> {
  let timeout: NodeJS.Timeout | undefined
  const safeUrl = safeUrlForLogging(url)
  try {
    const allowPrivate = options?.allowPrivateUrls ?? process.env.ALLOW_PRIVATE_URLS === 'true'
    let currentUrl = new URL(url)

    const { timeoutMs, maxBytes } = getFetchLimits(options)
    let activeRequest: AbortController
    timeout = setTimeout(() => activeRequest.abort(), timeoutMs)

    console.error(`Fetching from URL: ${safeUrl}`)
    for (let hops = 0; ; hops++) {
      activeRequest = new AbortController()
      let response: Response | undefined
      let bodyConsumed = false
      try {
        const signal = transfer
          ? AbortSignal.any([activeRequest.signal, transfer.signal])
          : activeRequest.signal
        signal.throwIfAborted()
        response = await fetchWithNetworkPolicy(
          currentUrl,
          { signal, redirect: 'manual' },
          !allowPrivate,
        )
        if (REDIRECT_STATUS_CODES.has(response.status)) {
          if (hops >= MAX_REDIRECT_HOPS) {
            throw new Error(`Too many HTTP redirects (max ${MAX_REDIRECT_HOPS})`)
          }
          const location = response.headers.get('location')
          if (!location) {
            throw new Error(`Redirect response ${response.status} missing Location header`)
          }
          currentUrl = new URL(location, currentUrl)
          continue
        }
        if (!response.ok) {
          throw new Error(`HTTP error! status: ${response.status} - ${response.statusText}`)
        }

        const content = await readBoundedResponseText(response, maxBytes, transfer?.consumeBytes)
        bodyConsumed = true
        console.error(`Successfully fetched document from ${safeUrl}`)
        return content
      } finally {
        activeRequest.abort()
        if (!bodyConsumed && response?.body) {
          await response.body.cancel().catch(() => undefined)
        }
      }
    }
  } catch (error) {
    const reason = sanitizeErrorText(
      error instanceof Error ? error.message || error.name : String(error),
    )
    console.error(`Error fetching from URL ${safeUrl}: ${reason}`)
    throw new Error(`Remote fetch failed: ${reason}`)
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}

export function isHttpUrl(urlOrPath: string): boolean {
  return /^https?:\/\//i.test(urlOrPath)
}
