import { z } from 'zod'
import { SunKit } from '@sun-protocol/sun-kit'
import { V4 } from '@sun-protocol/universal-router-sdk'
import { bindPositionTokens, positionField } from './positionTokens'
import {
  defineSunswapTool,
  positionAmounts,
  optionalDeadlineParam,
  optionalUnsignedIntParam,
  optionalV4SlippageParam,
  swapNetworkParam,
  v4NetworkParam,
  v4SlippagePercent,
  WRITE_ANNOTATIONS,
  type SunswapToolsDeps,
} from './shared'
import {
  abiAddress,
  resolveAndValidateOptionalRecipient,
  resolveSwapNetwork,
} from './swapValidation'

// SunKit 1.2 constructs the V4 increase key using these tick spacings and zero hook flags.
const feeTickSpacing: Readonly<Record<number, number>> = { 100: 1, 500: 10, 3000: 60, 10000: 200 }
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'

function fundedPositionSlippage(input: {
  token0: string
  token1: string
  amount0Desired: string
  amount1Desired: string
  slippage?: number
}) {
  const { amount0Desired, amount1Desired } = positionAmounts.parse(input)
  const percent = v4SlippagePercent(input.slippage)
  // SunKit encodes token maxima as uint128, but converts the native call value to Number.
  const bps = BigInt(Math.floor((100 + percent) * 100))
  const tokens = [abiAddress(input.token0), abiAddress(input.token1)]
  if (tokens[0] === tokens[1]) throw new Error('Liquidity requires two different tokens.')
  for (const [i, amount] of [amount0Desired, amount1Desired].entries()) {
    const limit = tokens[i] === ZERO_ADDRESS ? BigInt(Number.MAX_SAFE_INTEGER) : (1n << 128n) - 1n
    if ((BigInt(amount) * bps) / 10000n > limit) {
      throw new Error(`Token${i} amount including slippage exceeds the supported range.`)
    }
  }
  return percent
}

export function createV4Tools({ kit }: SunswapToolsDeps) {
  return [
    defineSunswapTool({
      name: 'sunswap_v4_mint_position',
      description:
        'Mint a new SUNSWAP V4 concentrated liquidity position. Uses Permit2 for token authorization. To initialize a missing pool, set createPoolIfNeeded to true and provide sqrtPriceX96. Provide both desired amounts. Slippage applies to each amount when calculating maximum spend. The default tick range is ±100*tickSpacing around the current tick.',
      inputSchema: {
        network: v4NetworkParam(),
        token0: z.string().describe('Token0 contract address (base58).'),
        token1: z.string().describe('Token1 contract address (base58).'),
        fee: z
          .number()
          .int()
          .optional()
          .describe('Pool fee tier (100, 500, 3000, 10000). Defaults to 500.'),
        tickLower: z
          .number()
          .int()
          .optional()
          .describe('Lower tick. If omitted, auto-set to currentTick - 100*tickSpacing.'),
        tickUpper: z
          .number()
          .int()
          .optional()
          .describe('Upper tick. If omitted, auto-set to currentTick + 100*tickSpacing.'),
        ...positionAmounts.shape,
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
        if (input.sqrtPriceX96 !== undefined && input.createPoolIfNeeded !== true) {
          throw new Error('Pool initialization with sqrtPriceX96 requires createPoolIfNeeded=true.')
        }
        if (input.createPoolIfNeeded === true && !input.sqrtPriceX96?.trim()) {
          throw new Error('createPoolIfNeeded=true requires a non-empty sqrtPriceX96.')
        }
        if (
          input.tickLower !== undefined &&
          input.tickUpper !== undefined &&
          input.tickLower >= input.tickUpper
        ) {
          throw new Error('tickLower must be strictly less than tickUpper.')
        }
        const slippage = fundedPositionSlippage(input)
        const recipient = await resolveAndValidateOptionalRecipient(kit.wallet, input.recipient)
        return kit.mintPositionV4({
          ...input,
          recipient,
          slippage,
        })
      },
    }),

    defineSunswapTool({
      name: 'sunswap_v4_increase_liquidity',
      description:
        'Increase liquidity of an existing SUNSWAP V4 position. Supply both currencies and their desired amounts in matching order. Checks the NFT pool key before Permit2 approval. Supports pools with zero hooks and the SunKit tick spacing for their fee tier. Slippage applies to each maximum spend.',
      inputSchema: {
        network: swapNetworkParam(),
        tokenId: z.string().describe('Token ID of the V4 position NFT.'),
        token0: z
          .string()
          .describe('Token0 contract address (base58). Required for authorization.'),
        token1: z
          .string()
          .describe('Token1 contract address (base58). Required for authorization.'),
        fee: z
          .number()
          .int()
          .optional()
          .describe('Pool fee tier. Defaults to the fee recorded on the NFT.'),
        ...positionAmounts.shape,
        slippage: optionalV4SlippageParam(),
        deadline: optionalDeadlineParam(),
      },
      annotations: WRITE_ANNOTATIONS('SUNSwap V4 Increase Liquidity'),
      errorPrefix: 'Error increasing V4 liquidity',
      execute: async (input) => {
        const slippage = fundedPositionSlippage(input)
        const network = resolveSwapNetwork(input.network, kit.network)
        const position = await kit.readContract(
          {
            address: SunKit.getCLPositionManagerAddress(network),
            abi: V4.CLPositionManagerAbi.filter(
              (entry) => entry.type === 'function' && entry.name === 'getPoolAndPositionInfo',
            ),
            functionName: 'getPoolAndPositionInfo',
            args: [input.tokenId],
          },
          network,
        )
        const key = positionField(position, 'poolKey', 0)
        const tokens = bindPositionTokens(
          positionField(key, 'currency0', 0),
          positionField(key, 'currency1', 1),
          input,
        )
        const fee = positionField(key, 'fee', 3)
        if (typeof fee !== 'bigint' || fee < 0n || fee > 0xffffffn) {
          throw new Error('Position manager returned an invalid V4 fee.')
        }
        const positionFee = Number(fee)
        if (input.fee !== undefined && input.fee !== positionFee) {
          throw new Error('Supplied fee does not match the NFT position fee.')
        }
        const parameters = V4.encodePoolParameters({
          tickSpacing: feeTickSpacing[positionFee] ?? 10,
        })
        if (
          abiAddress(positionField(key, 'hooks', 2)) !== ZERO_ADDRESS ||
          positionField(key, 'parameters', 4) !== parameters
        ) {
          throw new Error(
            'SunKit cannot increase this position with its custom hooks or pool parameters.',
          )
        }
        return kit.increaseLiquidityV4({ ...input, ...tokens, network, fee: positionFee, slippage })
      },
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
        fee: z.number().int().optional().describe('Pool fee tier for lookup. Defaults to 500.'),
        amount0Min: optionalUnsignedIntParam(
          'Hard minimum for the supplied token0, in raw units. At least one minimum must be positive.',
        ),
        amount1Min: optionalUnsignedIntParam(
          'Hard minimum for the supplied token1, in raw units. At least one minimum must be positive.',
        ),
        slippage: optionalV4SlippageParam().describe(
          'Accepted for compatibility. Withdrawal minimums are used exactly as supplied.',
        ),
        deadline: optionalDeadlineParam(),
      },
      annotations: WRITE_ANNOTATIONS('SUNSwap V4 Decrease Liquidity'),
      errorPrefix: 'Error decreasing V4 liquidity',
      execute: async (input) => {
        const min0 = input.amount0Min ?? '0'
        const min1 = input.amount1Min ?? '0'
        if (BigInt(min0) === 0n && BigInt(min1) === 0n) {
          throw new Error('Provide at least one positive V4 withdrawal minimum.')
        }
        // SunKit sorts currencies but expects the minimums already in pool order.
        const reversed = abiAddress(input.token0) > abiAddress(input.token1)
        return kit.decreaseLiquidityV4({
          ...input,
          amount0Min: reversed ? min1 : min0,
          amount1Min: reversed ? min0 : min1,
          slippage: 0,
        })
      },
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
        fee: z
          .number()
          .int()
          .optional()
          .describe('Pool fee tier. Optional, can be read from position.'),
        deadline: optionalDeadlineParam(),
      },
      annotations: WRITE_ANNOTATIONS('SUNSwap V4 Collect Fees'),
      errorPrefix: 'Error collecting V4 fees',
      execute: async (input) => kit.collectPositionV4(input),
    }),
  ]
}
