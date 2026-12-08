// Count each occurrence because deep merge, JSON serialization and schema export expand aliases.
// Charge before following children, including for shared graphs and schema metadata.
export function documentWork(value: unknown, limit: number, label: string): number {
  let cost = 0
  const active = new Set<object>()
  function visit(node: unknown, depth: number): void {
    cost += 64 + (typeof node === 'string' ? node.length * 2 : 0)
    if (depth > 64 || cost > limit) throw new Error(`${label} expansion limit exceeded`)
    if (node === null || typeof node !== 'object') return
    if (active.has(node)) throw new Error(`Recursive ${label} is unsupported`)
    active.add(node)
    for (const key in node) {
      if (!Object.prototype.hasOwnProperty.call(node, key)) continue
      cost += key.length * 2
      visit((node as Record<string, unknown>)[key], depth + 1)
    }
    active.delete(node)
  }
  visit(value, 0)
  return cost
}
