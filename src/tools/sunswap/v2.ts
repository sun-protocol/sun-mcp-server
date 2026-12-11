import { z } from 'zod'
import { TRX_ADDRESS } from '@sun-protocol/sun-kit'
import {
  defaultLiquidityMinimum,
  defineSunswapTool,
  instanceWalletAddress,
  optionalAbiParam,
  optionalDeadlineParam,
  optionalUnsignedIntParam,
  swapNetworkParam,
  WRITE_ANNOTATIONS,
  type SunswapToolsDeps,
} from './shared'
import {
  abiAddress,
  resolveAndValidateOptionalRecipient,
  resolveSwapNetwork,
  validateAllowedV2Router,
  validateRouterAbi,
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
        amountADesired: z
          .string()
          .regex(/^\d+$/)
          .describe('Desired amount of token A (raw units).'),
        amountBDesired: z
          .string()
          .regex(/^\d+$/)
          .describe('Desired amount of token B (raw units).'),
        amountAMin: optionalUnsignedIntParam(
          'Minimum amount of token A to add. If omitted, defaults to amountADesired with a 5% slippage buffer.',
        ),
        amountBMin: optionalUnsignedIntParam(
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
        const to = await resolveAndValidateOptionalRecipient(kit.wallet, input.to)
        const recipient = to ?? (await instanceWalletAddress(kit.wallet))
        const deadline = input.deadline ?? Math.floor(Date.now() / 1000) + 1800
        const sides = [
          { token: input.tokenA, desired: input.amountADesired, minimum: input.amountAMin },
          { token: input.tokenB, desired: input.amountBDesired, minimum: input.amountBMin },
        ].map(({ token, desired, minimum }) => {
          const min = minimum ?? defaultLiquidityMinimum(desired)
          if (BigInt(desired) <= 0n || BigInt(min) > BigInt(desired)) {
            throw new Error('Desired amounts must be positive and cover their minimums.')
          }
          return { token, address: abiAddress(token), desired, min }
        })
        const [a, b] = sides
        if (a.address === b.address) throw new Error('Liquidity requires two different tokens.')
        const nativeAddress = abiAddress(TRX_ADDRESS)
        const native = sides.find((side) => side.address === nativeAddress)
        const tokens = sides.filter((side) => side.address !== nativeAddress)
        const functionName = native ? 'addLiquidityETH' : 'addLiquidity'
        const abi = validateRouterAbi(input.abi, functionName)
        // Pass both original caps to the router. SunKit.addLiquidityV2 shrinks them using spot reserves.
        const args = native
          ? [tokens[0].token, tokens[0].desired, tokens[0].min, native.min, recipient, deadline]
          : [a.token, b.token, a.desired, b.desired, a.min, b.min, recipient, deadline]

        for (const token of tokens) {
          await kit.ensureTokenAllowance({
            network,
            spender: routerAddress,
            tokenAddress: token.token,
            requiredAmount: token.desired,
          })
        }
        return kit.sendContractTx({
          network,
          address: routerAddress,
          functionName,
          args,
          abi,
          value: native?.desired,
        })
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
        amountAMin: optionalUnsignedIntParam(
          'Minimum amount of token A to receive. If omitted, it is computed from pool reserves based on the LP share with a 5% slippage buffer.',
        ),
        amountBMin: optionalUnsignedIntParam(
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
        const to = await resolveAndValidateOptionalRecipient(kit.wallet, input.to)
        return kit.removeLiquidityV2({ ...input, network, routerAddress, to })
      },
    }),
  ]
}
