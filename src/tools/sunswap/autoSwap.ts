import { setTimeout as delay } from 'node:timers/promises'
import { AllowanceTransfer, PERMIT_TYPES } from '@sun-protocol/permit2-sdk'
import {
  ADDRESS_THIS,
  Address,
  CommandType,
  parseRouteAPIResponse,
  PoolType,
  RoutePlanner,
  TradePlanner,
  type RouterAPIResponse,
} from '@sun-protocol/universal-router-sdk'
import {
  MAINNET,
  NILE,
  SunPumpTokenState,
  WTRX_MAINNET,
  WTRX_NILE,
  type SunKit,
  type SwapParams,
  type SwapResult,
} from '@sun-protocol/sun-kit'
import { fetchFromUrl } from '../../utils/httpClient'
import { abiAddress, resolveSwapNetwork } from './swapValidation'

function rawSwapAmount(value: unknown): bigint {
  const digits = typeof value === 'string' && /^0*([1-9]\d{0,77})$/.exec(value)
  const amount = digits ? BigInt(digits[1]) : 0n
  if (amount === 0n || amount >= 1n << 256n)
    throw new Error('Expected a positive uint256 swap amount in raw units.')
  return amount
}

async function sunPumpSwap(
  kit: SunKit,
  tokenAddress: string,
  buy: boolean,
  amountIn: string,
  slippage: number,
  network: string,
): Promise<SwapResult | undefined> {
  const state = await kit.getSunPumpTokenState(tokenAddress, network).catch(() => undefined)
  if (state !== SunPumpTokenState.TRADING) return

  const trade = buy
    ? await kit.sunpumpBuy({ tokenAddress, trxAmount: amountIn, slippage, network })
    : await kit.sunpumpSell({ tokenAddress, tokenAmount: amountIn, slippage, network })
  const tx = trade.txResult as { txid?: string; transaction?: { txID?: string } }
  return {
    txid: tx.txid || tx.transaction?.txID || 'unknown',
    route: {
      amountIn: 'trxSpent' in trade ? trade.trxSpent : trade.tokensSold,
      amountOut: 'expectedTokens' in trade ? trade.expectedTokens : trade.expectedTrx,
      symbols: buy ? ['TRX', 'MEME'] : ['MEME', 'TRX'],
      poolVersions: ['sunpump'],
      impact: 'N/A',
    },
  }
}

export async function executeAutoSwap(kit: SunKit, input: SwapParams): Promise<SwapResult> {
  const network = resolveSwapNetwork(input.network, kit.network)
  const testnet = network === 'nile'
  const constants = testnet ? NILE : MAINNET
  const tokenIn = new Address(abiAddress(input.tokenIn))
  const tokenOut = new Address(abiAddress(input.tokenOut))
  const nativeIn = tokenIn.base58 === constants.trx
  if (tokenIn.Equal(tokenOut)) throw new Error('Swap requires two different assets.')
  const amount = rawSwapAmount(input.amountIn)
  if (nativeIn && amount > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error('Native input amount exceeds the supported range.')
  const slippage = input.slippage ?? 0.005
  if (!Number.isFinite(slippage) || slippage < 0 || slippage >= 1)
    throw new Error('Swap slippage must be in [0, 1).')
  const wallet = kit.wallet
  if (!wallet) throw new Error('Swap requires a wallet.')

  if (nativeIn || tokenOut.base58 === constants.trx) {
    const meme = nativeIn ? tokenOut : tokenIn
    const trade = await sunPumpSwap(
      kit,
      meme.base58,
      nativeIn,
      amount.toString(),
      slippage,
      network,
    )
    if (trade) return trade
  }

  if (!nativeIn && amount >= 1n << 160n) throw new Error('Input amount exceeds the Permit2 limit.')

  const url = new URL('/swap/routerUniversal', constants.routerApiUrl)
  url.search = new URLSearchParams({
    fromToken: tokenIn.base58,
    toToken: tokenOut.base58,
    amountIn: amount.toString(),
    typeList: '',
    maxCost: '3',
    includeUnverifiedV4Hook: 'true',
  }).toString()
  const response: RouterAPIResponse = JSON.parse(
    await fetchFromUrl(url.href, { allowPrivateUrls: false }),
  )
  const quote = response.data?.[0]
  if (response.code !== 0 || !quote) throw new Error('No route found for this swap.')
  if (
    !Array.isArray(quote.tokens) ||
    !Array.isArray(quote.poolVersions) ||
    quote.tokens.length < 2 ||
    quote.poolVersions.length !== quote.tokens.length - 1
  )
    throw new Error('Invalid swap route path.')
  const tokens = quote.tokens.map(abiAddress)
  if (
    tokens[0] !== tokenIn.hex ||
    tokens[tokens.length - 1] !== tokenOut.hex ||
    rawSwapAmount(quote.amountInRaw) !== amount
  )
    throw new Error('Swap route does not match the requested assets and input amount.')

  const quotedOutput = rawSwapAmount(quote.amountOutRaw)
  const route = parseRouteAPIResponse(
    { ...quote, tokens, amountInRaw: amount.toString(), amountOutRaw: quotedOutput.toString() },
    testnet,
    { slippage },
  )
  if (route.minimumAmountOut <= 0n) throw new Error('Swap route must guarantee a positive output.')
  const wrapped = testnet ? WTRX_NILE : WTRX_MAINNET
  for (const pool of route.pools) {
    if (!pool || pool.currency0.Equal(pool.currency1)) throw new Error('Invalid swap route pool.')
    // The wrap command has implicit currencies on chain.
    if (
      pool.type === PoolType.WTRX &&
      !(pool.currency0.isNative && pool.currency1.base58 === wrapped)
    )
      throw new Error('Invalid TRX wrapping route.')
  }
  const owner = await wallet.getAddress()
  route.recipient = new Address(abiAddress(owner))
  const swap = new TradePlanner([route])
  if (!nativeIn && route.pools[0].type === PoolType.WTRX) {
    // UNWRAP spends the router's balance, so fund a first-hop unwrap from this permit.
    swap.addCommand(CommandType.PERMIT2_TRANSFER_FROM, [tokenIn.hex, ADDRESS_THIS.hex, amount])
  }
  swap.encode()

  // The swap commands are final before the first approval or signature.
  const tronWeb = await wallet.getTronWeb(network)
  const permit = new RoutePlanner()
  const deadline = Math.floor(Date.now() / 1000) + 3600
  if (!nativeIn) {
    const permit2 = new AllowanceTransfer(tronWeb, constants.permit2, testnet)
    const { domain, permitSingle } = await permit2.generatePermitSignData(
      { owner, token: tokenIn.base58, amount, deadline: String(deadline) },
      constants.universalRouter,
      String(deadline),
    )
    await kit.ensureTokenAllowance({
      network,
      tokenAddress: tokenIn.base58,
      spender: constants.permit2,
      requiredAmount: amount.toString(),
    })
    // Match SunKit's wait for a new token allowance to propagate.
    await delay(3000)
    const signature = await wallet.signTypedData('PermitSingle', domain, PERMIT_TYPES, {
      ...permitSingle,
    })
    permit.addCommand(CommandType.PERMIT2_PERMIT, [permitSingle, `0x${signature}`])
  }
  const unsigned = await tronWeb.transactionBuilder.triggerSmartContract(
    constants.universalRouter,
    'execute(bytes,bytes[],uint256)',
    { callValue: nativeIn ? Number(amount) : 0, feeLimit: 500_000_000 },
    [
      { type: 'bytes', value: permit.commands + swap.commands.slice(2) },
      { type: 'bytes[]', value: [...permit.inputs, ...swap.inputs] },
      { type: 'uint256', value: deadline },
    ],
    owner,
  )
  const result = await wallet.signAndBroadcast({ ...unsigned }, network)
  const { amountIn, amountOut, symbols, poolVersions, impact } = quote
  return { txid: result.txid, route: { amountIn, amountOut, symbols, poolVersions, impact } }
}
