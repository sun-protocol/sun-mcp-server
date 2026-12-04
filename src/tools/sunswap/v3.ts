import { z } from 'zod'
import {
  defineSunswapTool,
  optionalAbiParam,
  optionalDeadlineParam,
  optionalUnsignedIntParam,
  swapNetworkParam,
  WRITE_ANNOTATIONS,
  type SunswapToolsDeps,
} from './shared'
import {
  resolveAndValidateOptionalRecipient,
  resolveSwapNetwork,
  validateAllowedV3PositionManager,
} from './swapValidation'

const PM_ADDRESS_DESC = 'SUNSWAP V3 NonfungiblePositionManager contract address.'
const PM_ABI_INFER_DESC =
  'Optional position manager ABI; if omitted, TronWeb will attempt to infer it.'
const PM_ABI_SHORT_DESC = 'Optional position manager ABI.'

function positionMinimum(
  minimum: string | undefined,
  desired: string | undefined,
  field: string,
): string {
  if (minimum !== undefined && /^\d+$/.test(minimum)) return minimum
  if (minimum === undefined && desired && /^\d+$/.test(desired) && BigInt(desired) > 0n) {
    // Round up to the smallest raw unit that still guarantees 95%.
    return ((BigInt(desired) * 95n + 99n) / 100n).toString()
  }
  throw new Error(`Provide ${field} in raw units when the expected amount is unavailable.`)
}

function positionMinimums(input: {
  amount0Min?: string
  amount1Min?: string
  amount0Desired?: string
  amount1Desired?: string
}) {
  const amount0Min = positionMinimum(input.amount0Min, input.amount0Desired, 'amount0Min')
  const amount1Min = positionMinimum(input.amount1Min, input.amount1Desired, 'amount1Min')
  if (BigInt(amount0Min) === 0n && BigInt(amount1Min) === 0n) {
    throw new Error('At least one V3 position minimum must be positive.')
  }
  return { amount0Min, amount1Min }
}

export function createV3CollectTool({ kit }: SunswapToolsDeps) {
  return defineSunswapTool({
    name: 'sunswap_v3_collect',
    description:
      'Collect accrued fees from an existing SUNSWAP V3-style position. Before executing, estimates claimable fees via a read-only collect call.',
    inputSchema: {
      network: swapNetworkParam(),
      positionManagerAddress: z.string().describe(PM_ADDRESS_DESC),
      abi: optionalAbiParam(PM_ABI_INFER_DESC),
      tokenId: z.string().describe('Token ID of the V3 position NFT.'),
      recipient: z
        .string()
        .optional()
        .describe(
          'Recipient of collected fees. If omitted, defaults to the active wallet address.',
        ),
    },
    annotations: WRITE_ANNOTATIONS('SUNSwap V3 Collect Fees'),
    errorPrefix: 'Error collecting V3 fees',
    execute: async (input) => {
      const { network, positionManagerAddress } = validateAllowedV3PositionManager(
        resolveSwapNetwork(input.network, kit.network),
        input.positionManagerAddress,
      )
      const recipient = await resolveAndValidateOptionalRecipient(kit.wallet, input.recipient)
      return kit.collectPositionV3({ ...input, network, positionManagerAddress, recipient })
    },
  })
}

export function createV3PositionTools({ kit }: SunswapToolsDeps) {
  return [
    defineSunswapTool({
      name: 'sunswap_v3_mint_position',
      description:
        'Mint a new SUNSWAP V3 concentrated liquidity position. Supports auto-compute: if fee is omitted, defaults to 3000; if tickLower/tickUpper are omitted, reads pool currentTick and sets ±50*tickSpacing; if only one of amount0Desired/amount1Desired is provided, calculates the other from V3 math.',
      inputSchema: {
        network: swapNetworkParam(),
        positionManagerAddress: z.string().describe(PM_ADDRESS_DESC),
        abi: optionalAbiParam(PM_ABI_INFER_DESC),
        token0: z.string().describe('Token0 contract address.'),
        token1: z.string().describe('Token1 contract address.'),
        fee: z
          .number()
          .int()
          .optional()
          .describe('Pool fee tier (e.g. 100, 500, 3000). Defaults to 3000 if omitted.'),
        tickLower: z
          .number()
          .int()
          .optional()
          .describe('Lower tick. If omitted, auto-set to currentTick - 50*tickSpacing.'),
        tickUpper: z
          .number()
          .int()
          .optional()
          .describe('Upper tick. If omitted, auto-set to currentTick + 50*tickSpacing.'),
        amount0Desired: z
          .string()
          .optional()
          .describe(
            'Desired amount of token0 (raw units). If only one side is provided, the other is auto-calculated.',
          ),
        amount1Desired: z
          .string()
          .optional()
          .describe(
            'Desired amount of token1 (raw units). If only one side is provided, the other is auto-calculated.',
          ),
        amount0Min: optionalUnsignedIntParam(
          'Minimum amount of token0. Defaults to 95% of a positive amount0Desired, rounded up. Required if that amount is auto-computed.',
        ),
        amount1Min: optionalUnsignedIntParam(
          'Minimum amount of token1. Defaults to 95% of a positive amount1Desired, rounded up. Required if that amount is auto-computed.',
        ),
        recipient: z
          .string()
          .optional()
          .describe('Recipient of the position NFT. Defaults to active wallet.'),
        deadline: optionalDeadlineParam(),
      },
      annotations: WRITE_ANNOTATIONS('SUNSwap V3 Mint Position'),
      errorPrefix: 'Error minting V3 position',
      execute: async (input) => {
        if (
          input.tickLower !== undefined &&
          input.tickUpper !== undefined &&
          input.tickLower >= input.tickUpper
        ) {
          throw new Error('tickLower must be strictly less than tickUpper.')
        }
        const { network, positionManagerAddress } = validateAllowedV3PositionManager(
          resolveSwapNetwork(input.network, kit.network),
          input.positionManagerAddress,
        )
        const recipient = await resolveAndValidateOptionalRecipient(kit.wallet, input.recipient)
        return kit.mintPositionV3({
          ...input,
          ...positionMinimums(input),
          network,
          positionManagerAddress,
          recipient,
        })
      },
    }),

    defineSunswapTool({
      name: 'sunswap_v3_increase_liquidity',
      description:
        'Increase liquidity of an existing SUNSWAP V3 position. If only one of amount0Desired/amount1Desired is provided along with token0/token1/fee, the other is auto-calculated. amountMin defaults to 5% slippage; deadline defaults to now + 30 min.',
      inputSchema: {
        network: swapNetworkParam(),
        positionManagerAddress: z.string().describe(PM_ADDRESS_DESC),
        abi: optionalAbiParam(PM_ABI_SHORT_DESC),
        tokenId: z.string().describe('Token ID of the V3 position NFT.'),
        token0: z
          .string()
          .optional()
          .describe('Token0 address. Required for single-sided auto-compute and approval.'),
        token1: z
          .string()
          .optional()
          .describe('Token1 address. Required for single-sided auto-compute and approval.'),
        fee: z
          .number()
          .int()
          .optional()
          .describe('Pool fee tier for pool lookup. Defaults to 3000.'),
        tickLower: z
          .number()
          .int()
          .optional()
          .describe('Lower tick override. If omitted, reads from the existing on-chain position.'),
        tickUpper: z
          .number()
          .int()
          .optional()
          .describe('Upper tick override. If omitted, reads from the existing on-chain position.'),
        amount0Desired: z
          .string()
          .optional()
          .describe(
            'Desired additional amount of token0. Auto-computed if only amount1Desired is given.',
          ),
        amount1Desired: z
          .string()
          .optional()
          .describe(
            'Desired additional amount of token1. Auto-computed if only amount0Desired is given.',
          ),
        amount0Min: optionalUnsignedIntParam(
          'Minimum additional token0. Defaults to 95% of a positive amount0Desired, rounded up. Required if that amount is auto-computed.',
        ),
        amount1Min: optionalUnsignedIntParam(
          'Minimum additional token1. Defaults to 95% of a positive amount1Desired, rounded up. Required if that amount is auto-computed.',
        ),
        deadline: optionalDeadlineParam(),
      },
      annotations: WRITE_ANNOTATIONS('SUNSwap V3 Increase Liquidity'),
      errorPrefix: 'Error increasing V3 liquidity',
      execute: async (input) => {
        if (
          input.tickLower !== undefined &&
          input.tickUpper !== undefined &&
          input.tickLower >= input.tickUpper
        ) {
          throw new Error('tickLower must be strictly less than tickUpper.')
        }
        const { network, positionManagerAddress } = validateAllowedV3PositionManager(
          resolveSwapNetwork(input.network, kit.network),
          input.positionManagerAddress,
        )
        return kit.increaseLiquidityV3({
          ...input,
          ...positionMinimums(input),
          network,
          positionManagerAddress,
        })
      },
    }),

    defineSunswapTool({
      name: 'sunswap_v3_decrease_liquidity',
      description:
        'Decrease liquidity of an existing SUNSWAP V3 position. Provide both minimum received amounts in pool token order. One may be zero for a one-sided withdrawal. Deadline defaults to now + 30 min.',
      inputSchema: {
        network: swapNetworkParam(),
        positionManagerAddress: z.string().describe(PM_ADDRESS_DESC),
        abi: optionalAbiParam(PM_ABI_SHORT_DESC),
        tokenId: z.string().describe('Token ID of the V3 position NFT.'),
        liquidity: z.string().describe('Amount of liquidity to burn.'),
        token0: z.string().optional().describe('Optional token0 address.'),
        token1: z.string().optional().describe('Token1 address.'),
        fee: z
          .number()
          .int()
          .optional()
          .describe('Pool fee tier for pool lookup. Defaults to 3000.'),
        amount0Min: z.string().regex(/^\d+$/).describe('Minimum token0 to receive in raw units.'),
        amount1Min: z.string().regex(/^\d+$/).describe('Minimum token1 to receive in raw units.'),
        deadline: optionalDeadlineParam(),
      },
      annotations: WRITE_ANNOTATIONS('SUNSwap V3 Decrease Liquidity'),
      errorPrefix: 'Error decreasing V3 liquidity',
      execute: async (input) => {
        const { network, positionManagerAddress } = validateAllowedV3PositionManager(
          resolveSwapNetwork(input.network, kit.network),
          input.positionManagerAddress,
        )
        return kit.decreaseLiquidityV3({
          ...input,
          ...positionMinimums(input),
          network,
          positionManagerAddress,
        })
      },
    }),
  ]
}
