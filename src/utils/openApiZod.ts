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

function buildUnionSchema(variants: z.ZodTypeAny[], requireSingleMatch: boolean): z.ZodTypeAny {
  if (variants.length === 0) return z.any()
  if (variants.length === 1) return variants[0]

  return requireSingleMatch ? z.xor(variants) : z.union(variants)
}

function stripMetadataKeys(source: Record<string, unknown>): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    if (
      key === 'description' ||
      key === 'default' ||
      key === 'example' ||
      key === 'nullable' ||
      key.startsWith('x-')
    ) {
      continue
    }
    cleaned[key] = value
  }
  return cleaned
}

function compileComposition(schema: OpenAPIV3.SchemaObject): z.ZodTypeAny {
  const { allOf, oneOf, anyOf, enum: allowed, ...rawSiblings } = schema
  const siblings = stripMetadataKeys(rawSiblings as Record<string, unknown>)
  const compile = (variants?: (OpenAPIV3.SchemaObject | OpenAPIV3.ReferenceObject)[]) =>
    (variants ?? []).filter(isSchemaObject).map((item) => openApiSchemaToZod(item))

  const parts = compile(allOf)
  if (oneOf?.length) parts.push(buildUnionSchema(compile(oneOf), true))
  if (anyOf?.length) parts.push(buildUnionSchema(compile(anyOf), false))

  if (allowed) {
    parts.push(openApiSchemaToZod({ enum: allowed }))
  }

  const hasObjectSiblings =
    'properties' in siblings ||
    'required' in siblings ||
    'additionalProperties' in siblings ||
    'minProperties' in siblings ||
    'maxProperties' in siblings
  const hasArraySiblings =
    'items' in siblings ||
    'minItems' in siblings ||
    'maxItems' in siblings ||
    'uniqueItems' in siblings
  const hasNumberSiblings =
    'minimum' in siblings ||
    'maximum' in siblings ||
    'exclusiveMinimum' in siblings ||
    'exclusiveMaximum' in siblings ||
    'multipleOf' in siblings
  const hasStringSiblings =
    'minLength' in siblings ||
    'maxLength' in siblings ||
    'pattern' in siblings ||
    'format' in siblings

  if (siblings.type) {
    parts.push(openApiSchemaToZod(siblings as OpenAPIV3.SchemaObject))
  } else if (hasObjectSiblings && !hasArraySiblings && !hasNumberSiblings && !hasStringSiblings) {
    parts.push(openApiSchemaToZod({ ...siblings, type: 'object' } as OpenAPIV3.SchemaObject))
  } else if (hasArraySiblings && !hasObjectSiblings && !hasNumberSiblings && !hasStringSiblings) {
    parts.push(openApiSchemaToZod({ ...siblings, type: 'array' } as OpenAPIV3.SchemaObject))
  } else if (hasObjectSiblings || hasArraySiblings || hasNumberSiblings || hasStringSiblings) {
    const numValidator = hasNumberSiblings
      ? openApiSchemaToZod({ ...siblings, type: 'number' } as OpenAPIV3.SchemaObject)
      : undefined
    const strValidator = hasStringSiblings
      ? openApiSchemaToZod({ ...siblings, type: 'string' } as OpenAPIV3.SchemaObject)
      : undefined
    const arrValidator = hasArraySiblings
      ? openApiSchemaToZod({ ...siblings, type: 'array' } as OpenAPIV3.SchemaObject)
      : undefined
    const objValidator = hasObjectSiblings
      ? openApiSchemaToZod({ ...siblings, type: 'object' } as OpenAPIV3.SchemaObject)
      : undefined

    const base: z.ZodType = parts.length
      ? (parts.reduce((left, right) => z.intersection(left, right)) as z.ZodType)
      : z.any()
    return base.refine(
      (val: unknown) => {
        if (typeof val === 'number' && numValidator) return numValidator.safeParse(val).success
        if (typeof val === 'string' && strValidator) return strValidator.safeParse(val).success
        if (Array.isArray(val) && arrValidator) return arrValidator.safeParse(val).success
        if (val !== null && typeof val === 'object' && !Array.isArray(val) && objValidator) {
          return objValidator.safeParse(val).success
        }
        return true
      },
      { message: 'failed sibling schema constraints' },
    )
  }

  return parts.length ? parts.reduce((left, right) => z.intersection(left, right)) : z.any()
}

/**
 * Converts an OpenAPI v3 SchemaObject directly into a Zod v4 schema,
 * preserving constraints, enums, composite schemas, nested objects/arrays, and JSON Schema metadata.
 */
export function openApiSchemaToZod(
  openApiSchema?: OpenAPIV3.SchemaObject,
  extraMeta?: Record<string, unknown>,
): z.ZodTypeAny {
  if (!openApiSchema) {
    return extraMeta && Object.keys(extraMeta).length > 0 ? z.string().meta(extraMeta) : z.string()
  }

  const hasRawEnum = Array.isArray(openApiSchema.enum) && openApiSchema.enum.length > 0
  const enumIncludesNull = hasRawEnum && openApiSchema.enum!.includes(null)
  const nonNullEnum = hasRawEnum ? openApiSchema.enum!.filter((item) => item !== null) : []
  const isPureStringEnum =
    nonNullEnum.length > 0 && nonNullEnum.every((item): item is string => typeof item === 'string')

  let zodSchema: z.ZodTypeAny
  let enumHandledDirectly = false

  if (openApiSchema.allOf?.length || openApiSchema.oneOf?.length || openApiSchema.anyOf?.length) {
    zodSchema = compileComposition(openApiSchema)
    enumHandledDirectly = true
  } else if (!openApiSchema.type && hasRawEnum && !isPureStringEnum) {
    enumHandledDirectly = true
    if (nonNullEnum.length === 0) {
      zodSchema = z.null()
    } else if (
      nonNullEnum.every(
        (item): item is string | number | boolean =>
          typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean',
      )
    ) {
      const literals = nonNullEnum.map((item) => z.literal(item))
      zodSchema = buildUnionSchema(literals, false)
    } else {
      zodSchema = z.any().refine((val) => nonNullEnum.includes(val), {
        message: `must be one of: ${nonNullEnum.join(', ')}`,
      })
    }
  } else {
    const inferredType =
      openApiSchema.type ??
      (openApiSchema.properties ? 'object' : 'items' in openApiSchema ? 'array' : 'string')

    switch (inferredType) {
      case 'integer':
      case 'number': {
        let num = inferredType === 'integer' ? z.number().int() : z.number()
        const rawExMin = (openApiSchema as Record<string, unknown>).exclusiveMinimum
        const rawExMax = (openApiSchema as Record<string, unknown>).exclusiveMaximum
        if (typeof rawExMin === 'number') num = num.gt(rawExMin)
        if (typeof openApiSchema.minimum === 'number') {
          num = rawExMin === true ? num.gt(openApiSchema.minimum) : num.min(openApiSchema.minimum)
        }
        if (typeof rawExMax === 'number') num = num.lt(rawExMax)
        if (typeof openApiSchema.maximum === 'number') {
          num = rawExMax === true ? num.lt(openApiSchema.maximum) : num.max(openApiSchema.maximum)
        }
        if (typeof openApiSchema.multipleOf === 'number') {
          num = num.multipleOf(openApiSchema.multipleOf)
        }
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
        zodSchema = openApiSchema.uniqueItems
          ? arr.refine(
              (items) => new Set(items.map((item) => JSON.stringify(item))).size === items.length,
              { message: 'array items must be unique' },
            )
          : arr
        break
      }

      case 'object': {
        const shape: Record<string, z.ZodTypeAny> = Object.create(null)
        const requiredSet = new Set(openApiSchema.required ?? [])
        if (openApiSchema.properties) {
          for (const [propName, rawProp] of Object.entries(openApiSchema.properties)) {
            if (!isSchemaObject(rawProp)) continue
            const propZod = openApiSchemaToZod(rawProp)
            shape[propName] = requiredSet.has(propName) ? propZod : propZod.optional()
          }
        }
        const additional = openApiSchema.additionalProperties
        for (const name of requiredSet) {
          if (name in shape) continue
          shape[name] =
            additional === false
              ? z.never()
              : isSchemaObject(additional)
                ? openApiSchemaToZod(additional)
                : z.unknown().nonoptional()
        }
        const obj = z.object(shape)
        const objectSchema =
          additional === false
            ? obj.strict()
            : isSchemaObject(additional)
              ? obj.catchall(openApiSchemaToZod(additional))
              : obj.passthrough()
        zodSchema = objectSchema
        if (
          openApiSchema.minProperties !== undefined ||
          openApiSchema.maxProperties !== undefined
        ) {
          zodSchema = objectSchema.refine(
            (value) => {
              const count = Object.keys(value).length
              return (
                count >= (openApiSchema.minProperties ?? 0) &&
                count <= (openApiSchema.maxProperties ?? Infinity)
              )
            },
            { message: 'invalid number of object properties' },
          )
        }
        break
      }

      case 'string':
      default: {
        if (isPureStringEnum) {
          enumHandledDirectly = true
          zodSchema = z.enum(nonNullEnum as [string, ...string[]])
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
  }

  if (hasRawEnum && !enumHandledDirectly && nonNullEnum.length > 0) {
    zodSchema = zodSchema.refine((val) => nonNullEnum.includes(val), {
      message: `must be one of: ${nonNullEnum.join(', ')}`,
    })
  }

  if (openApiSchema.nullable === true || enumIncludesNull) {
    zodSchema = zodSchema.nullable()
  }

  const meta: Record<string, unknown> = {
    ...extractExtensions(openApiSchema as Record<string, unknown>),
    ...(openApiSchema.format ? { format: openApiSchema.format } : {}),
    ...(openApiSchema.default !== undefined ? { default: openApiSchema.default } : {}),
    ...(openApiSchema.example !== undefined ? { example: openApiSchema.example } : {}),
    ...(hasRawEnum && !isPureStringEnum ? { enum: openApiSchema.enum } : {}),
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
