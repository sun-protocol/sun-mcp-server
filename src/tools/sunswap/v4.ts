import { z } from 'zod'
import {
  defineSunswapTool,
  optionalDeadlineParam,
  optionalV4SlippageParam,
  v4NetworkParam,
  WRITE_ANNOTATIONS,
  type SunswapToolsDeps,
} from './shared'
import { resolveAndValidateOptionalRecipient } from './swapValidation'

export function createV4Tools({ kit }: SunswapToolsDeps) {
  return [
    defineSunswapTool({
      name: 'sunswap_v4_mint_position',
      description:
        "Mint a new SUNSWAP V4 concentrated liquidity position. Uses Permit2 for token authorization. If pool doesn't exist, provide sqrtPriceX96 to auto-create. Supports auto-compute: if tickLower/tickUpper are omitted, defaults to ±100*tickSpacing from current tick; if only one amount is provided, calculates the other.",
      inputSchema: {
        network: v4NetworkParam(),
        token0: z.string().describe('Token0 contract address (base58).'),
        token1: z.string().describe('Token1 contract address (base58).'),
        fee: z
          .number()
          .optional()
          .describe('Pool fee tier (100, 500, 3000, 10000). Defaults to 500.'),
        tickLower: z
          .number()
          .optional()
          .describe('Lower tick. If omitted, auto-set to currentTick - 100*tickSpacing.'),
        tickUpper: z
          .number()
          .optional()
          .describe('Upper tick. If omitted, auto-set to currentTick + 100*tickSpacing.'),
        amount0Desired: z
          .string()
          .optional()
          .describe('Desired amount of token0 (raw units). Auto-computed if only amount1 given.'),
        amount1Desired: z
          .string()
          .optional()
          .describe('Desired amount of token1 (raw units). Auto-computed if only amount0 given.'),
        slippage: optionalV4SlippageParam(),
        recipient: z
          .string()
          .optional()
          .describe('Recipient of the position NFT. Defaults to active wallet.'),
        deadline: optionalDeadlineParam(),
        sqrtPriceX96: z
          .string()
          .optional()
          .describe("Initial sqrtPriceX96 for pool creation. Required if pool doesn't exist."),
        createPoolIfNeeded: z
          .boolean()
          .optional()
          .describe("If true, auto-create pool if it doesn't exist (requires sqrtPriceX96)."),
      },
      annotations: WRITE_ANNOTATIONS('SUNSwap V4 Mint Position'),
      errorPrefix: 'Error minting V4 position',
      execute: async (input) => {
        const recipient = await resolveAndValidateOptionalRecipient(input.recipient)
        return kit.mintPositionV4({ ...input, recipient })
      },
    }),

    defineSunswapTool({
      name: 'sunswap_v4_increase_liquidity',
      description:
        'Increase liquidity of an existing SUNSWAP V4 position. Uses Permit2 for token authorization. Requires token0/token1 for proper authorization. If only one amount is provided, calculates the other from position tick range.',
      inputSchema: {
        network: v4NetworkParam(),
        tokenId: z.string().describe('Token ID of the V4 position NFT.'),
        token0: z
          .string()
          .describe('Token0 contract address (base58). Required for authorization.'),
        token1: z
          .string()
          .describe('Token1 contract address (base58). Required for authorization.'),
        fee: z.number().optional().describe('Pool fee tier for lookup. Defaults to 500.'),
        amount0Desired: z
          .string()
          .optional()
          .describe('Desired additional amount of token0 (raw units).'),
        amount1Desired: z
          .string()
          .optional()
          .describe('Desired additional amount of token1 (raw units).'),
        slippage: optionalV4SlippageParam(),
        deadline: optionalDeadlineParam(),
      },
      annotations: WRITE_ANNOTATIONS('SUNSwap V4 Increase Liquidity'),
      errorPrefix: 'Error increasing V4 liquidity',
      execute: async (input) => kit.increaseLiquidityV4(input),
    }),

    defineSunswapTool({
      name: 'sunswap_v4_decrease_liquidity',
      description:
        'Decrease liquidity of an existing SUNSWAP V4 position. Withdrawn tokens are sent to the caller via CLOSE_CURRENCY action.',
      inputSchema: {
        network: v4NetworkParam(),
        tokenId: z.string().describe('Token ID of the V4 position NFT.'),
        liquidity: z.string().describe('Amount of liquidity to burn (raw units).'),
        token0: z.string().describe('Token0 contract address (base58). Required for pool lookup.'),
        token1: z.string().describe('Token1 contract address (base58). Required for pool lookup.'),
        fee: z.number().optional().describe('Pool fee tier for lookup. Defaults to 500.'),
        amount0Min: z
          .string()
          .optional()
          .describe('Minimum token0 to receive. Defaults to 0 with slippage applied.'),
        amount1Min: z
          .string()
          .optional()
          .describe('Minimum token1 to receive. Defaults to 0 with slippage applied.'),
        slippage: optionalV4SlippageParam(),
        deadline: optionalDeadlineParam(),
      },
      annotations: WRITE_ANNOTATIONS('SUNSwap V4 Decrease Liquidity'),
      errorPrefix: 'Error decreasing V4 liquidity',
      execute: async (input) => kit.decreaseLiquidityV4(input),
    }),

    defineSunswapTool({
      name: 'sunswap_v4_collect',
      description:
        'Collect accrued fees from an existing SUNSWAP V4 position. Uses CLOSE_CURRENCY to collect all accumulated fees.',
      inputSchema: {
        network: v4NetworkParam(),
        tokenId: z.string().describe('Token ID of the V4 position NFT.'),
        token0: z
          .string()
          .optional()
          .describe('Token0 contract address (base58). Optional, can be read from position.'),
        token1: z
          .string()
          .optional()
          .describe('Token1 contract address (base58). Optional, can be read from position.'),
        fee: z.number().optional().describe('Pool fee tier. Optional, can be read from position.'),
        deadline: optionalDeadlineParam(),
      },
      annotations: WRITE_ANNOTATIONS('SUNSwap V4 Collect Fees'),
      errorPrefix: 'Error collecting V4 fees',
      execute: async (input) => kit.collectPositionV4(input),
    }),
  ]
}
