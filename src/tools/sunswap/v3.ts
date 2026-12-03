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
          'Minimum amount of token0. Defaults to amount0Desired * 95%.',
        ),
        amount1Min: optionalUnsignedIntParam(
          'Minimum amount of token1. Defaults to amount1Desired * 95%.',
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
        return kit.mintPositionV3({ ...input, network, positionManagerAddress, recipient })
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
          'Minimum additional token0. Defaults to amount0Desired * 95%.',
        ),
        amount1Min: optionalUnsignedIntParam(
          'Minimum additional token1. Defaults to amount1Desired * 95%.',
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
        return kit.increaseLiquidityV3({ ...input, network, positionManagerAddress })
      },
    }),

    defineSunswapTool({
      name: 'sunswap_v3_decrease_liquidity',
      description:
        'Decrease liquidity of an existing SUNSWAP V3 position. If token0/token1/fee are provided, amount0Min/amount1Min are auto-calculated from V3 math with 5% slippage. deadline defaults to now + 30 min.',
      inputSchema: {
        network: swapNetworkParam(),
        positionManagerAddress: z.string().describe(PM_ADDRESS_DESC),
        abi: optionalAbiParam(PM_ABI_SHORT_DESC),
        tokenId: z.string().describe('Token ID of the V3 position NFT.'),
        liquidity: z.string().describe('Amount of liquidity to burn.'),
        token0: z
          .string()
          .optional()
          .describe(
            'Token0 address. Providing token0/token1/fee enables auto amountMin computation.',
          ),
        token1: z.string().optional().describe('Token1 address.'),
        fee: z
          .number()
          .int()
          .optional()
          .describe('Pool fee tier for pool lookup. Defaults to 3000.'),
        amount0Min: optionalUnsignedIntParam(
          'Minimum token0 to receive. Auto-calculated with 5% slippage if omitted.',
        ),
        amount1Min: optionalUnsignedIntParam(
          'Minimum token1 to receive. Auto-calculated with 5% slippage if omitted.',
        ),
        deadline: optionalDeadlineParam(),
      },
      annotations: WRITE_ANNOTATIONS('SUNSwap V3 Decrease Liquidity'),
      errorPrefix: 'Error decreasing V3 liquidity',
      execute: async (input) => {
        const { network, positionManagerAddress } = validateAllowedV3PositionManager(
          resolveSwapNetwork(input.network, kit.network),
          input.positionManagerAddress,
        )
        return kit.decreaseLiquidityV3({ ...input, network, positionManagerAddress })
      },
    }),
  ]
}
