import { z } from 'zod'
import { getWalletAddress } from '../../wallet'
import {
  anyNetworkParam,
  defineSunswapTool,
  READ_ONLY_ANNOTATIONS,
  type SunswapToolsDeps,
} from './shared'

export function createWalletAddressTool() {
  return defineSunswapTool({
    name: 'sunswap_get_wallet_address',
    description: 'Get the active TRON wallet address for SUN.IO/SUNSWAP interactions.',
    inputSchema: {
      network: anyNetworkParam(),
    },
    annotations: READ_ONLY_ANNOTATIONS('SUNSwap Get Wallet Address', true),
    execute: async ({ network }) => {
      const address = await getWalletAddress()
      return {
        address,
        network: network || 'mainnet',
        message:
          'This is the TRON wallet address that will be used for SUN.IO/SUNSWAP transactions.',
      }
    },
  })
}

export function createBalancesTool({ kit }: SunswapToolsDeps) {
  return defineSunswapTool({
    name: 'sunswap_get_balances',
    description:
      'Get TRX and TRC20 balances for a wallet on TRON, useful for SUN.IO/SUNSWAP portfolio views.',
    inputSchema: {
      network: anyNetworkParam(),
      ownerAddress: z
        .string()
        .optional()
        .describe('Wallet address; if omitted, uses the active SUNSWAP wallet.'),
      tokens: z
        .array(
          z.object({
            type: z.enum(['TRX', 'TRC20']).describe('Asset type'),
            tokenAddress: z
              .string()
              .optional()
              .describe('Required for TRC20: token contract address'),
          }),
        )
        .describe(
          "Assets to query. Include at least one entry, e.g. [{ type: 'TRX' }] or TRC20 tokens.",
        ),
    },
    annotations: READ_ONLY_ANNOTATIONS('SUNSwap Get Balances'),
    errorPrefix: 'Error getting balances',
    execute: async ({ network, ownerAddress, tokens }) =>
      kit.getBalances({
        network,
        ownerAddress,
        tokens: tokens.map((t) => ({
          address: ownerAddress || '',
          type: t.type,
          tokenAddress: t.tokenAddress,
        })),
      }),
  })
}

export function createTokenPriceTool({ api }: SunswapToolsDeps) {
  return defineSunswapTool({
    name: 'sunswap_get_token_price',
    description:
      'Get latest token prices from SUN.IO / SUNSWAP public API using token addresses and/or symbols.',
    inputSchema: {
      tokenAddress: z
        .string()
        .optional()
        .describe('Comma-separated TRON token addresses, e.g. TR7N...,TXYZ...'),
      symbol: z.string().optional().describe('Comma-separated token symbols, e.g. SUN,TRX,USDT'),
    },
    annotations: READ_ONLY_ANNOTATIONS('SUNSwap Get Token Price'),
    errorPrefix: 'Error fetching token price',
    execute: async ({ tokenAddress, symbol }) => api.getPrice({ tokenAddress, symbol }),
  })
}
