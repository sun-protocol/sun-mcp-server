import { z } from 'zod'
import {
  defineSunswapTool,
  optionalAbiParam,
  optionalDeadlineParam,
  swapNetworkParam,
  WRITE_ANNOTATIONS,
  type SunswapToolsDeps,
} from './shared'
import {
  resolveAndValidateOptionalRecipient,
  resolveSwapNetwork,
  validateAllowedV2Router,
} from './swapValidation'

const V2_DEADLINE_DESC =
  'Unix timestamp deadline for the transaction. If omitted, defaults to now + 30 minutes.'

export function createV2Tools({ kit }: SunswapToolsDeps) {
  return [
    defineSunswapTool({
      name: 'sunswap_v2_add_liquidity',
      description:
        'Add liquidity to a SUNSWAP V2-style pool. If tokenA or tokenB is native TRX (T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb), addLiquidityETH is used automatically; otherwise addLiquidity(tokenA, tokenB, ...) is used.',
      inputSchema: {
        network: swapNetworkParam(),
        routerAddress: z.string().describe('SUNSWAP V2 router contract address.'),
        abi: optionalAbiParam(),
        tokenA: z.string().describe('Token A contract address.'),
        tokenB: z.string().describe('Token B contract address.'),
        amountADesired: z.string().describe('Desired amount of token A (raw units).'),
        amountBDesired: z.string().describe('Desired amount of token B (raw units).'),
        amountAMin: z
          .string()
          .optional()
          .describe(
            'Minimum amount of token A to add. If omitted, defaults to amountADesired with a 5% slippage buffer.',
          ),
        amountBMin: z
          .string()
          .optional()
          .describe(
            'Minimum amount of token B to add. If omitted, defaults to amountBDesired with a 5% slippage buffer.',
          ),
        to: z
          .string()
          .optional()
          .describe(
            'Recipient address for LP tokens. If omitted, defaults to the active wallet address.',
          ),
        deadline: optionalDeadlineParam(V2_DEADLINE_DESC),
      },
      annotations: WRITE_ANNOTATIONS('SUNSwap V2 Add Liquidity'),
      errorPrefix: 'Error adding V2 liquidity',
      execute: async (input) => {
        const { network, routerAddress } = validateAllowedV2Router(
          resolveSwapNetwork(input.network, kit.network),
          input.routerAddress,
        )
        const to = await resolveAndValidateOptionalRecipient(input.to)
        return kit.addLiquidityV2({ ...input, network, routerAddress, to })
      },
    }),

    defineSunswapTool({
      name: 'sunswap_v2_remove_liquidity',
      description:
        'Remove liquidity from a SUNSWAP V2-style pool. If tokenA or tokenB is native TRX (T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb), removeLiquidityETH is used automatically; otherwise removeLiquidity(...) is used.',
      inputSchema: {
        network: swapNetworkParam(),
        routerAddress: z.string().describe('SUNSWAP V2 router contract address.'),
        abi: optionalAbiParam(),
        tokenA: z
          .string()
          .describe(
            'Token A underlying contract address in the V2 pool (LP token is derived automatically from the factory).',
          ),
        tokenB: z
          .string()
          .describe(
            'Token B underlying contract address in the V2 pool (LP token is derived automatically from the factory).',
          ),
        liquidity: z.string().describe('Amount of LP tokens to burn.'),
        amountAMin: z
          .string()
          .optional()
          .describe(
            'Minimum amount of token A to receive. If omitted, it is computed from pool reserves based on the LP share with a 5% slippage buffer.',
          ),
        amountBMin: z
          .string()
          .optional()
          .describe(
            'Minimum amount of token B to receive. If omitted, it is computed from pool reserves based on the LP share with a 5% slippage buffer.',
          ),
        to: z
          .string()
          .optional()
          .describe(
            'Recipient of underlying tokens. If omitted, defaults to the active wallet address.',
          ),
        deadline: optionalDeadlineParam(V2_DEADLINE_DESC),
      },
      annotations: WRITE_ANNOTATIONS('SUNSwap V2 Remove Liquidity'),
      errorPrefix: 'Error removing V2 liquidity',
      execute: async (input) => {
        const { network, routerAddress } = validateAllowedV2Router(
          resolveSwapNetwork(input.network, kit.network),
          input.routerAddress,
        )
        const to = await resolveAndValidateOptionalRecipient(input.to)
        return kit.removeLiquidityV2({ ...input, network, routerAddress, to })
      },
    }),
  ]
}
