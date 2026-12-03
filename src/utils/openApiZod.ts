import type { OpenAPIV3 } from 'openapi-types'
import { z } from 'zod'

function isSchemaObject(
  value: OpenAPIV3.SchemaObject | OpenAPIV3.ReferenceObject | boolean | undefined,
): value is OpenAPIV3.SchemaObject {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && !('$ref' in value))
}

function extractExtensions(source: Record<string, unknown>): Record<string, unknown> {
  const extensions: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(source)) {
    if (key.startsWith('x-')) {
      extensions[key] = val
    }
  }
  return extensions
}

/**
 * Converts an OpenAPI v3 SchemaObject directly into a Zod v4 schema,
 * preserving constraints, enums, nested objects/arrays, and JSON Schema metadata.
 */
export function openApiSchemaToZod(
  openApiSchema?: OpenAPIV3.SchemaObject,
  extraMeta?: Record<string, unknown>,
): z.ZodTypeAny {
  if (!openApiSchema) {
    return extraMeta && Object.keys(extraMeta).length > 0 ? z.string().meta(extraMeta) : z.string()
  }

  const inferredType =
    openApiSchema.type ??
    (openApiSchema.properties ? 'object' : 'items' in openApiSchema ? 'array' : 'string')

  let zodSchema: z.ZodTypeAny

  switch (inferredType) {
    case 'integer':
    case 'number': {
      let num = inferredType === 'integer' ? z.number().int() : z.number()
      if (typeof openApiSchema.minimum === 'number') num = num.min(openApiSchema.minimum)
      if (typeof openApiSchema.maximum === 'number') num = num.max(openApiSchema.maximum)
      if (typeof openApiSchema.multipleOf === 'number')
        num = num.multipleOf(openApiSchema.multipleOf)
      zodSchema = num
      break
    }

    case 'boolean':
      zodSchema = z.boolean()
      break

    case 'array': {
      const rawItems = 'items' in openApiSchema ? openApiSchema.items : undefined
      const itemSchema = isSchemaObject(rawItems) ? openApiSchemaToZod(rawItems) : z.any()
      let arr = z.array(itemSchema)
      if (typeof openApiSchema.minItems === 'number') arr = arr.min(openApiSchema.minItems)
      if (typeof openApiSchema.maxItems === 'number') arr = arr.max(openApiSchema.maxItems)
      zodSchema = arr
      break
    }

    case 'object': {
      const shape: Record<string, z.ZodTypeAny> = {}
      const requiredSet = new Set(openApiSchema.required ?? [])
      if (openApiSchema.properties) {
        for (const [propName, rawProp] of Object.entries(openApiSchema.properties)) {
          if (!isSchemaObject(rawProp)) continue
          const propZod = openApiSchemaToZod(rawProp)
          shape[propName] = requiredSet.has(propName) ? propZod : propZod.optional()
        }
      }
      const obj = z.object(shape)
      zodSchema = openApiSchema.additionalProperties === false ? obj : obj.passthrough()
      break
    }

    case 'string':
    default: {
      if (
        Array.isArray(openApiSchema.enum) &&
        openApiSchema.enum.length > 0 &&
        openApiSchema.enum.every((item): item is string => typeof item === 'string')
      ) {
        zodSchema = z.enum(openApiSchema.enum as [string, ...string[]])
      } else {
        let str = z.string()
        if (typeof openApiSchema.minLength === 'number') str = str.min(openApiSchema.minLength)
        if (typeof openApiSchema.maxLength === 'number') str = str.max(openApiSchema.maxLength)
        if (openApiSchema.pattern) {
          try {
            str = str.regex(new RegExp(openApiSchema.pattern))
          } catch {
            // ignore invalid upstream regex pattern
          }
        }
        if (openApiSchema.format === 'email') {
          str = str.email()
        } else if (openApiSchema.format === 'date-time') {
          str = str.refine((val) => !Number.isNaN(Date.parse(val)), {
            message: 'must be a valid date-time string',
          })
        }
        zodSchema = str
      }
      break
    }
  }

  // Handle non-string enums
  if (
    Array.isArray(openApiSchema.enum) &&
    openApiSchema.enum.length > 0 &&
    !openApiSchema.enum.every((item) => typeof item === 'string')
  ) {
    const allowed = openApiSchema.enum
    zodSchema = zodSchema.refine((val) => allowed.includes(val), {
      message: `must be one of: ${allowed.join(', ')}`,
    })
  }

  if (openApiSchema.nullable === true) {
    zodSchema = zodSchema.nullable()
  }

  const meta: Record<string, unknown> = {
    ...extractExtensions(openApiSchema as Record<string, unknown>),
    ...(openApiSchema.format ? { format: openApiSchema.format } : {}),
    ...(openApiSchema.default !== undefined ? { default: openApiSchema.default } : {}),
    ...(openApiSchema.example !== undefined ? { example: openApiSchema.example } : {}),
    ...(Array.isArray(openApiSchema.enum) &&
    openApiSchema.enum.length > 0 &&
    !openApiSchema.enum.every((item) => typeof item === 'string')
      ? { enum: openApiSchema.enum }
      : {}),
    ...extraMeta,
  }

  if (openApiSchema.description) {
    zodSchema = zodSchema.describe(openApiSchema.description)
  }
  if (Object.keys(meta).length > 0) {
    zodSchema = zodSchema.meta(meta)
  }

  return zodSchema
}
