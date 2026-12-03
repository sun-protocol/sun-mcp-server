#!/usr/bin/env npx ts-node
/**
 * Unified manual smoke runner for local Nile testnet / OpenAPI verification.
 *
 * Usage:
 *   npm run smoke -- <action>
 *
 * Actions:
 *   openapi      Validate OpenAPI spec & tool mapping (add --fetch for live /apiv2/price call)
 *   v2-add       Add liquidity on Nile V2
 *   v2-remove    Remove liquidity on Nile V2
 *   v3-mint      Mint position on Nile V3 (single-sided + auto ticks)
 *   v3-increase  Increase liquidity on Nile V3
 *   v3-decrease  Decrease liquidity on Nile V3
 *   v3-collect   Collect fees on Nile V3
 *   v4-mint      Mint position on Nile V4
 *   v4-increase  Increase liquidity on Nile V4
 *   v4-decrease  Decrease liquidity on Nile V4
 *   v4-collect   Collect fees on Nile V4
 */

import 'dotenv/config'
import path from 'path'
import {
  SunKit,
  SUNSWAP_V2_NILE_ROUTER,
  SUNSWAP_V3_NILE_POSITION_MANAGER,
  TRX_ADDRESS,
} from '@sun-protocol/sun-kit'
import { getWallet, initWallet, isWalletConfigured } from '../src/wallet'

const NETWORK = process.env.SMOKE_NETWORK || 'nile'
const TOKEN_0 = process.env.SMOKE_TOKEN_0 || 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf'
const TOKEN_1 = process.env.SMOKE_TOKEN_1 || 'TGjgvdTWWrybVLaVeFqSyVqJQWjxqRYbaK'
const V3_TOKEN_ID = process.env.SMOKE_V3_TOKEN_ID || '519'
const V4_TOKEN_ID = process.env.SMOKE_V4_TOKEN_ID || '59'

async function createConfiguredKit(): Promise<SunKit> {
  await initWallet(NETWORK)
  if (!isWalletConfigured()) {
    throw new Error(
      'No wallet configured. Set AGENT_WALLET_PRIVATE_KEY or AGENT_WALLET_MNEMONIC in .env.',
    )
  }
  return new SunKit({ wallet: getWallet(), network: NETWORK })
}

async function runOpenApiSmoke(shouldFetch: boolean): Promise<unknown> {
  const specPath =
    process.env.OPENAPI_SPEC_PATH || path.resolve(process.cwd(), 'specs/sunio-open-api.json')
  const overlayPaths = (process.env.OPENAPI_OVERLAY_PATHS || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)

  const { getProcessedOpenApi } = await import('../src/openapiProcessor')
  const { mapOpenApiToMcpTools } = await import('../src/mcpMapper')
  const { executeApiCall } = await import('../src/apiClient')

  const spec = await getProcessedOpenApi({
    specPath,
    overlayPaths,
    targetApiBaseUrl: process.env.TARGET_API_BASE_URL || 'https://open.sun.io',
    requestTimeoutMs: 10000,
    customHeaders: {},
    disableXMcp: false,
    filter: { whitelist: null, blacklist: [] },
  })
  const tools = mapOpenApiToMcpTools(spec, {
    targetApiBaseUrl: process.env.TARGET_API_BASE_URL || 'https://open.sun.io',
    filter: { whitelist: null, blacklist: [] },
  })

  if (!shouldFetch) {
    return {
      title: spec.info?.title,
      version: spec.info?.version,
      mappedTools: tools.length,
    }
  }

  const priceTool = tools.find((tool) => tool.apiCallDetails.pathTemplate === '/apiv2/price')
  if (!priceTool) {
    throw new Error('Could not locate /apiv2/price tool in mapped tools')
  }
  return executeApiCall(priceTool.apiCallDetails, { symbol: 'SUN' })
}

async function main(): Promise<void> {
  const action = process.argv[2]
  const shouldFetch = process.argv.includes('--fetch')

  let result: unknown
  switch (action) {
    case 'openapi':
      result = await runOpenApiSmoke(shouldFetch)
      break
    case 'v2-add': {
      const kit = await createConfiguredKit()
      result = await kit.addLiquidityV2({
        network: NETWORK,
        routerAddress: SUNSWAP_V2_NILE_ROUTER,
        tokenA: TOKEN_0,
        tokenB: TRX_ADDRESS,
        amountADesired: '1000000',
        amountBDesired: '2248333',
      })
      break
    }
    case 'v2-remove': {
      const kit = await createConfiguredKit()
      result = await kit.removeLiquidityV2({
        network: NETWORK,
        routerAddress: SUNSWAP_V2_NILE_ROUTER,
        tokenA: TOKEN_0,
        tokenB: TRX_ADDRESS,
        liquidity: process.env.SMOKE_LIQUIDITY || '209776338',
      })
      break
    }
    case 'v3-mint': {
      const kit = await createConfiguredKit()
      result = await kit.mintPositionV3({
        network: NETWORK,
        positionManagerAddress: SUNSWAP_V3_NILE_POSITION_MANAGER,
        token0: TOKEN_0,
        token1: TOKEN_1,
        fee: 500,
        amount0Desired: '10000000',
      })
      break
    }
    case 'v3-increase': {
      const kit = await createConfiguredKit()
      result = await kit.increaseLiquidityV3({
        network: NETWORK,
        positionManagerAddress: SUNSWAP_V3_NILE_POSITION_MANAGER,
        tokenId: V3_TOKEN_ID,
        token0: TOKEN_0,
        token1: TOKEN_1,
        fee: 500,
        amount0Desired: '5000000',
      })
      break
    }
    case 'v3-decrease': {
      const kit = await createConfiguredKit()
      result = await kit.decreaseLiquidityV3({
        network: NETWORK,
        positionManagerAddress: SUNSWAP_V3_NILE_POSITION_MANAGER,
        tokenId: V3_TOKEN_ID,
        liquidity: process.env.SMOKE_LIQUIDITY || '71781681482149',
      })
      break
    }
    case 'v3-collect': {
      const kit = await createConfiguredKit()
      result = await kit.collectPositionV3({
        network: NETWORK,
        positionManagerAddress: SUNSWAP_V3_NILE_POSITION_MANAGER,
        tokenId: V3_TOKEN_ID,
      })
      break
    }
    case 'v4-mint': {
      const kit = await createConfiguredKit()
      result = await kit.mintPositionV4({
        network: NETWORK,
        token0: TOKEN_0,
        token1: TOKEN_1,
        fee: 500,
        amount0Desired: '10000000',
        slippage: 0.005,
        sqrtPriceX96: SunKit.priceToSqrtPriceX96(1).toString(),
        createPoolIfNeeded: true,
      })
      break
    }
    case 'v4-increase': {
      const kit = await createConfiguredKit()
      result = await kit.increaseLiquidityV4({
        network: NETWORK,
        tokenId: V4_TOKEN_ID,
        token0: TOKEN_0,
        token1: TOKEN_1,
        fee: 500,
        amount0Desired: '5000000',
        slippage: 0.005,
      })
      break
    }
    case 'v4-decrease': {
      const kit = await createConfiguredKit()
      result = await kit.decreaseLiquidityV4({
        network: NETWORK,
        tokenId: V4_TOKEN_ID,
        liquidity: process.env.SMOKE_LIQUIDITY || '205051642',
        token0: TOKEN_0,
        token1: TOKEN_1,
        fee: 500,
        slippage: 0.005,
      })
      break
    }
    case 'v4-collect': {
      const kit = await createConfiguredKit()
      result = await kit.collectPositionV4({
        network: NETWORK,
        tokenId: V4_TOKEN_ID,
        token0: TOKEN_0,
        token1: TOKEN_1,
        fee: 500,
      })
      break
    }
    default:
      console.log(
        'Usage: npm run smoke -- <openapi|v2-add|v2-remove|v3-mint|v3-increase|v3-decrease|v3-collect|v4-mint|v4-increase|v4-decrease|v4-collect>',
      )
      process.exit(action ? 1 : 0)
  }

  console.log(JSON.stringify(result, null, 2))
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error('Smoke test failed:', err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
