import { z } from 'zod'
import type { RegisterToolFn } from '../types'
import type { SunKit, SunAPI } from '@sun-protocol/sun-kit'
import { getWalletAddress } from '../wallet'

export interface SunswapToolsDeps {
  api: SunAPI
  kit: SunKit
}

const NATIVE_TRX_ADDRESSES: ReadonlySet<string> = new Set([
  'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb',
  '0x0000000000000000000000000000000000000000',
])

type SwapRouterKind = 'smart' | 'v2' | 'v3'

const ALLOWED_SWAP_ROUTERS_BY_NETWORK: Record<
  'mainnet' | 'nile',
  ReadonlyMap<string, SwapRouterKind>
> = {
  mainnet: new Map<string, SwapRouterKind>([
    ['TCFNp179Lg46D16zKoumd4Poa2WFFdtqYj', 'smart'], // SUNSwap SmartExchangeRouter
    ['TQAvWQpT9H916GckwWDJNhYZvQMkuRL7PN', 'v3'], // SUNSwap V3 SwapRouter
    ['TNJVzGqKBWkJxJB5XYSqGAwUTV15U24pPq', 'v2'], // SUNSwap V2 Router (sun-kit)
    ['TKzxdSv2FZKQrEqkKVgp5DcwEXBEKMg2Ax', 'v2'], // SUNSwap V2 Router
  ]),
  nile: new Map<string, SwapRouterKind>([
    ['TB6xBCixqRPUSKiXb45ky1GhChFJ7qrfFj', 'smart'], // SUNSwap Nile SmartExchangeRouter
    ['TFVisXFaijZfeyeSjCEVkHfex7HGdTxzF9', 'smart'], // SUNSwap Nile SmartExchangeRouter
    ['TMn1qrmYUMSTXo9babrJLzepKZoPC7M6Sy', 'v2'], // SUNSwap Nile V2 Router
  ]),
}

const V2_TOKEN_IN_SWAP_FUNCTIONS: ReadonlySet<string> = new Set([
  'swapExactTokensForTokens',
  'swapExactTokensForTokensSupportingFeeOnTransferTokens',
  'swapExactTokensForTRX',
  'swapExactTokensForTRXSupportingFeeOnTransferTokens',
  'swapExactTokensForETH',
  'swapExactTokensForETHSupportingFeeOnTransferTokens',
])

const V2_TRX_IN_SWAP_FUNCTIONS: ReadonlySet<string> = new Set([
  'swapExactTRXForTokens',
  'swapExactTRXForTokensSupportingFeeOnTransferTokens',
  'swapExactETHForTokens',
  'swapExactETHForTokensSupportingFeeOnTransferTokens',
])

const CANONICAL_SWAP_SELECTORS: Readonly<Record<string, string>> = {
  swapExactInput:
    'swapExactInput(address[],string[],uint256[],uint24[],(uint256,uint256,address,uint256))',
  exactInput: 'exactInput((bytes,address,uint256,uint256,uint256))',
  exactInputSingle:
    'exactInputSingle((address,address,uint24,address,uint256,uint256,uint256,uint160))',
  swapExactTokensForTokens: 'swapExactTokensForTokens(uint256,uint256,address[],address,uint256)',
  swapExactTokensForTokensSupportingFeeOnTransferTokens:
    'swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256,uint256,address[],address,uint256)',
  swapExactTokensForTRX: 'swapExactTokensForTRX(uint256,uint256,address[],address,uint256)',
  swapExactTokensForTRXSupportingFeeOnTransferTokens:
    'swapExactTokensForTRXSupportingFeeOnTransferTokens(uint256,uint256,address[],address,uint256)',
  swapExactTokensForETH: 'swapExactTokensForETH(uint256,uint256,address[],address,uint256)',
  swapExactTokensForETHSupportingFeeOnTransferTokens:
    'swapExactTokensForETHSupportingFeeOnTransferTokens(uint256,uint256,address[],address,uint256)',
  swapExactTRXForTokens: 'swapExactTRXForTokens(uint256,address[],address,uint256)',
  swapExactTRXForTokensSupportingFeeOnTransferTokens:
    'swapExactTRXForTokensSupportingFeeOnTransferTokens(uint256,address[],address,uint256)',
  swapExactETHForTokens: 'swapExactETHForTokens(uint256,address[],address,uint256)',
  swapExactETHForTokensSupportingFeeOnTransferTokens:
    'swapExactETHForTokensSupportingFeeOnTransferTokens(uint256,address[],address,uint256)',
}

function normalizeSwapRouterNetwork(network?: string): 'mainnet' | 'nile' {
  const raw = (network ?? 'mainnet').trim().toLowerCase()
  if (!raw || raw === 'mainnet' || raw === 'tron' || raw === 'trx' || raw === 'tron:728126428') {
    return 'mainnet'
  }
  if (raw === 'nile' || raw === 'testnet' || raw === 'tron:3448148188') {
    return 'nile'
  }
  throw new Error(`Unsupported network "${network}". Supported networks: mainnet, nile.`)
}

function parseUintValue(value: unknown, fieldName: string): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) {
      throw new Error(`${fieldName} must be a non-negative integer.`)
    }
    return value
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`${fieldName} must be a non-negative safe integer.`)
    }
    return BigInt(value)
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(`${fieldName} must be a non-negative integer string.`)
    }
    return BigInt(trimmed)
  }
  throw new Error(`${fieldName} must be a non-negative integer.`)
}

function assertNonEmptyAddressArray(value: unknown, fieldName: string, minLength = 2): string[] {
  if (!Array.isArray(value) || value.length < minLength) {
    throw new Error(`${fieldName} must be an array of at least ${minLength} token addresses.`)
  }
  return value.map((entry, idx) => {
    if (typeof entry !== 'string' || !entry.trim()) {
      throw new Error(`${fieldName}[${idx}] must be a non-empty address string.`)
    }
    return entry.trim()
  })
}

function assertRecipientMatchesActiveWallet(recipient: unknown, activeWalletAddress: string): void {
  if (typeof recipient !== 'string' || !recipient.trim()) {
    throw new Error('Swap recipient address must be a non-empty string.')
  }
  if (recipient.trim() !== activeWalletAddress) {
    throw new Error(
      `Swap recipient "${recipient.trim()}" must match the active wallet address "${activeWalletAddress}".`,
    )
  }
}

function expandAbiInputType(input: unknown): string {
  if (!input || typeof input !== 'object') {
    throw new Error('Invalid ABI input definition.')
  }
  const typed = input as { type?: unknown; components?: unknown[] }
  if (typeof typed.type !== 'string' || !typed.type) {
    throw new Error('ABI input is missing a valid type.')
  }
  if (typed.type === 'tuple' && Array.isArray(typed.components)) {
    return `(${typed.components.map((component) => expandAbiInputType(component)).join(',')})`
  }
  if (typed.type === 'tuple[]' && Array.isArray(typed.components)) {
    return `(${typed.components.map((component) => expandAbiInputType(component)).join(',')})[]`
  }
  return typed.type
}

function validateAndFilterSwapAbi(
  abi: unknown[] | undefined,
  functionName: string,
): unknown[] | undefined {
  if (abi === undefined) {
    return undefined
  }
  if (!Array.isArray(abi) || abi.length === 0) {
    throw new Error('Provided router ABI must be a non-empty array when specified.')
  }
  const expectedSelector = CANONICAL_SWAP_SELECTORS[functionName]
  const matchingEntries = abi.filter((entry) => {
    if (!entry || typeof entry !== 'object') return false
    const record = entry as { type?: string; name?: string }
    return (record.type ?? 'function') === 'function' && record.name === functionName
  })
  if (matchingEntries.length !== 1) {
    throw new Error(
      `Provided router ABI must contain exactly one function entry for "${functionName}".`,
    )
  }
  const entry = matchingEntries[0] as {
    inputs?: unknown[]
    stateMutability?: string
    constant?: boolean
  }
  if (
    entry.constant === true ||
    entry.stateMutability === 'view' ||
    entry.stateMutability === 'pure'
  ) {
    throw new Error(`ABI entry for "${functionName}" cannot be view/pure.`)
  }
  const paramTypes = (Array.isArray(entry.inputs) ? entry.inputs : [])
    .map((item) => expandAbiInputType(item))
    .join(',')
  const actualSelector = `${functionName}(${paramTypes})`
  if (actualSelector !== expectedSelector) {
    throw new Error(
      `ABI signature "${actualSelector}" does not match canonical signature "${expectedSelector}".`,
    )
  }
  return [matchingEntries[0]]
}

async function validateSwapExactInputRequest(input: {
  network?: string
  routerAddress: string
  functionName?: string
  args: unknown[]
  value?: string
  abi?: unknown[]
}): Promise<{
  network: 'mainnet' | 'nile'
  routerAddress: string
  functionName: string
  args: unknown[]
  value?: string
  abi?: unknown[]
}> {
  const network = normalizeSwapRouterNetwork(input.network)
  const routerAddress = input.routerAddress.trim()
  const routerKind = ALLOWED_SWAP_ROUTERS_BY_NETWORK[network].get(routerAddress)
  if (!routerKind) {
    throw new Error(
      `Router address "${routerAddress}" is not an allowed official SUNSwap swap router on ${network}.`,
    )
  }

  const functionName = (input.functionName ?? 'swapExactInput').trim()
  if (routerKind === 'smart' && functionName !== 'swapExactInput') {
    throw new Error(
      `Function "${functionName}" is not allowed on SUNSwap SmartExchangeRouter; expected "swapExactInput".`,
    )
  }
  if (routerKind === 'v3' && functionName !== 'exactInput' && functionName !== 'exactInputSingle') {
    throw new Error(
      `Function "${functionName}" is not allowed on SUNSwap V3 SwapRouter; expected "exactInput" or "exactInputSingle".`,
    )
  }
  if (
    routerKind === 'v2' &&
    !V2_TOKEN_IN_SWAP_FUNCTIONS.has(functionName) &&
    !V2_TRX_IN_SWAP_FUNCTIONS.has(functionName)
  ) {
    throw new Error(
      `Function "${functionName}" is not an allowed exact-input swap function on SUNSwap V2 Router.`,
    )
  }

  if (!Array.isArray(input.args)) {
    throw new Error('Swap arguments (args) must be an array.')
  }

  const rawValue = input.value?.trim()
  const callValue =
    rawValue !== undefined && rawValue !== '' ? parseUintValue(rawValue, 'value') : 0n

  const activeWalletAddress = (await getWalletAddress())?.trim()
  if (!activeWalletAddress) {
    throw new Error('Unable to resolve active wallet address for swap recipient verification.')
  }

  if (routerKind === 'smart') {
    if (input.args.length !== 5) {
      throw new Error(
        'swapExactInput requires exactly 5 arguments: [path, poolVersion, versionLen, fees, data].',
      )
    }
    const [rawPath, rawPoolVersion, rawVersionLen, rawFees, rawData] = input.args
    const path = assertNonEmptyAddressArray(rawPath, 'args[0] (path)', 2)
    if (
      !Array.isArray(rawPoolVersion) ||
      rawPoolVersion.length === 0 ||
      rawPoolVersion.some((v) => typeof v !== 'string' || !v.trim())
    ) {
      throw new Error('args[1] (poolVersion) must be a non-empty string array.')
    }
    if (!Array.isArray(rawVersionLen) || rawVersionLen.length === 0) {
      throw new Error('args[2] (versionLen) must be a non-empty integer array.')
    }
    rawVersionLen.forEach((v, idx) => parseUintValue(v, `args[2][${idx}]`))
    if (!Array.isArray(rawFees)) {
      throw new Error('args[3] (fees) must be an integer array.')
    }
    rawFees.forEach((v, idx) => parseUintValue(v, `args[3][${idx}]`))

    let amountIn: bigint
    let recipient: unknown
    if (Array.isArray(rawData)) {
      if (rawData.length !== 4) {
        throw new Error(
          'args[4] (SwapData tuple) must have 4 elements: [amountIn, amountOutMin, to, deadline].',
        )
      }
      amountIn = parseUintValue(rawData[0], 'args[4][0] (amountIn)')
      parseUintValue(rawData[1], 'args[4][1] (amountOutMin)')
      recipient = rawData[2]
      if (parseUintValue(rawData[3], 'args[4][3] (deadline)') <= 0n) {
        throw new Error('args[4][3] (deadline) must be greater than 0.')
      }
    } else if (rawData && typeof rawData === 'object') {
      const dataObj = rawData as Record<string, unknown>
      amountIn = parseUintValue(dataObj.amountIn, 'args[4].amountIn')
      parseUintValue(dataObj.amountOutMin, 'args[4].amountOutMin')
      recipient = dataObj.to
      if (parseUintValue(dataObj.deadline, 'args[4].deadline') <= 0n) {
        throw new Error('args[4].deadline must be greater than 0.')
      }
    } else {
      throw new Error('args[4] (data) must be a SwapData tuple array or object.')
    }

    if (amountIn <= 0n) {
      throw new Error('Swap amountIn must be greater than 0.')
    }
    assertRecipientMatchesActiveWallet(recipient, activeWalletAddress)

    const isNativeTrxIn = NATIVE_TRX_ADDRESSES.has(path[0])
    if (isNativeTrxIn) {
      if (callValue !== amountIn) {
        throw new Error(
          `Attached TRX value (${callValue.toString()}) must equal SwapData.amountIn (${amountIn.toString()}) for native TRX input.`,
        )
      }
    } else if (callValue > 0n) {
      throw new Error('Attached TRX value must be 0 when swapping from a TRC20 token.')
    }
  } else if (routerKind === 'v2') {
    if (V2_TOKEN_IN_SWAP_FUNCTIONS.has(functionName)) {
      if (input.args.length !== 5) {
        throw new Error(
          `${functionName} requires 5 arguments: [amountIn, amountOutMin, path, to, deadline].`,
        )
      }
      if (parseUintValue(input.args[0], 'args[0] (amountIn)') <= 0n) {
        throw new Error('args[0] (amountIn) must be greater than 0.')
      }
      parseUintValue(input.args[1], 'args[1] (amountOutMin)')
      assertNonEmptyAddressArray(input.args[2], 'args[2] (path)', 2)
      assertRecipientMatchesActiveWallet(input.args[3], activeWalletAddress)
      if (parseUintValue(input.args[4], 'args[4] (deadline)') <= 0n) {
        throw new Error('args[4] (deadline) must be greater than 0.')
      }
      if (callValue > 0n) {
        throw new Error(`Attached TRX value must be 0 for token-input function "${functionName}".`)
      }
    } else {
      if (input.args.length !== 4) {
        throw new Error(`${functionName} requires 4 arguments: [amountOutMin, path, to, deadline].`)
      }
      parseUintValue(input.args[0], 'args[0] (amountOutMin)')
      assertNonEmptyAddressArray(input.args[1], 'args[1] (path)', 2)
      assertRecipientMatchesActiveWallet(input.args[2], activeWalletAddress)
      if (parseUintValue(input.args[3], 'args[3] (deadline)') <= 0n) {
        throw new Error('args[3] (deadline) must be greater than 0.')
      }
      if (callValue <= 0n) {
        throw new Error(`Attached TRX value must be greater than 0 for "${functionName}".`)
      }
    }
  } else {
    if (input.args.length !== 1) {
      throw new Error(`${functionName} requires exactly 1 tuple argument.`)
    }
    const rawParams = input.args[0]
    let recipient: unknown
    let amountIn: bigint
    if (functionName === 'exactInput') {
      if (Array.isArray(rawParams)) {
        if (rawParams.length !== 5) {
          throw new Error(
            'exactInput tuple requires 5 elements: [path, recipient, deadline, amountIn, amountOutMinimum].',
          )
        }
        if (typeof rawParams[0] !== 'string' || !rawParams[0].trim()) {
          throw new Error('exactInput path must be a non-empty encoded bytes string.')
        }
        recipient = rawParams[1]
        if (parseUintValue(rawParams[2], 'deadline') <= 0n) {
          throw new Error('deadline must be greater than 0.')
        }
        amountIn = parseUintValue(rawParams[3], 'amountIn')
        parseUintValue(rawParams[4], 'amountOutMinimum')
      } else if (rawParams && typeof rawParams === 'object') {
        const obj = rawParams as Record<string, unknown>
        if (typeof obj.path !== 'string' || !obj.path.trim()) {
          throw new Error('exactInput path must be a non-empty encoded bytes string.')
        }
        recipient = obj.recipient
        if (parseUintValue(obj.deadline, 'deadline') <= 0n) {
          throw new Error('deadline must be greater than 0.')
        }
        amountIn = parseUintValue(obj.amountIn, 'amountIn')
        parseUintValue(obj.amountOutMinimum, 'amountOutMinimum')
      } else {
        throw new Error('exactInput argument must be a tuple array or object.')
      }
    } else {
      if (Array.isArray(rawParams)) {
        if (rawParams.length !== 8) {
          throw new Error(
            'exactInputSingle tuple requires 8 elements: [tokenIn, tokenOut, fee, recipient, deadline, amountIn, amountOutMinimum, sqrtPriceLimitX96].',
          )
        }
        assertNonEmptyAddressArray([rawParams[0], rawParams[1]], 'tokenIn/tokenOut', 2)
        parseUintValue(rawParams[2], 'fee')
        recipient = rawParams[3]
        if (parseUintValue(rawParams[4], 'deadline') <= 0n) {
          throw new Error('deadline must be greater than 0.')
        }
        amountIn = parseUintValue(rawParams[5], 'amountIn')
        parseUintValue(rawParams[6], 'amountOutMinimum')
        parseUintValue(rawParams[7], 'sqrtPriceLimitX96')
      } else if (rawParams && typeof rawParams === 'object') {
        const obj = rawParams as Record<string, unknown>
        assertNonEmptyAddressArray([obj.tokenIn, obj.tokenOut], 'tokenIn/tokenOut', 2)
        parseUintValue(obj.fee, 'fee')
        recipient = obj.recipient
        if (parseUintValue(obj.deadline, 'deadline') <= 0n) {
          throw new Error('deadline must be greater than 0.')
        }
        amountIn = parseUintValue(obj.amountIn, 'amountIn')
        parseUintValue(obj.amountOutMinimum, 'amountOutMinimum')
        parseUintValue(obj.sqrtPriceLimitX96, 'sqrtPriceLimitX96')
      } else {
        throw new Error('exactInputSingle argument must be a tuple array or object.')
      }
    }

    if (amountIn <= 0n) {
      throw new Error('Swap amountIn must be greater than 0.')
    }
    assertRecipientMatchesActiveWallet(recipient, activeWalletAddress)
    if (callValue > 0n && callValue !== amountIn) {
      throw new Error(
        `Attached TRX value (${callValue.toString()}) must equal amountIn (${amountIn.toString()}) when attaching TRX.`,
      )
    }
  }

  const validatedAbi = validateAndFilterSwapAbi(input.abi, functionName)

  return {
    network,
    routerAddress,
    functionName,
    args: input.args,
    value: callValue > 0n ? callValue.toString() : undefined,
    abi: validatedAbi,
  }
}

const ALLOWED_V2_ROUTERS_BY_NETWORK: Record<'mainnet' | 'nile', ReadonlySet<string>> = {
  mainnet: new Set([
    'TNJVzGqKBWkJxJB5XYSqGAwUTV15U24pPq', // SUNSwap V2 Router (sun-kit)
    'TKzxdSv2FZKQrEqkKVgp5DcwEXBEKMg2Ax', // SUNSwap V2 Router
  ]),
  nile: new Set([
    'TMn1qrmYUMSTXo9babrJLzepKZoPC7M6Sy', // SUNSwap Nile V2 Router
  ]),
}

const ALLOWED_V3_POSITION_MANAGERS_BY_NETWORK: Record<'mainnet' | 'nile', ReadonlySet<string>> = {
  mainnet: new Set([
    'TLSWrv7eC1AZCXkRjpqMZUmvgd99cj7pPF', // SUNSwap V3 NonfungiblePositionManager
  ]),
  nile: new Set([
    'TPQzqHbCzQfoVdAV6bLwGDos8Lk2UjXz2R', // SUNSwap Nile V3 NonfungiblePositionManager
  ]),
}

function validateAllowedV2Router(
  networkInput: string | undefined,
  routerAddressInput: string,
): { network: 'mainnet' | 'nile'; routerAddress: string } {
  const network = normalizeSwapRouterNetwork(networkInput)
  const routerAddress = routerAddressInput.trim()
  if (!ALLOWED_V2_ROUTERS_BY_NETWORK[network].has(routerAddress)) {
    throw new Error(
      `Router address "${routerAddress}" is not an allowed official SUNSwap V2 Router on ${network}.`,
    )
  }
  return { network, routerAddress }
}

function validateAllowedV3PositionManager(
  networkInput: string | undefined,
  positionManagerAddressInput: string,
): { network: 'mainnet' | 'nile'; positionManagerAddress: string } {
  const network = normalizeSwapRouterNetwork(networkInput)
  const positionManagerAddress = positionManagerAddressInput.trim()
  if (!ALLOWED_V3_POSITION_MANAGERS_BY_NETWORK[network].has(positionManagerAddress)) {
    throw new Error(
      `Position manager address "${positionManagerAddress}" is not an allowed official SUNSwap V3 NonfungiblePositionManager on ${network}.`,
    )
  }
  return { network, positionManagerAddress }
}

async function resolveAndValidateOptionalRecipient(
  recipientInput: string | undefined,
): Promise<string | undefined> {
  if (recipientInput === undefined) {
    return undefined
  }
  const trimmed = recipientInput.trim()
  if (!trimmed) {
    return undefined
  }
  const activeWalletAddress = (await getWalletAddress())?.trim()
  if (!activeWalletAddress) {
    throw new Error('Unable to resolve active wallet address for recipient verification.')
  }
  if (trimmed !== activeWalletAddress) {
    throw new Error(
      `Recipient "${trimmed}" must match the active wallet address "${activeWalletAddress}".`,
    )
  }
  return trimmed
}

function serializeContractResult(result: unknown): string {
  return JSON.stringify(
    { result },
    (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
    2,
  )
}

export function registerSunswapTools(registerTool: RegisterToolFn, deps: SunswapToolsDeps): void {
  const { api, kit } = deps

  registerTool(
    'sunswap_get_wallet_address',
    {
      description: 'Get the active TRON wallet address for SUN.IO/SUNSWAP interactions.',
      inputSchema: {
        network: z
          .string()
          .optional()
          .describe('TRON network: mainnet, nile, or shasta (default: mainnet)'),
      },
      annotations: {
        title: 'SUNSwap Get Wallet Address',
        readOnlyHint: true,
        requiresWallet: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ network }: { network?: string }) => {
      const address = await getWalletAddress()
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                address,
                network: network || 'mainnet',
                message:
                  'This is the TRON wallet address that will be used for SUN.IO/SUNSWAP transactions.',
              },
              null,
              2,
            ),
          },
        ],
      }
    },
  )

  registerTool(
    'sunswap_v3_collect',
    {
      description:
        'Collect accrued fees from an existing SUNSWAP V3-style position. Before executing, estimates claimable fees via a read-only collect call.',
      inputSchema: {
        network: z
          .string()
          .optional()
          .describe('TRON network: mainnet, nile, or shasta (default: mainnet)'),
        positionManagerAddress: z
          .string()
          .describe('SUNSWAP V3 NonfungiblePositionManager contract address.'),
        abi: z
          .array(z.any())
          .optional()
          .describe('Optional position manager ABI; if omitted, TronWeb will attempt to infer it.'),
        tokenId: z.string().describe('Token ID of the V3 position NFT.'),
        recipient: z
          .string()
          .optional()
          .describe(
            'Recipient of collected fees. If omitted, defaults to the active wallet address.',
          ),
      },
      annotations: {
        title: 'SUNSwap V3 Collect Fees',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input: {
      network?: string
      positionManagerAddress: string
      abi?: any[]
      tokenId: string
      recipient?: string
    }) => {
      try {
        const { network, positionManagerAddress } = validateAllowedV3PositionManager(
          input.network,
          input.positionManagerAddress,
        )
        const recipient = await resolveAndValidateOptionalRecipient(input.recipient)
        const result = await kit.collectPositionV3({
          ...input,
          network,
          positionManagerAddress,
          recipient,
        })

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error collecting V3 fees: ${
                error instanceof Error ? error.message : String(error)
              }`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  // 1. Account balances (TRX / TRC20)
  registerTool(
    'sunswap_get_balances',
    {
      description:
        'Get TRX and TRC20 balances for a wallet on TRON, useful for SUN.IO/SUNSWAP portfolio views.',
      inputSchema: {
        network: z
          .string()
          .optional()
          .describe('TRON network: mainnet, nile, or shasta (default: mainnet)'),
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
      annotations: {
        title: 'SUNSwap Get Balances',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({
      network,
      ownerAddress,
      tokens,
    }: {
      network?: string
      ownerAddress?: string
      tokens: { type: 'TRX' | 'TRC20'; tokenAddress?: string }[]
    }) => {
      try {
        const result = await kit.getBalances({
          network,
          ownerAddress,
          tokens: tokens.map((t) => ({
            address: ownerAddress || '',
            type: t.type,
            tokenAddress: t.tokenAddress,
          })),
        })

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error getting balances: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  // 2. Quote for exact input swaps via smart router
  registerTool(
    'sunswap_quote_exact_input',
    {
      description:
        'Estimate SUNSWAP smart router swap results (exact input) by calling its quote/view function.',
      inputSchema: {
        network: z
          .string()
          .optional()
          .describe('TRON network: mainnet, nile, or shasta (default: mainnet)'),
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
        abi: z
          .array(z.any())
          .optional()
          .describe('Optional router ABI; if omitted, TronWeb will attempt to infer it.'),
      },
      annotations: {
        title: 'SUNSwap Quote Exact Input',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input: {
      network?: string
      routerAddress: string
      functionName?: string
      args: any[]
      abi?: any[]
    }) => {
      try {
        const result = await kit.quoteExactInput({
          network: input.network,
          routerAddress: input.routerAddress,
          functionName: input.functionName,
          args: input.args,
          abi: input.abi,
        })

        return {
          content: [
            {
              type: 'text',
              text: serializeContractResult(result),
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error quoting swap: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  // 3. Smart router swapExactInput (state-changing)
  registerTool(
    'sunswap_swap_exact_input',
    {
      description:
        'Execute SUNSWAP smart router swapExactInput (or equivalent) using the pattern: get params -> build unsigned tx -> wallet sign -> broadcast.',
      inputSchema: {
        network: z
          .string()
          .optional()
          .describe('TRON network: mainnet, nile, or shasta (default: mainnet)'),
        routerAddress: z.string().describe('Smart router contract address.'),
        functionName: z
          .string()
          .optional()
          .describe('Swap function name on the router (default: swapExactInput).'),
        args: z
          .array(z.any())
          .describe('Arguments passed to the router swap function, in ABI order.'),
        value: z
          .string()
          .optional()
          .describe('Optional TRX amount in Sun to attach as call value.'),
        abi: z
          .array(z.any())
          .optional()
          .describe('Optional router ABI; if omitted, TronWeb will attempt to infer it.'),
      },
      annotations: {
        title: 'SUNSwap Router SwapExactInput',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input: {
      network?: string
      routerAddress: string
      functionName?: string
      args: any[]
      value?: string
      abi?: any[]
    }) => {
      try {
        const validated = await validateSwapExactInputRequest(input)
        const txResult = await kit.swapExactInput(validated)

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(txResult, null, 2),
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error executing swapExactInput: ${
                error instanceof Error ? error.message : String(error)
              }`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  // 4. Token price via SUN.IO API
  registerTool(
    'sunswap_get_token_price',
    {
      description:
        'Get latest token prices from SUN.IO / SUNSWAP public API using token addresses and/or symbols.',
      inputSchema: {
        tokenAddress: z
          .string()
          .optional()
          .describe('Comma-separated TRON token addresses, e.g. TR7N...,TXYZ...'),
        symbol: z.string().optional().describe('Comma-separated token symbols, e.g. SUN,TRX,USDT'),
      },
      annotations: {
        title: 'SUNSwap Get Token Price',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (input: { tokenAddress?: string; symbol?: string }) => {
      try {
        const result = await api.getPrice({
          tokenAddress: input.tokenAddress,
          symbol: input.symbol,
        })

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error fetching token price: ${
                error instanceof Error ? error.message : String(error)
              }`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  // 5. SUNSWAP V2 liquidity management
  registerTool(
    'sunswap_v2_add_liquidity',
    {
      description:
        'Add liquidity to a SUNSWAP V2-style pool. If tokenA or tokenB is native TRX (T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb), addLiquidityETH is used automatically; otherwise addLiquidity(tokenA, tokenB, ...) is used.',
      inputSchema: {
        network: z
          .string()
          .optional()
          .describe('TRON network: mainnet, nile, or shasta (default: mainnet)'),
        routerAddress: z.string().describe('SUNSWAP V2 router contract address.'),
        abi: z
          .array(z.any())
          .optional()
          .describe('Optional router ABI; if omitted, TronWeb will attempt to infer it.'),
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
        deadline: z
          .union([z.string(), z.number()])
          .optional()
          .describe(
            'Unix timestamp deadline for the transaction. If omitted, defaults to now + 30 minutes.',
          ),
      },
      annotations: {
        title: 'SUNSwap V2 Add Liquidity',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input: {
      network?: string
      routerAddress: string
      abi?: any[]
      tokenA: string
      tokenB: string
      amountADesired: string
      amountBDesired: string
      amountAMin?: string
      amountBMin?: string
      to?: string
      deadline?: string | number
    }) => {
      try {
        const { network, routerAddress } = validateAllowedV2Router(
          input.network,
          input.routerAddress,
        )
        const to = await resolveAndValidateOptionalRecipient(input.to)
        const txResult = await kit.addLiquidityV2({
          ...input,
          network,
          routerAddress,
          to,
        })

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(txResult, null, 2),
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error adding V2 liquidity: ${
                error instanceof Error ? error.message : String(error)
              }`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  registerTool(
    'sunswap_v2_remove_liquidity',
    {
      description:
        'Remove liquidity from a SUNSWAP V2-style pool. If tokenA or tokenB is native TRX (T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb), removeLiquidityETH is used automatically; otherwise removeLiquidity(...) is used.',
      inputSchema: {
        network: z
          .string()
          .optional()
          .describe('TRON network: mainnet, nile, or shasta (default: mainnet)'),
        routerAddress: z.string().describe('SUNSWAP V2 router contract address.'),
        abi: z
          .array(z.any())
          .optional()
          .describe('Optional router ABI; if omitted, TronWeb will attempt to infer it.'),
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
        deadline: z
          .union([z.string(), z.number()])
          .optional()
          .describe(
            'Unix timestamp deadline for the transaction. If omitted, defaults to now + 30 minutes.',
          ),
      },
      annotations: {
        title: 'SUNSwap V2 Remove Liquidity',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input: {
      network?: string
      routerAddress: string
      abi?: any[]
      tokenA: string
      tokenB: string
      liquidity: string
      amountAMin?: string
      amountBMin?: string
      to?: string
      deadline?: string | number
    }) => {
      try {
        const { network, routerAddress } = validateAllowedV2Router(
          input.network,
          input.routerAddress,
        )
        const to = await resolveAndValidateOptionalRecipient(input.to)
        const txResult = await kit.removeLiquidityV2({
          ...input,
          network,
          routerAddress,
          to,
        })

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(txResult, null, 2),
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error removing V2 liquidity: ${
                error instanceof Error ? error.message : String(error)
              }`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  // 6. SUNSWAP V3 liquidity positions
  registerTool(
    'sunswap_v3_mint_position',
    {
      description:
        'Mint a new SUNSWAP V3 concentrated liquidity position. Supports auto-compute: if fee is omitted, defaults to 3000; if tickLower/tickUpper are omitted, reads pool currentTick and sets ±50*tickSpacing; if only one of amount0Desired/amount1Desired is provided, calculates the other from V3 math.',
      inputSchema: {
        network: z
          .string()
          .optional()
          .describe('TRON network: mainnet, nile, or shasta (default: mainnet)'),
        positionManagerAddress: z
          .string()
          .describe('SUNSWAP V3 NonfungiblePositionManager contract address.'),
        abi: z
          .array(z.any())
          .optional()
          .describe('Optional position manager ABI; if omitted, TronWeb will attempt to infer it.'),
        token0: z.string().describe('Token0 contract address.'),
        token1: z.string().describe('Token1 contract address.'),
        fee: z
          .number()
          .optional()
          .describe('Pool fee tier (e.g. 100, 500, 3000). Defaults to 3000 if omitted.'),
        tickLower: z
          .number()
          .optional()
          .describe('Lower tick. If omitted, auto-set to currentTick - 50*tickSpacing.'),
        tickUpper: z
          .number()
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
        amount0Min: z
          .string()
          .optional()
          .describe('Minimum amount of token0. Defaults to amount0Desired * 95%.'),
        amount1Min: z
          .string()
          .optional()
          .describe('Minimum amount of token1. Defaults to amount1Desired * 95%.'),
        recipient: z
          .string()
          .optional()
          .describe('Recipient of the position NFT. Defaults to active wallet.'),
        deadline: z
          .union([z.string(), z.number()])
          .optional()
          .describe('Unix timestamp deadline. Defaults to now + 30 minutes.'),
      },
      annotations: {
        title: 'SUNSwap V3 Mint Position',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input: {
      network?: string
      positionManagerAddress: string
      abi?: any[]
      token0: string
      token1: string
      fee?: number
      tickLower?: number
      tickUpper?: number
      amount0Desired?: string
      amount1Desired?: string
      amount0Min?: string
      amount1Min?: string
      recipient?: string
      deadline?: string | number
    }) => {
      try {
        const { network, positionManagerAddress } = validateAllowedV3PositionManager(
          input.network,
          input.positionManagerAddress,
        )
        const recipient = await resolveAndValidateOptionalRecipient(input.recipient)
        const result = await kit.mintPositionV3({
          ...input,
          network,
          positionManagerAddress,
          recipient,
        })

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error minting V3 position: ${
                error instanceof Error ? error.message : String(error)
              }`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  registerTool(
    'sunswap_v3_increase_liquidity',
    {
      description:
        'Increase liquidity of an existing SUNSWAP V3 position. If only one of amount0Desired/amount1Desired is provided along with token0/token1/fee, the other is auto-calculated. amountMin defaults to 5% slippage; deadline defaults to now + 30 min.',
      inputSchema: {
        network: z
          .string()
          .optional()
          .describe('TRON network: mainnet, nile, or shasta (default: mainnet)'),
        positionManagerAddress: z
          .string()
          .describe('SUNSWAP V3 NonfungiblePositionManager contract address.'),
        abi: z.array(z.any()).optional().describe('Optional position manager ABI.'),
        tokenId: z.string().describe('Token ID of the V3 position NFT.'),
        token0: z
          .string()
          .optional()
          .describe('Token0 address. Required for single-sided auto-compute and approval.'),
        token1: z
          .string()
          .optional()
          .describe('Token1 address. Required for single-sided auto-compute and approval.'),
        fee: z.number().optional().describe('Pool fee tier for pool lookup. Defaults to 3000.'),
        tickLower: z
          .number()
          .optional()
          .describe('Lower tick override. If omitted, reads from the existing on-chain position.'),
        tickUpper: z
          .number()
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
        amount0Min: z
          .string()
          .optional()
          .describe('Minimum additional token0. Defaults to amount0Desired * 95%.'),
        amount1Min: z
          .string()
          .optional()
          .describe('Minimum additional token1. Defaults to amount1Desired * 95%.'),
        deadline: z
          .union([z.string(), z.number()])
          .optional()
          .describe('Unix timestamp deadline. Defaults to now + 30 minutes.'),
      },
      annotations: {
        title: 'SUNSwap V3 Increase Liquidity',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input: {
      network?: string
      positionManagerAddress: string
      abi?: any[]
      tokenId: string
      token0?: string
      token1?: string
      fee?: number
      tickLower?: number
      tickUpper?: number
      amount0Desired?: string
      amount1Desired?: string
      amount0Min?: string
      amount1Min?: string
      deadline?: string | number
    }) => {
      try {
        const { network, positionManagerAddress } = validateAllowedV3PositionManager(
          input.network,
          input.positionManagerAddress,
        )
        const result = await kit.increaseLiquidityV3({
          ...input,
          network,
          positionManagerAddress,
        })

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error increasing V3 liquidity: ${
                error instanceof Error ? error.message : String(error)
              }`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  registerTool(
    'sunswap_v3_decrease_liquidity',
    {
      description:
        'Decrease liquidity of an existing SUNSWAP V3 position. If token0/token1/fee are provided, amount0Min/amount1Min are auto-calculated from V3 math with 5% slippage. deadline defaults to now + 30 min.',
      inputSchema: {
        network: z
          .string()
          .optional()
          .describe('TRON network: mainnet, nile, or shasta (default: mainnet)'),
        positionManagerAddress: z
          .string()
          .describe('SUNSWAP V3 NonfungiblePositionManager contract address.'),
        abi: z.array(z.any()).optional().describe('Optional position manager ABI.'),
        tokenId: z.string().describe('Token ID of the V3 position NFT.'),
        liquidity: z.string().describe('Amount of liquidity to burn.'),
        token0: z
          .string()
          .optional()
          .describe(
            'Token0 address. Providing token0/token1/fee enables auto amountMin computation.',
          ),
        token1: z.string().optional().describe('Token1 address.'),
        fee: z.number().optional().describe('Pool fee tier for pool lookup. Defaults to 3000.'),
        amount0Min: z
          .string()
          .optional()
          .describe('Minimum token0 to receive. Auto-calculated with 5% slippage if omitted.'),
        amount1Min: z
          .string()
          .optional()
          .describe('Minimum token1 to receive. Auto-calculated with 5% slippage if omitted.'),
        deadline: z
          .union([z.string(), z.number()])
          .optional()
          .describe('Unix timestamp deadline. Defaults to now + 30 minutes.'),
      },
      annotations: {
        title: 'SUNSwap V3 Decrease Liquidity',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input: {
      network?: string
      positionManagerAddress: string
      abi?: any[]
      tokenId: string
      liquidity: string
      token0?: string
      token1?: string
      fee?: number
      amount0Min?: string
      amount1Min?: string
      deadline?: string | number
    }) => {
      try {
        const { network, positionManagerAddress } = validateAllowedV3PositionManager(
          input.network,
          input.positionManagerAddress,
        )
        const result = await kit.decreaseLiquidityV3({
          ...input,
          network,
          positionManagerAddress,
        })

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error decreasing V3 liquidity: ${
                error instanceof Error ? error.message : String(error)
              }`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  // ─── SUNSWAP V4 Concentrated Liquidity ─────────────────────────────────

  registerTool(
    'sunswap_v4_mint_position',
    {
      description:
        "Mint a new SUNSWAP V4 concentrated liquidity position. Uses Permit2 for token authorization. If pool doesn't exist, provide sqrtPriceX96 to auto-create. Supports auto-compute: if tickLower/tickUpper are omitted, defaults to ±100*tickSpacing from current tick; if only one amount is provided, calculates the other.",
      inputSchema: {
        network: z.string().optional().describe('TRON network: mainnet or nile (default: mainnet)'),
        token0: z.string().describe('Token0 contract address (base58).'),
        token1: z.string().describe('Token1 contract address (base58).'),
        fee: z
          .number()
          .optional()
          .describe('Pool fee tier (100, 500, 3000, 10000). Defaults to 500.'),
        tickLower: z
          .number()
          .optional()
          .describe('Lower tick. If omitted, auto-set to currentTick - 100*tickSpacing.'),
        tickUpper: z
          .number()
          .optional()
          .describe('Upper tick. If omitted, auto-set to currentTick + 100*tickSpacing.'),
        amount0Desired: z
          .string()
          .optional()
          .describe('Desired amount of token0 (raw units). Auto-computed if only amount1 given.'),
        amount1Desired: z
          .string()
          .optional()
          .describe('Desired amount of token1 (raw units). Auto-computed if only amount0 given.'),
        slippage: z
          .number()
          .optional()
          .describe('Slippage tolerance (e.g. 0.005 for 0.5%). Defaults to 0.05 (5%).'),
        recipient: z
          .string()
          .optional()
          .describe('Recipient of the position NFT. Defaults to active wallet.'),
        deadline: z
          .union([z.string(), z.number()])
          .optional()
          .describe('Unix timestamp deadline. Defaults to now + 30 minutes.'),
        sqrtPriceX96: z
          .string()
          .optional()
          .describe("Initial sqrtPriceX96 for pool creation. Required if pool doesn't exist."),
        createPoolIfNeeded: z
          .boolean()
          .optional()
          .describe("If true, auto-create pool if it doesn't exist (requires sqrtPriceX96)."),
      },
      annotations: {
        title: 'SUNSwap V4 Mint Position',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input: {
      network?: string
      token0: string
      token1: string
      fee?: number
      tickLower?: number
      tickUpper?: number
      amount0Desired?: string
      amount1Desired?: string
      slippage?: number
      recipient?: string
      deadline?: string | number
      sqrtPriceX96?: string
      createPoolIfNeeded?: boolean
    }) => {
      try {
        const recipient = await resolveAndValidateOptionalRecipient(input.recipient)
        const result = await kit.mintPositionV4({
          ...input,
          recipient,
        })

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error minting V4 position: ${
                error instanceof Error ? error.message : String(error)
              }`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  registerTool(
    'sunswap_v4_increase_liquidity',
    {
      description:
        'Increase liquidity of an existing SUNSWAP V4 position. Uses Permit2 for token authorization. Requires token0/token1 for proper authorization. If only one amount is provided, calculates the other from position tick range.',
      inputSchema: {
        network: z.string().optional().describe('TRON network: mainnet or nile (default: mainnet)'),
        tokenId: z.string().describe('Token ID of the V4 position NFT.'),
        token0: z
          .string()
          .describe('Token0 contract address (base58). Required for authorization.'),
        token1: z
          .string()
          .describe('Token1 contract address (base58). Required for authorization.'),
        fee: z.number().optional().describe('Pool fee tier for lookup. Defaults to 500.'),
        amount0Desired: z
          .string()
          .optional()
          .describe('Desired additional amount of token0 (raw units).'),
        amount1Desired: z
          .string()
          .optional()
          .describe('Desired additional amount of token1 (raw units).'),
        slippage: z
          .number()
          .optional()
          .describe('Slippage tolerance (e.g. 0.005 for 0.5%). Defaults to 0.05 (5%).'),
        deadline: z
          .union([z.string(), z.number()])
          .optional()
          .describe('Unix timestamp deadline. Defaults to now + 30 minutes.'),
      },
      annotations: {
        title: 'SUNSwap V4 Increase Liquidity',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input: {
      network?: string
      tokenId: string
      token0: string
      token1: string
      fee?: number
      amount0Desired?: string
      amount1Desired?: string
      slippage?: number
      deadline?: string | number
    }) => {
      try {
        const result = await kit.increaseLiquidityV4(input)

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error increasing V4 liquidity: ${
                error instanceof Error ? error.message : String(error)
              }`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  registerTool(
    'sunswap_v4_decrease_liquidity',
    {
      description:
        'Decrease liquidity of an existing SUNSWAP V4 position. Withdrawn tokens are sent to the caller via CLOSE_CURRENCY action.',
      inputSchema: {
        network: z.string().optional().describe('TRON network: mainnet or nile (default: mainnet)'),
        tokenId: z.string().describe('Token ID of the V4 position NFT.'),
        liquidity: z.string().describe('Amount of liquidity to burn (raw units).'),
        token0: z.string().describe('Token0 contract address (base58). Required for pool lookup.'),
        token1: z.string().describe('Token1 contract address (base58). Required for pool lookup.'),
        fee: z.number().optional().describe('Pool fee tier for lookup. Defaults to 500.'),
        amount0Min: z
          .string()
          .optional()
          .describe('Minimum token0 to receive. Defaults to 0 with slippage applied.'),
        amount1Min: z
          .string()
          .optional()
          .describe('Minimum token1 to receive. Defaults to 0 with slippage applied.'),
        slippage: z
          .number()
          .optional()
          .describe('Slippage tolerance (e.g. 0.005 for 0.5%). Defaults to 0.05 (5%).'),
        deadline: z
          .union([z.string(), z.number()])
          .optional()
          .describe('Unix timestamp deadline. Defaults to now + 30 minutes.'),
      },
      annotations: {
        title: 'SUNSwap V4 Decrease Liquidity',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input: {
      network?: string
      tokenId: string
      liquidity: string
      token0: string
      token1: string
      fee?: number
      amount0Min?: string
      amount1Min?: string
      slippage?: number
      deadline?: string | number
    }) => {
      try {
        const result = await kit.decreaseLiquidityV4(input)

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error decreasing V4 liquidity: ${
                error instanceof Error ? error.message : String(error)
              }`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  registerTool(
    'sunswap_v4_collect',
    {
      description:
        'Collect accrued fees from an existing SUNSWAP V4 position. Uses CLOSE_CURRENCY to collect all accumulated fees.',
      inputSchema: {
        network: z.string().optional().describe('TRON network: mainnet or nile (default: mainnet)'),
        tokenId: z.string().describe('Token ID of the V4 position NFT.'),
        token0: z
          .string()
          .optional()
          .describe('Token0 contract address (base58). Optional, can be read from position.'),
        token1: z
          .string()
          .optional()
          .describe('Token1 contract address (base58). Optional, can be read from position.'),
        fee: z.number().optional().describe('Pool fee tier. Optional, can be read from position.'),
        deadline: z
          .union([z.string(), z.number()])
          .optional()
          .describe('Unix timestamp deadline. Defaults to now + 30 minutes.'),
      },
      annotations: {
        title: 'SUNSwap V4 Collect Fees',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input: {
      network?: string
      tokenId: string
      token0?: string
      token1?: string
      fee?: number
      deadline?: string | number
    }) => {
      try {
        const result = await kit.collectPositionV4(input)

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error collecting V4 fees: ${
                error instanceof Error ? error.message : String(error)
              }`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  // Simple swap via Universal Router (tokenIn, tokenOut, amountIn)
  registerTool(
    'sunswap_swap',
    {
      description:
        'Execute a token swap on SUN.IO via the Universal Router. Automatically finds the best route, handles Permit2 approval/signing, and broadcasts the transaction. Only requires tokenIn, tokenOut, and amountIn.',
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
        network: z
          .string()
          .optional()
          .describe('TRON network: mainnet, nile, or shasta (default: mainnet)'),
        slippage: z
          .number()
          .optional()
          .describe('Slippage tolerance as a decimal (e.g. 0.005 for 0.5%). Default: 0.005'),
      },
      annotations: {
        title: 'SUNSwap Simple Swap',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input: {
      tokenIn: string
      tokenOut: string
      amountIn: string
      network?: string
      slippage?: number
    }) => {
      try {
        const result = await kit.swap(input)

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error executing swap: ${
                error instanceof Error ? error.message : String(error)
              }`,
            },
          ],
          isError: true,
        }
      }
    },
  )
}
