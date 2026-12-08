import { minimatch } from 'minimatch'
import type { ToolFilterConfig } from '../config'

// Compare structural characters without rewriting the path sent to the upstream.
// %25 can wrap a percent escape when a path parameter is serialized.
const dotSegment = /^(?:\.|%(?:25)*2e){1,2}$/i
const encodedSeparator = /%(?:25)*(?:2f|5c)/i

export function isValidOpenApiPath(path: string): boolean {
  return (
    path.startsWith('/') &&
    !path.startsWith('//') &&
    !/[\\\s\p{Cc}]/u.test(path) &&
    !path.split(/[/#?]|%(?:25)*(?:2f|5c)/i).some((segment) => dotSegment.test(segment))
  )
}

export function isValidPathParameter(value: string): boolean {
  return (
    value.length > 0 &&
    !/[\\/\r\n\0]/.test(value) &&
    !encodedSeparator.test(value) &&
    !dotSegment.test(value)
  )
}

/** Match the same launcher policy before registration and after parameter substitution. */
export function allowsLauncherRoute(
  filter: ToolFilterConfig,
  method: string,
  path: string,
): boolean {
  const isRouteRule = (pattern: string) => pattern.includes(':/')
  if (!filter.whitelist && !filter.blacklist.some(isRouteRule)) return true
  // Different upstream routers can interpret encoded separators, matrix parameters or
  // repeated slashes differently. A discovered spec cannot use these to select a route.
  if (!isValidOpenApiPath(path) || /[?#;]/.test(path) || path.includes('//')) return false
  let decoded: string
  let encoded: string
  try {
    // Decode once for matching. Reject encoded routing delimiters and nested escapes.
    if (/%(?:2f|5c|3f|23|3b|25)/i.test(path)) return false
    decoded = decodeURIComponent(path)
    encoded = encodeURI(decoded)
  } catch {
    return false
  }
  if (/[\p{Cc}]/u.test(decoded)) return false
  const methodPrefix = `${method.toUpperCase()}:`
  const routes = [methodPrefix + decoded, methodPrefix + encoded]
  const matches = (pattern: string) =>
    isRouteRule(pattern) &&
    routes.some((route) => minimatch(route, pattern, { nonegate: true, dot: true }))
  return !filter.blacklist.some(matches) && (!filter.whitelist || filter.whitelist.some(matches))
}
