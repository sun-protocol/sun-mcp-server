import fetch from 'node-fetch'
import { safeUrlForLogging } from './logging'

const DEFAULT_FETCH_TIMEOUT_MS = 10000
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 // 2MB
const MAX_REDIRECT_HOPS = 5
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308])

function isPrivateIpv4(ipv4: string): boolean {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ipv4)) {
    return false
  }
  const octets = ipv4.split('.').map((n) => Number(n))
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true
  }
  const [a, b] = octets
  if (a === 0) return true
  if (a === 10) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  return false
}

export function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::' ||
    host === '::1'
  ) {
    return true
  }

  if (isPrivateIpv4(host)) {
    return true
  }

  if (host.startsWith('::ffff:')) {
    const mapped = host.slice('::ffff:'.length)
    if (isPrivateIpv4(mapped)) {
      return true
    }
    const hexParts = mapped.split(':')
    if (hexParts.length === 2 && hexParts.every((part) => /^[0-9a-f]{1,4}$/.test(part))) {
      const hi = parseInt(hexParts[0], 16)
      const lo = parseInt(hexParts[1], 16)
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
      if (isPrivateIpv4(ipv4)) {
        return true
      }
    }
  }

  // Unique local (fc00::/7) and link-local (fe80::/10) IPv6 ranges
  if (/^f[cd][0-9a-f]{0,2}:/.test(host) || /^fe[89ab][0-9a-f]?:/.test(host)) {
    return true
  }

  return false
}

function validateRemoteUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`)
  }
  if (process.env.ALLOW_PRIVATE_URLS !== 'true' && isPrivateOrLocalHost(parsed.hostname)) {
    throw new Error(`Blocked private/local URL host: ${parsed.hostname}`)
  }
  return parsed
}

/**
 * Fetches content from an HTTP URL
 * @param url The URL to fetch content from
 * @returns The content as a string
 */
export async function fetchFromUrl(url: string): Promise<string> {
  let timeout: NodeJS.Timeout | undefined
  const safeUrl = safeUrlForLogging(url)
  try {
    let currentUrl = validateRemoteUrl(url).toString()

    const timeoutMs = Number(process.env.FETCH_TIMEOUT_MS || DEFAULT_FETCH_TIMEOUT_MS)
    const maxBytes = Number(process.env.FETCH_MAX_BYTES || DEFAULT_MAX_BYTES)
    const controller = new AbortController()
    timeout = setTimeout(() => controller.abort(), timeoutMs)

    console.error(`Fetching from URL: ${safeUrl}`)
    let response = await fetch(currentUrl, {
      signal: controller.signal,
      redirect: 'manual',
    })

    let hops = 0
    while (REDIRECT_STATUS_CODES.has(response.status)) {
      hops += 1
      if (hops > MAX_REDIRECT_HOPS) {
        throw new Error(`Too many HTTP redirects (max ${MAX_REDIRECT_HOPS})`)
      }
      const location = response.headers.get('location')
      if (!location) {
        throw new Error(`Redirect response ${response.status} missing Location header`)
      }
      const nextUrl = new URL(location, currentUrl).toString()
      currentUrl = validateRemoteUrl(nextUrl).toString()
      response = await fetch(currentUrl, {
        signal: controller.signal,
        redirect: 'manual',
      })
    }

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status} - ${response.statusText}`)
    }

    const content = await response.text()
    if (content.length > maxBytes) {
      throw new Error(`Response too large: ${content.length} bytes (max ${maxBytes})`)
    }
    console.error(`Successfully fetched ${content.length} bytes from ${safeUrl}`)
    return content
  } catch (error) {
    const errorName = error instanceof Error ? error.name : 'Error'
    console.error(`Error fetching from URL ${safeUrl}: ${errorName}`)
    throw new Error(`Remote fetch failed: ${errorName}`)
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}

/**
 * Checks if a string is an HTTP or HTTPS URL
 * @param urlOrPath String to check
 * @returns True if the string is an HTTP(S) URL, false otherwise
 */
export function isHttpUrl(urlOrPath: string): boolean {
  return urlOrPath.startsWith('http://') || urlOrPath.startsWith('https://')
}
