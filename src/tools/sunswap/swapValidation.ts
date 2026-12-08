import { TronWeb } from 'tronweb'
import {
  SUNSWAP_V2_MAINNET_ROUTER,
  SUNSWAP_V2_NILE_ROUTER,
  SUNSWAP_V3_MAINNET_POSITION_MANAGER,
  SUNSWAP_V3_NILE_POSITION_MANAGER,
  TRX_ADDRESS,
} from '@sun-protocol/sun-kit'
import { instanceWalletAddress } from './shared'
import type { SunKit } from '@sun-protocol/sun-kit'

const MAINNET_TRX = TRX_ADDRESS ?? 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb'
const MAINNET_V2_ROUTER = SUNSWAP_V2_MAINNET_ROUTER ?? 'TNJVzGqKBWkJxJB5XYSqGAwUTV15U24pPq'
const NILE_V2_ROUTER = SUNSWAP_V2_NILE_ROUTER ?? 'TMn1qrmYUMSTXo9babrJLzepKZoPC7M6Sy'
const MAINNET_V3_PM = SUNSWAP_V3_MAINNET_POSITION_MANAGER ?? 'TLSWrv7eC1AZCXkRjpqMZUmvgd99cj7pPF'
const NILE_V3_PM = SUNSWAP_V3_NILE_POSITION_MANAGER ?? 'TPQzqHbCzQfoVdAV6bLwGDos8Lk2UjXz2R'

const ZERO_EVM_ADDRESS = '0x0000000000000000000000000000000000000000'

export type SwapNetwork = 'mainnet' | 'nile'
type SwapRouterKind = 'smart' | 'v2' | 'v3'

const ALLOWED_SWAP_ROUTERS_BY_NETWORK: Record<SwapNetwork, ReadonlyMap<string, SwapRouterKind>> = {
  mainnet: new Map<string, SwapRouterKind>([
    ['TCFNp179Lg46D16zKoumd4Poa2WFFdtqYj', 'smart'],
    ['TQAvWQpT9H916GckwWDJNhYZvQMkuRL7PN', 'v3'],
    [MAINNET_V2_ROUTER, 'v2'],
    ['TKzxdSv2FZKQrEqkKVgp5DcwEXBEKMg2Ax', 'v2'],
  ]),
  nile: new Map<string, SwapRouterKind>([
    ['TB6xBCixqRPUSKiXb45ky1GhChFJ7qrfFj', 'smart'],
    ['TFVisXFaijZfeyeSjCEVkHfex7HGdTxzF9', 'smart'],
    [NILE_V2_ROUTER, 'v2'],
  ]),
}

const ALLOWED_V2_ROUTERS_BY_NETWORK: Record<SwapNetwork, ReadonlySet<string>> = {
  mainnet: new Set([MAINNET_V2_ROUTER, 'TKzxdSv2FZKQrEqkKVgp5DcwEXBEKMg2Ax']),
  nile: new Set([NILE_V2_ROUTER]),
}

const ALLOWED_V3_POSITION_MANAGERS_BY_NETWORK: Record<SwapNetwork, ReadonlySet<string>> = {
  mainnet: new Set([MAINNET_V3_PM]),
  nile: new Set([NILE_V3_PM]),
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

const CANONICAL_ROUTER_SELECTORS: Readonly<Record<string, string>> = {
  addLiquidity: 'addLiquidity(address,address,uint256,uint256,uint256,uint256,address,uint256)',
  addLiquidityETH: 'addLiquidityETH(address,uint256,uint256,uint256,address,uint256)',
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

export function resolveSwapNetwork(
  network: string | undefined,
  defaultNetwork: string,
): SwapNetwork {
  const raw = (network?.trim() || defaultNetwork).trim().toLowerCase()
  if (raw === 'mainnet' || raw === 'tron' || raw === 'trx' || raw === 'tron:728126428') {
    return 'mainnet'
  }
  if (raw === 'nile' || raw === 'testnet' || raw === 'tron:3448148188') {
    return 'nile'
  }
  throw new Error(`Unsupported network "${raw}". Supported networks: mainnet, nile.`)
}

function parseUintValue(value: unknown, fieldName: string): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new Error(`${fieldName} must be a non-negative integer.`)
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

export function abiAddress(value: unknown): string {
  if (typeof value === 'string') {
    const address = value.trim()
    if (/^0x[0-9a-fA-F]{40}$/.test(address)) {
      const hex = address.slice(2)
      const mixedCase = hex !== hex.toLowerCase() && hex !== hex.toUpperCase()
      if (mixedCase && TronWeb.address.toChecksumAddress('41' + hex).slice(2) !== hex) {
        throw new Error('Invalid address checksum.')
      }
      return address.toLowerCase()
    }
    if (
      (/^41[0-9a-fA-F]{40}$/.test(address) || /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)) &&
      TronWeb.isAddress(address)
    ) {
      return `0x${TronWeb.address.toHex(address).slice(2).toLowerCase()}`
    }
  }
  throw new Error('Invalid TRON address.')
}

function tryNormalizeAddress(value: string): string | null {
  try {
    return abiAddress(value)
  } catch {
    return null
  }
}

function isNativeTrxAddress(value: string): boolean {
  return value === MAINNET_TRX || tryNormalizeAddress(value) === ZERO_EVM_ADDRESS
}

function walletRecipient(recipient: unknown, activeWalletAddress: string): string {
  const normalized = abiAddress(recipient)
  if (normalized !== abiAddress(activeWalletAddress)) {
    throw new Error('Swap recipient must match the active wallet address.')
  }
  return normalized
}

function canonicalContractTarget(input: string): string {
  const address = input.trim()
  return /^41[0-9a-fA-F]{40}$/.test(address) ? TronWeb.address.fromHex(address) : address
}

function orderedTuple(value: unknown, fields: readonly string[]): unknown[] {
  if (Array.isArray(value) && value.length === fields.length) return [...value]
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    if (fields.every((field) => Object.prototype.hasOwnProperty.call(record, field))) {
      return fields.map((field) => record[field])
    }
  }
  throw new Error(`Expected tuple fields: ${fields.join(', ')}.`)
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

export function validateRouterAbi(
  abi: unknown[] | undefined,
  functionName: string,
): unknown[] | undefined {
  if (abi === undefined) return undefined
  if (!Array.isArray(abi) || abi.length === 0) {
    throw new Error('Provided router ABI must be a non-empty array when specified.')
  }
  const expectedSelector = CANONICAL_ROUTER_SELECTORS[functionName]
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

export async function validateSwapExactInputRequest(
  wallet: SunKit['wallet'],
  network: SwapNetwork,
  input: {
    routerAddress: string
    functionName?: string
    args: unknown[]
    value?: string
    abi?: unknown[]
  },
): Promise<{
  network: SwapNetwork
  routerAddress: string
  functionName: string
  args: unknown[]
  value?: string
  abi?: unknown[]
}> {
  const routerAddress = canonicalContractTarget(input.routerAddress)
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

  const args = [...input.args]
  const rawValue = input.value?.trim()
  const callValue =
    rawValue !== undefined && rawValue !== '' ? parseUintValue(rawValue, 'value') : 0n

  const activeWalletAddress = await instanceWalletAddress(wallet)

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

    const data = orderedTuple(rawData, ['amountIn', 'amountOutMin', 'to', 'deadline'])
    const amountIn = parseUintValue(data[0], 'amountIn')
    parseUintValue(data[1], 'amountOutMin')
    if (amountIn <= 0n || parseUintValue(data[3], 'deadline') <= 0n) {
      throw new Error('Swap amountIn and deadline must be greater than 0.')
    }
    data[2] = walletRecipient(data[2], activeWalletAddress)
    args[4] = data

    const isNativeTrxIn = isNativeTrxAddress(path[0])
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
      args[3] = walletRecipient(input.args[3], activeWalletAddress)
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
      args[2] = walletRecipient(input.args[2], activeWalletAddress)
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
    const single = functionName === 'exactInputSingle'
    const fields = single
      ? [
          'tokenIn',
          'tokenOut',
          'fee',
          'recipient',
          'deadline',
          'amountIn',
          'amountOutMinimum',
          'sqrtPriceLimitX96',
        ]
      : ['path', 'recipient', 'deadline', 'amountIn', 'amountOutMinimum']
    const params = orderedTuple(input.args[0], fields)
    if (single) {
      params[0] = abiAddress(params[0])
      params[1] = abiAddress(params[1])
      parseUintValue(params[2], 'fee')
      parseUintValue(params[7], 'sqrtPriceLimitX96')
    } else if (typeof params[0] !== 'string' || !params[0].trim()) {
      throw new Error('exactInput path must be a non-empty encoded bytes string.')
    }
    const recipientIndex = fields.indexOf('recipient')
    params[recipientIndex] = walletRecipient(params[recipientIndex], activeWalletAddress)
    const deadline = parseUintValue(params[recipientIndex + 1], 'deadline')
    const amountIn = parseUintValue(params[recipientIndex + 2], 'amountIn')
    parseUintValue(params[recipientIndex + 3], 'amountOutMinimum')
    if (deadline <= 0n || amountIn <= 0n) {
      throw new Error('Swap amountIn and deadline must be greater than 0.')
    }
    args[0] = params
    if (callValue > 0n && callValue !== amountIn) {
      throw new Error(
        `Attached TRX value (${callValue.toString()}) must equal amountIn (${amountIn.toString()}) when attaching TRX.`,
      )
    }
  }

  const validatedAbi = validateRouterAbi(input.abi, functionName)

  return {
    network,
    routerAddress,
    functionName,
    args,
    value: callValue > 0n ? callValue.toString() : undefined,
    abi: validatedAbi,
  }
}

export function validateAllowedV2Router(
  network: SwapNetwork,
  routerAddressInput: string,
): { network: SwapNetwork; routerAddress: string } {
  const routerAddress = canonicalContractTarget(routerAddressInput)
  if (!ALLOWED_V2_ROUTERS_BY_NETWORK[network].has(routerAddress)) {
    throw new Error(
      `Router address "${routerAddress}" is not an allowed official SUNSwap V2 Router on ${network}.`,
    )
  }
  return { network, routerAddress }
}

export function validateAllowedV3PositionManager(
  network: SwapNetwork,
  positionManagerAddressInput: string,
): { network: SwapNetwork; positionManagerAddress: string } {
  const positionManagerAddress = canonicalContractTarget(positionManagerAddressInput)
  if (!ALLOWED_V3_POSITION_MANAGERS_BY_NETWORK[network].has(positionManagerAddress)) {
    throw new Error(
      `Position manager address "${positionManagerAddress}" is not an allowed official SUNSwap V3 NonfungiblePositionManager on ${network}.`,
    )
  }
  return { network, positionManagerAddress }
}

export async function resolveAndValidateOptionalRecipient(
  wallet: SunKit['wallet'],
  recipientInput: string | undefined,
): Promise<string | undefined> {
  if (recipientInput === undefined) return undefined
  const trimmed = recipientInput.trim()
  if (!trimmed) return undefined

  const activeWalletAddress = await instanceWalletAddress(wallet)

  const normalizedInput = tryNormalizeAddress(trimmed)
  const normalizedWallet = tryNormalizeAddress(activeWalletAddress)
  const matches =
    normalizedInput !== null && normalizedWallet !== null
      ? normalizedInput === normalizedWallet
      : trimmed === activeWalletAddress

  if (!matches) {
    throw new Error(
      `Recipient "${trimmed}" must match the active wallet address "${activeWalletAddress}".`,
    )
  }
  return canonicalContractTarget(activeWalletAddress)
}
