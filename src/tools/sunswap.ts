import type { RegisterToolFn } from '../types'
import {
  createBalancesTool,
  createTokenPriceTool,
  createWalletAddressTool,
} from './sunswap/account'
import {
  registerSunswapToolSpec,
  type SunswapToolSpec,
  type SunswapToolsDeps,
} from './sunswap/shared'
import {
  createQuoteExactInputTool,
  createSimpleSwapTool,
  createSwapExactInputTool,
} from './sunswap/swap'
import { createV2Tools } from './sunswap/v2'
import { createV3CollectTool, createV3PositionTools } from './sunswap/v3'
import { createV4Tools } from './sunswap/v4'

export type { SunswapToolSpec, SunswapToolsDeps }

export function createSunswapToolSpecs(deps: SunswapToolsDeps): SunswapToolSpec[] {
  return [
    createWalletAddressTool(deps),
    createV3CollectTool(deps),
    createBalancesTool(deps),
    createQuoteExactInputTool(deps),
    createSwapExactInputTool(deps),
    createTokenPriceTool(deps),
    ...createV2Tools(deps),
    ...createV3PositionTools(deps),
    ...createV4Tools(deps),
    createSimpleSwapTool(deps),
  ]
}

export function registerSunswapTools(registerTool: RegisterToolFn, deps: SunswapToolsDeps): void {
  for (const spec of createSunswapToolSpecs(deps)) {
    registerSunswapToolSpec(registerTool, spec)
  }
}
