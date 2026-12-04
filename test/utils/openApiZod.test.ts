import { z } from 'zod'
import { openApiSchemaToZod } from '../../src/utils/openApiZod'

describe('openApiSchemaToZod', () => {
  it('validates typeless numeric and nullable enums without deadlocking on string type', () => {
    const numEnum = openApiSchemaToZod({ enum: [1, 2, 3] } as any)
    expect(numEnum.safeParse(2).success).toBe(true)
    expect(numEnum.safeParse('2').success).toBe(false)
    expect(numEnum.safeParse(4).success).toBe(false)

    const nullableStringEnum = openApiSchemaToZod({
      type: 'string',
      nullable: true,
      enum: ['V2', 'V3', null],
    } as any)
    expect(nullableStringEnum.safeParse('V2').success).toBe(true)
    expect(nullableStringEnum.safeParse(null).success).toBe(true)
    expect(nullableStringEnum.safeParse('V4').success).toBe(false)
  })

  it('supports allOf, anyOf, and exclusive oneOf schemas and converts cleanly to JSON Schema', () => {
    const allOfSchema = openApiSchemaToZod({
      allOf: [
        { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
        { type: 'object', required: ['count'], properties: { count: { type: 'integer' } } },
      ],
    } as any)
    expect(allOfSchema.safeParse({ id: 'abc', count: 3 }).success).toBe(true)
    expect(allOfSchema.safeParse({ id: 'abc' }).success).toBe(false)

    const oneOfSchema = openApiSchemaToZod({
      oneOf: [
        { type: 'number', multipleOf: 2 },
        { type: 'number', multipleOf: 3 },
      ],
    } as any)
    expect(oneOfSchema.safeParse(4).success).toBe(true)
    expect(oneOfSchema.safeParse(9).success).toBe(true)
    expect(oneOfSchema.safeParse(6).success).toBe(false)

    const anyOfSchema = openApiSchemaToZod({
      anyOf: [{ type: 'string' }, { type: 'integer' }],
    } as any)
    expect(anyOfSchema.safeParse('ok').success).toBe(true)
    expect(anyOfSchema.safeParse(10).success).toBe(true)
    expect(anyOfSchema.safeParse(false).success).toBe(false)

    expect(() =>
      z.toJSONSchema(z.object({ allOfSchema, oneOfSchema, anyOfSchema }), {
        target: 'draft-7',
        unrepresentable: 'any',
      }),
    ).not.toThrow()
  })

  it('enforces OpenAPI 3.0 boolean and 3.1 numeric exclusiveMinimum/exclusiveMaximum', () => {
    const oas30 = openApiSchemaToZod({
      type: 'number',
      minimum: 0,
      exclusiveMinimum: true,
      maximum: 1,
      exclusiveMaximum: true,
    } as any)
    expect(oas30.safeParse(0).success).toBe(false)
    expect(oas30.safeParse(1).success).toBe(false)
    expect(oas30.safeParse(0.5).success).toBe(true)

    const oas31 = openApiSchemaToZod({
      type: 'number',
      exclusiveMinimum: 10,
      exclusiveMaximum: 20,
    } as any)
    expect(oas31.safeParse(10).success).toBe(false)
    expect(oas31.safeParse(20).success).toBe(false)
    expect(oas31.safeParse(15).success).toBe(true)
  })
})

describe.each(['oneOf', 'anyOf', 'allOf'])('%s sibling constraints', (keyword) => {
  it.each([
    [{ required: ['id'] }, { type: 'object' }, {}, { id: 'ok' }],
    [{ minItems: 1 }, { type: 'array', items: { type: 'number' } }, [], [1]],
  ] as const)(
    'preserves other value types with sibling constraints %j',
    (siblings, branch, bad, good) => {
      const schema = openApiSchemaToZod({
        [keyword]: [{ anyOf: [{ type: 'string' }, branch] }],
        ...siblings,
      } as Parameters<typeof openApiSchemaToZod>[0])
      const published = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' })
      const Ajv = require('ajv')
      const validate = new Ajv({ strict: false }).compile(published)
      for (const [value, expected] of [
        ['ok', true],
        [good, true],
        [bad, false],
      ] as const) {
        expect(schema.safeParse(value).success).toBe(expected)
        expect(validate(value)).toBe(expected)
      }
    },
  )

  it('intersects object constraints including required names defined only in a branch', () => {
    const schema = openApiSchemaToZod({
      [keyword]: [{ type: 'object', properties: { id: { type: 'string' } } }],
      required: ['id'],
    })
    expect(schema.safeParse({}).success).toBe(false)
    expect(schema.safeParse({ id: 'ok' }).success).toBe(true)
    const exported = JSON.stringify(
      z.toJSONSchema(schema, { target: 'draft-7', unrepresentable: 'any' }),
    )
    expect(exported).not.toContain('"type":"boolean"')
  })

  it('applies numeric and string bounds to their matching value types', () => {
    const schema = openApiSchemaToZod({
      [keyword]: [{ anyOf: [{ type: 'number' }, { type: 'string' }] }],
      minimum: 1,
      maximum: 10,
      maxLength: 2,
    })
    for (const value of [0, 11, 'abc']) expect(schema.safeParse(value).success).toBe(false)
    for (const value of [1, 10, 'ok']) expect(schema.safeParse(value).success).toBe(true)
  })
})
