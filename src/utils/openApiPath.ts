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
