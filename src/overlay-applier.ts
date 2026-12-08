/**
 * Overlay Applier – Reference implementation of the Overlay Specification v1.0.0
 *
 * Features
 * --------
 * • Parses Overlay documents written in JSON or YAML (via `js-yaml`).
 * • Applies actions sequentially using JSONPath queries (via `jsonpath-plus`).
 * • Supports `update` (deep merge into objects or append to arrays) and `remove` operations.
 * • Non‑destructive: works on a deep clone of the target document.
 * • Zero‑match actions are silently ignored, per spec.
 * • Provides programmatic API, helper wrappers, and an optional CLI (`ts-node overlay-applier.ts --overlay o.yaml --target api.yaml`).
 *
 * Dependencies
 * ------------
 * ```bash
 * npm install jsonpath-plus js-yaml deepmerge yargs
 * ```
 *
 * Example
 * -------
 * ```typescript
 * import { OverlayApplier } from './overlay-applier';
 * import fs from 'node:fs';
 *
 * const overlayTxt = fs.readFileSync('overlay.yaml', 'utf8');
 * const apiTxt = fs.readFileSync('api.yaml', 'utf8');
 *
 * const applier = new OverlayApplier();
 * const result = applier.apply(apiTxt, overlayTxt);
 *
 * console.log(applier.stringify(result, { yaml: true }));
 * ```
 */

import { Worker } from 'node:worker_threads'
import { documentWork } from './utils/documentWork'
import { JSONPath } from 'jsonpath-plus'
import { load as yamlLoad, dump as yamlDump } from 'js-yaml'
import deepmerge from 'deepmerge'

const UNSAFE_PROPERTY_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isUnsafePropertyKey(key: string): boolean {
  return UNSAFE_PROPERTY_KEYS.has(key)
}

/** Reject prototype setters on both sides before deepmerge copies any properties. */
function assertSafeMergeInput(value: unknown): void {
  const pending: unknown[] = [value]
  const visited = new WeakSet<object>()
  while (pending.length > 0) {
    const node = pending.pop()
    if (node === null || typeof node !== 'object' || visited.has(node)) continue
    visited.add(node)
    for (const key of Object.keys(node)) {
      if (key === '__proto__') {
        throw new Error('Unsafe prototype key in overlay merge input')
      }
      pending.push((node as Record<string, unknown>)[key])
    }
  }
}

/** Overlay → info object */
export interface OverlayInfo {
  title: string
  version: string
  /** Specification extensions */
  [k: `x-${string}`]: unknown
}

/** Single action item */
export interface Action {
  /** JSONPath expression selecting nodes in the target document */
  target: string
  /** Human‑readable description (CommonMark allowed) */
  description?: string
  /** Object or value to merge into the selected node(s) */
  update?: unknown
  /** Remove selected node(s) */
  remove?: boolean
  /** Specification extensions */
  [k: `x-${string}`]: unknown
}

/** Root overlay object */
export interface OverlayDoc {
  /** Overlay spec version, e.g. `1.0.0` */
  overlay: string
  info: OverlayInfo
  extends?: string
  actions: Action[]
  /** Specification extensions */
  [k: `x-${string}`]: unknown
}

/**
 * OverlayApplier – core engine
 */
export class OverlayApplier {
  /** Deep‑clone helper using structuredClone where available */
  private clone<T>(obj: T): T {
    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore
    return typeof structuredClone === 'function'
      ? structuredClone(obj)
      : JSON.parse(JSON.stringify(obj))
  }

  /** Parse YAML or JSON text into an OverlayDoc */
  parseOverlay(text: string): OverlayDoc {
    try {
      if (/^\s*(?:\[|\{)/.test(text)) {
        return JSON.parse(text) as OverlayDoc
      }
      return yamlLoad(text) as OverlayDoc
    } catch (err) {
      throw new Error(`Failed to parse overlay: ${(err as Error).message}`)
    }
  }

  /** Parse YAML or JSON text into a plain JS object */
  parseAny(text: string): unknown {
    try {
      if (/^\s*(?:\[|\{)/.test(text)) {
        return JSON.parse(text)
      }
      return yamlLoad(text)
    } catch (err) {
      throw new Error(`Failed to parse document: ${(err as Error).message}`)
    }
  }

  /** Serialize object back to text */
  stringify(obj: unknown, opts: { yaml?: boolean } = {}): string {
    return opts.yaml
      ? yamlDump(obj, { lineWidth: 120, noRefs: true })
      : JSON.stringify(obj, null, 2)
  }

  /** Public API: apply overlay to target (both can be objects or text) */
  apply(target: string | unknown, overlay: string | OverlayDoc, workLimit?: number): unknown {
    const overlayDoc: OverlayDoc =
      typeof overlay === 'string' ? this.parseOverlay(overlay) : overlay
    if (!overlayDoc.overlay)
      throw new Error('Overlay document missing required "overlay" version field')

    const targetObj: any = typeof target === 'string' ? this.parseAny(target) : target
    assertSafeMergeInput(targetObj)
    assertSafeMergeInput(overlayDoc)
    let workingDoc: any = this.clone(targetObj)

    for (const action of overlayDoc.actions) {
      workingDoc = this.applyAction(workingDoc, action, workLimit)
    }
    return workingDoc
  }

  /** Apply a single action and return the mutated document */
  private applyAction(doc: any, action: Action, workLimit?: number): any {
    const { target: expr, update, remove = false } = action
    if (!expr) throw new Error('Action is missing required "target" field')

    const matches = JSONPath({ path: expr, json: doc, resultType: 'all' }) as Array<{
      parent: any
      parentProperty: string | number | undefined
      value: any
    }>

    // Per spec: if zero matches found, silently ignore (no-op)
    if (!matches.length) return doc
    if (workLimit !== undefined && matches.length > 2048)
      throw new Error('OpenAPI overlay match limit exceeded')

    if (remove === true) {
      const arrayRemovals = new Map<unknown[], Set<number>>()
      for (const match of matches) {
        const { parent, parentProperty } = match
        if (!parent || parentProperty === undefined || parentProperty === null) continue

        if (Array.isArray(parent)) {
          const index = Number(parentProperty)
          if (Number.isInteger(index) && index >= 0) {
            let indices = arrayRemovals.get(parent)
            if (!indices) {
              indices = new Set<number>()
              arrayRemovals.set(parent, indices)
            }
            indices.add(index)
          }
        } else if (typeof parent === 'object' && !isUnsafePropertyKey(String(parentProperty))) {
          delete (parent as Record<string, unknown>)[String(parentProperty)]
        }
      }

      for (const [arr, indices] of arrayRemovals) {
        for (const index of [...indices].sort((a, b) => b - a)) {
          if (index < arr.length) {
            arr.splice(index, 1)
          }
        }
      }
      return doc
    }

    if (update !== undefined) {
      const arrayMerge = (dest: unknown[], src: unknown[]) => dest.concat(src)
      let remaining = workLimit
      if (remaining !== undefined) {
        remaining -= documentWork(update, remaining, 'OpenAPI overlay update') * matches.length
        if (remaining < 0) throw new Error('OpenAPI overlay update expansion limit exceeded')
      }
      for (const match of matches) {
        const { parent, parentProperty } = match
        if (remaining !== undefined) {
          const current = parent ? parent[parentProperty!] : doc
          remaining -= documentWork(current, remaining, 'OpenAPI overlay merge')
        }
        if (!parent) {
          if (Array.isArray(doc)) {
            doc.push(update)
          } else if (
            typeof doc === 'object' &&
            doc !== null &&
            typeof update === 'object' &&
            update !== null &&
            !Array.isArray(update)
          ) {
            doc = deepmerge(doc, update as object, { arrayMerge })
          } else {
            doc = update
          }
          continue
        }

        if (
          parentProperty === undefined ||
          parentProperty === null ||
          isUnsafePropertyKey(String(parentProperty))
        ) {
          continue
        }

        const targetNode = parent[parentProperty]
        if (Array.isArray(targetNode)) {
          targetNode.push(update)
        } else if (
          typeof targetNode === 'object' &&
          targetNode !== null &&
          typeof update === 'object' &&
          update !== null &&
          !Array.isArray(update)
        ) {
          parent[parentProperty] = deepmerge(targetNode, update as object, { arrayMerge })
        } else {
          parent[parentProperty] = update
        }
      }
    }

    return doc
  }
}

// JSONPath evaluates the entire selector before returning matches, so a match-count check
// alone cannot bound it. Run low-trust actions outside the server isolate.
const OVERLAY_WORK_LIMIT = 8 * 1024 * 1024
export async function applyBoundedOverlay(
  target: unknown,
  overlay: OverlayDoc,
  timeoutMs: number,
): Promise<unknown> {
  if (overlay.actions.length > 128) throw new Error('OpenAPI overlay action limit exceeded')
  documentWork(overlay, OVERLAY_WORK_LIMIT, 'OpenAPI overlay')
  documentWork(target, OVERLAY_WORK_LIMIT, 'OpenAPI overlay target')
  const entry = require.resolve('./overlay-worker')
  const worker = new Worker(entry, {
    workerData: { target, overlay, workLimit: OVERLAY_WORK_LIMIT },
    resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8 },
    execArgv: entry.endsWith('.ts') ? ['--require', 'ts-node/register/transpile-only'] : [],
  })
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('OpenAPI overlay time limit exceeded')),
        timeoutMs,
      )
      worker.once('message', (message) => {
        clearTimeout(timer)
        if ('error' in message) reject(new Error(message.error))
        else resolve(message.result)
      })
      worker.once('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
      worker.once('exit', () => {
        clearTimeout(timer)
        reject(new Error('OpenAPI overlay worker exited before returning a result'))
      })
    })
  } finally {
    await worker.terminate()
  }
}

/** Convenience helper wrapping parse‑apply‑stringify for CLI use */
export function applyOverlayText(
  targetText: string,
  overlayText: string,
  opts: { yamlOutput?: boolean } = {},
): string {
  const engine = new OverlayApplier()
  const result = engine.apply(targetText, overlayText)
  return engine.stringify(result, { yaml: !!opts.yamlOutput })
}
