import { z } from 'zod'
import {
  anyNetworkParam,
  defineSunswapTool,
  optionalAbiParam,
  optionalSlippageParam,
  READ_ONLY_ANNOTATIONS,
  serializeContractResult,
  swapNetworkParam,
  WRITE_ANNOTATIONS,
  type SunswapToolsDeps,
} from './shared'
import { resolveSwapNetwork, validateSwapExactInputRequest } from './swapValidation'

export function createQuoteExactInputTool({ kit }: SunswapToolsDeps) {
  return defineSunswapTool({
    name: 'sunswap_quote_exact_input',
    description:
      'Estimate SUNSWAP smart router swap results (exact input) by calling its quote/view function.',
    inputSchema: {
      network: anyNetworkParam(),
      routerAddress: z.string().describe('Smart router contract address.'),
      functionName: z
        .string()
        .optional()
        .describe(
          'Quote function name on the router (default: quoteExactInput). You may override if router uses a different name, e.g. getAmountsOut.',
        ),
      args: z
        .array(z.any())
        .describe('Arguments passed to the router quote function, in ABI order.'),
      abi: optionalAbiParam(),
    },
    annotations: READ_ONLY_ANNOTATIONS('SUNSwap Quote Exact Input'),
    errorPrefix: 'Error quoting swap',
    serialize: serializeContractResult,
    execute: async (input) =>
      kit.quoteExactInput({
        network: input.network,
        routerAddress: input.routerAddress,
        functionName: input.functionName,
        args: input.args,
        abi: input.abi,
      }),
  })
}

export function createSwapExactInputTool({ kit }: SunswapToolsDeps) {
  return defineSunswapTool({
    name: 'sunswap_swap_exact_input',
    description:
      'Execute SUNSWAP smart router swapExactInput (or equivalent) using the pattern: get params -> build unsigned tx -> wallet sign -> broadcast.',
    inputSchema: {
      network: swapNetworkParam(),
      routerAddress: z.string().describe('Smart router contract address.'),
      functionName: z
        .string()
        .optional()
        .describe('Swap function name on the router (default: swapExactInput).'),
      args: z
        .array(z.any())
        .describe('Arguments passed to the router swap function, in ABI order.'),
      value: z.string().optional().describe('Optional TRX amount in Sun to attach as call value.'),
      abi: optionalAbiParam(),
    },
    annotations: WRITE_ANNOTATIONS('SUNSwap Router SwapExactInput'),
    errorPrefix: 'Error executing swapExactInput',
    execute: async (input) => {
      const validated = await validateSwapExactInputRequest(
        kit.wallet,
        resolveSwapNetwork(input.network, kit.network),
        input,
      )
      return kit.swapExactInput(validated)
    },
  })
}

export function createSimpleSwapTool({ kit }: SunswapToolsDeps) {
  return defineSunswapTool({
    name: 'sunswap_swap',
    description:
      'Execute a token swap on SUN.IO via the Universal Router. Automatically finds the best route, handles Permit2 approval/signing, and broadcasts the transaction. SunKit 1.2.0 trusts the output token in the quote. Use sunswap_swap_exact_input when the output asset must be bound to an explicit route.',
    inputSchema: {
      tokenIn: z
        .string()
        .describe('Input token contract address (base58). Use TRX address for native TRX.'),
      tokenOut: z.string().describe('Output token contract address (base58).'),
      amountIn: z
        .string()
        .describe(
          "Amount of input token in raw units (e.g. '1000000' for 1 USDT with 6 decimals).",
        ),
      network: anyNetworkParam(),
      slippage: optionalSlippageParam(
        'Slippage tolerance as a decimal (e.g. 0.005 for 0.5%). Default: 0.005',
      ),
    },
    annotations: WRITE_ANNOTATIONS('SUNSwap Simple Swap'),
    errorPrefix: 'Error executing swap',
    execute: async (input) => kit.swap(input),
  })
}
