import { RegExpParser, visitRegExpAST } from '@eslint-community/regexpp'
import { RE2JS } from 're2js'

const parser = new RegExpParser({ ecmaVersion: 2024 })
// ECMAScript WhiteSpace and LineTerminator, including the byte-order mark.
const whitespace = [
  [9, 13],
  [32, 32],
  [160, 160],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
  [0xfeff, 0xfeff],
]
const nonWhitespace = whitespace.map(([start], i) => [i ? whitespace[i - 1][1] + 1 : 0, start - 1])
nonWhitespace.push([0xff00, 0x10ffff])
const ranges = (pairs: number[][]) =>
  pairs.map(([start, end]) => `\\x{${start.toString(16)}}-\\x{${end.toString(16)}}`).join('')
const space = ranges(whitespace)
const nonSpace = ranges(nonWhitespace)

/** Parse the ECMAScript pattern before translating its regular subset to the linear-time engine. */
export function compileOpenApiPattern(pattern: string, consume: (cost: number) => void): RE2JS {
  if (typeof pattern !== 'string' || pattern.length > 512)
    throw new Error('OpenAPI pattern length limit exceeded')
  const replacements: Array<{ start: number; end: number; text: string }> = []
  let cost = 0
  let copies = 1
  const unsupported = () => {
    throw new Error('Unsupported OpenAPI pattern construct')
  }
  function charge(): void {
    cost += copies
    if (cost > 4096) throw new Error('OpenAPI pattern complexity limit exceeded')
  }
  try {
    const ast = parser.parsePattern(pattern, 0, pattern.length, { unicode: true })
    visitRegExpAST(ast, {
      onBackreferenceEnter: unsupported,
      onAssertionEnter(node) {
        if (node.kind === 'lookahead' || node.kind === 'lookbehind') unsupported()
        charge()
      },
      onQuantifierEnter(node) {
        copies *= Math.max(1, Number.isFinite(node.max) ? node.max : node.min + 1)
        charge()
      },
      onQuantifierLeave(node) {
        copies /= Math.max(1, Number.isFinite(node.max) ? node.max : node.min + 1)
      },
      onGroupEnter: charge,
      onCapturingGroupEnter(node) {
        charge()
        if (node.name) unsupported()
      },
      onAlternativeEnter: charge,
      onCharacterEnter(node) {
        charge()
        // Use the parsed code point for escapes, including UTF-16 pairs and class backspaces.
        if (node.raw.startsWith('\\'))
          replacements.push({ ...node, text: `\\x{${node.value.toString(16)}}` })
      },
      onCharacterSetEnter(node) {
        charge()
        if (node.kind === 'property') unsupported()
        if (node.kind === 'any') replacements.push({ ...node, text: '[^\\r\\n\\x{2028}\\x{2029}]' })
        if (node.kind === 'space') {
          const ranges = node.negate ? nonSpace : space
          replacements.push({
            ...node,
            text: node.parent.type === 'CharacterClass' ? ranges : `[${ranges}]`,
          })
        }
      },
    })
    let source = ''
    let end = 0
    for (const replacement of replacements) {
      source += pattern.slice(end, replacement.start) + replacement.text
      end = replacement.end
    }
    consume(cost * 64)
    return RE2JS.compile(RE2JS.translateRegExp(source + pattern.slice(end)))
  } catch (error) {
    if (error instanceof Error && error.message.includes('OpenAPI')) throw error
    throw new Error('Invalid or unsupported OpenAPI pattern')
  }
}
