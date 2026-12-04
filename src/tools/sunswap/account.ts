import { z } from 'zod'
import {
  anyNetworkParam,
  defineSunswapTool,
  instanceWalletAddress,
  READ_ONLY_ANNOTATIONS,
  type SunswapToolsDeps,
} from './shared'

export function createWalletAddressTool({ kit }: SunswapToolsDeps) {
  return defineSunswapTool({
    name: 'sunswap_get_wallet_address',
    description: 'Get the active TRON wallet address for SUN.IO/SUNSWAP interactions.',
    inputSchema: {
      network: anyNetworkParam(),
    },
    annotations: READ_ONLY_ANNOTATIONS('SUNSwap Get Wallet Address', true),
    errorPrefix: 'Error getting wallet address',
    execute: async ({ network }) => {
      const address = await instanceWalletAddress(kit.wallet)
      return {
        address,
        network: network || kit.network,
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
        .min(1)
        .describe(
          "Assets to query. Include at least one entry, e.g. [{ type: 'TRX' }] or TRC20 tokens.",
        ),
    },
    annotations: READ_ONLY_ANNOTATIONS('SUNSwap Get Balances'),
    errorPrefix: 'Error getting balances',
    execute: async ({ network, ownerAddress, tokens }) => {
      for (const token of tokens) {
        if (token.type === 'TRC20' && !token.tokenAddress?.trim()) {
          throw new Error('tokenAddress is required when token type is TRC20.')
        }
      }
      const resolvedOwner =
        ownerAddress?.trim() || (kit.wallet ? (await kit.wallet.getAddress())?.trim() : '') || ''
      return kit.getBalances({
        network,
        ownerAddress: ownerAddress?.trim() || undefined,
        tokens: tokens.map((t) => ({
          address: resolvedOwner,
          type: t.type,
          tokenAddress: t.tokenAddress?.trim() || undefined,
        })),
      })
    },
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
    execute: async ({ tokenAddress, symbol }) => {
      if (!tokenAddress?.trim() && !symbol?.trim()) {
        throw new Error('Provide at least one of tokenAddress or symbol.')
      }
      return api.getPrice({ tokenAddress, symbol })
    },
  })
}
