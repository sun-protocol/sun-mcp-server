import { z } from 'zod'
import type { TokenBalanceResult } from '@sun-protocol/sun-kit'
import { abiAddress } from './swapValidation'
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

const MAX_BALANCE_ASSETS = 16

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
        .max(MAX_BALANCE_ASSETS)
        .describe("Query 1 to 16 assets, e.g. [{ type: 'TRX' }] or TRC20 tokens."),
    },
    annotations: READ_ONLY_ANNOTATIONS('SUNSwap Get Balances'),
    errorPrefix: 'Error getting balances',
    execute: async ({ network, ownerAddress, tokens }) => {
      if (tokens.length < 1 || tokens.length > MAX_BALANCE_ASSETS) {
        throw new Error(`Query between 1 and ${MAX_BALANCE_ASSETS} assets at a time.`)
      }
      const assets = tokens.map(({ type, tokenAddress }) => {
        const address = tokenAddress?.trim()
        if (type === 'TRC20' && !address) throw new Error('tokenAddress is required for TRC20.')
        return { type, tokenAddress: address, key: type === 'TRX' ? 'TRX' : abiAddress(address) }
      })
      const deadline = AbortSignal.timeout(30_000)
      const owner = ownerAddress?.trim() || (await kit.wallet?.getAddress())?.trim()
      if (!owner) throw new Error('ownerAddress is required when no wallet is configured.')
      const balances = new Map<string, TokenBalanceResult>()
      const results = []
      for (const { type, tokenAddress, key } of assets) {
        deadline.throwIfAborted()
        let balance = balances.get(key)
        if (!balance) {
          // SunKit does not accept an AbortSignal. Await the active read before releasing the slot.
          const [result] = await kit.getBalances({
            network,
            ownerAddress: owner,
            tokens: [
              {
                type,
                address: owner,
                tokenAddress: type === 'TRC20' ? `41${key.slice(2)}` : undefined,
              },
            ],
          })
          deadline.throwIfAborted()
          balance = result
          balances.set(key, result)
        }
        results.push(type === 'TRC20' ? { ...balance, tokenAddress } : balance)
      }
      return results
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
