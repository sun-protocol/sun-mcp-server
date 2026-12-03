import { createReadonlyTronWeb, type Wallet } from '@sun-protocol/sun-kit'
import {
  EnvWalletProvider,
  resolveWalletProvider,
  UnsupportedOperationError,
  type Wallet as BaseWallet,
  type Eip712Capable,
} from '@bankofai/agent-wallet'
import type { TronWeb } from 'tronweb'
import { z } from 'zod'

export type { Wallet }

const TRON_CAIP2_BY_ALIAS: Record<string, string> = {
  mainnet: 'tron:728126428',
  tron: 'tron:728126428',
  trx: 'tron:728126428',
  nile: 'tron:3448148188',
  testnet: 'tron:3448148188',
  shasta: 'tron:2494104990',
}

const SUNKIT_NETWORK_BY_CAIP2: Record<string, string> = {
  'tron:728126428': 'mainnet',
  'tron:3448148188': 'nile',
  'tron:2494104990': 'shasta',
}

export function toSunKitNetworkName(network?: string): string {
  const raw = (network ?? process.env.TRON_NETWORK ?? 'mainnet').trim()
  if (!raw) return 'mainnet'
  return SUNKIT_NETWORK_BY_CAIP2[TRON_CAIP2_BY_ALIAS[raw.toLowerCase()] ?? raw] ?? raw
}

export function toCanonicalTronCaip2Network(network?: string): string {
  const raw = (network ?? process.env.TRON_NETWORK ?? 'mainnet').trim()
  if (!raw) return TRON_CAIP2_BY_ALIAS.mainnet
  if (/^tron:[1-9]\d{0,31}$/.test(raw)) {
    return raw
  }
  const mapped = TRON_CAIP2_BY_ALIAS[raw.toLowerCase()]
  if (mapped) {
    return mapped
  }
  throw new Error(
    `Unsupported TRON network "${raw}". Expected mainnet, nile, shasta, or canonical CAIP-2 tron:<chainId>.`,
  )
}

export interface InitWalletOptions {
  rpcUrl?: string
  tronGridApiKey?: string
}

const TRONGRID_ENDPOINTS: Record<string, string> = {
  mainnet: 'https://api.trongrid.io',
  nile: 'https://nile.trongrid.io',
  shasta: 'https://api.shasta.trongrid.io',
}

export function resolveTronRpcOptions(
  network?: string,
  options?: InitWalletOptions,
): InitWalletOptions {
  const apiKey = (options?.tronGridApiKey ?? process.env.TRON_GRID_API_KEY)?.trim()
  const customUrl = (options?.rpcUrl ?? process.env.TRON_RPC_URL)?.trim()
  if (!apiKey) return { rpcUrl: customUrl || undefined }
  const networkName = SUNKIT_NETWORK_BY_CAIP2[toCanonicalTronCaip2Network(network)]
  const rpcUrl = customUrl || TRONGRID_ENDPOINTS[networkName]
  const origin = rpcUrl && URL.parse(rpcUrl)?.origin
  return {
    rpcUrl,
    tronGridApiKey:
      origin && Object.values(TRONGRID_ENDPOINTS).includes(origin) ? apiKey : undefined,
  }
}

export async function initWallet(
  network?: string,
  options?: InitWalletOptions,
): Promise<Wallet | undefined> {
  try {
    const canonicalNetwork = toCanonicalTronCaip2Network(network)
    const provider = resolveWalletProvider({ network: canonicalNetwork })
    // The SDK selects EnvWalletProvider for both absent and empty file configurations.
    if (
      provider.constructor === EnvWalletProvider &&
      !process.env.AGENT_WALLET_PRIVATE_KEY?.trim() &&
      !process.env.AGENT_WALLET_MNEMONIC?.trim() &&
      !process.env.AGENT_WALLET_PASSWORD?.trim()
    )
      return undefined
    const activeWallet = await provider.getActiveWallet(canonicalNetwork)
    if (activeWallet === null || activeWallet === undefined) {
      return undefined
    }
    const resolvedNetwork =
      SUNKIT_NETWORK_BY_CAIP2[canonicalNetwork] ?? toSunKitNetworkName(network)
    return new AgentWalletAdapter(
      activeWallet,
      resolvedNetwork,
      resolveTronRpcOptions(network, options),
    )
  } catch (error) {
    // Schema errors omit the rejected discriminator. Never print the error or reread secrets.
    const unsupportedType =
      error instanceof z.ZodError &&
      error.issues.some(
        ({ path }) => path.length === 3 && path[0] === 'wallets' && path[2] === 'type',
      )
    console.error(
      unsupportedType
        ? 'Wallet signing tools are unavailable. Unsupported type in wallets_config.json. ' +
            'For a v2 local_secure wallet, back up the original directory and follow the wallet migration steps in the README.'
        : 'Wallet signing tools are unavailable. Check the agent-wallet configuration and TRON network.',
    )
    return undefined
  }
}

class AgentWalletAdapter implements Wallet {
  readonly type = 'agent-wallet' as const
  private readonly tronWebCache = new Map<string, Promise<TronWeb>>()

  constructor(
    private readonly agentWallet: BaseWallet,
    private readonly configuredNetwork: string,
    private readonly rpcOptions: InitWalletOptions,
  ) {}

  async getAddress(): Promise<string> {
    return await this.agentWallet.getAddress()
  }

  async getTronWeb(network = 'mainnet'): Promise<TronWeb> {
    const resolvedNetwork = toSunKitNetworkName(network)
    const { rpcUrl, tronGridApiKey } = this.rpcOptions
    if (rpcUrl && resolvedNetwork !== this.configuredNetwork) {
      throw new Error(
        `Configured TRON RPC is bound to ${this.configuredNetwork}, cannot use network "${resolvedNetwork}"`,
      )
    }

    let pending = this.tronWebCache.get(resolvedNetwork)
    if (!pending) {
      pending = (async () => {
        const tronWeb = await createReadonlyTronWeb(resolvedNetwork, rpcUrl, tronGridApiKey)
        const ownerAddress = await this.agentWallet.getAddress()
        const ownerHex =
          typeof (tronWeb as any).address?.toHex === 'function'
            ? (tronWeb as any).address.toHex(ownerAddress)
            : ownerAddress
        const ownerBase58 =
          typeof (tronWeb as any).address?.fromHex === 'function'
            ? (tronWeb as any).address.fromHex(ownerHex)
            : ownerAddress

        ;(tronWeb as any).defaultAddress = { hex: ownerHex, base58: ownerBase58 }
        return tronWeb
      })().catch((error) => {
        this.tronWebCache.delete(resolvedNetwork)
        throw error
      })
      this.tronWebCache.set(resolvedNetwork, pending)
    }

    return pending
  }

  async signAndBroadcast(
    unsignedTx: Record<string, unknown>,
    network = 'mainnet',
  ): Promise<{ result: boolean; txid: string }> {
    const tx = (unsignedTx as any).transaction || unsignedTx
    const txid = await this.buildSignBroadcast(tx, network)
    return { result: true, txid }
  }

  async buildSignBroadcast(
    unsignedTx: Record<string, unknown>,
    network = 'mainnet',
  ): Promise<string> {
    const tronWeb = await this.getTronWeb(network)
    const signedTx = await this.signTransaction(unsignedTx)
    const result = await tronWeb.trx.sendRawTransaction(signedTx as any)

    if (result.result) {
      return result.txid
    }

    throw new Error(`Broadcast failed: ${JSON.stringify(result)}`)
  }

  async signTransaction(unsignedTx: Record<string, unknown>): Promise<any> {
    const signed: unknown = await this.agentWallet.signTransaction(unsignedTx)
    if (typeof signed === 'string') {
      return JSON.parse(signed)
    }
    if (signed && typeof signed === 'object' && 'transaction' in signed) {
      return (signed as { transaction: unknown }).transaction
    }
    return signed
  }

  async signMessage(message: string): Promise<string> {
    const legacySigner = this.agentWallet as unknown as {
      signMessage?: (msg: Buffer) => Promise<string>
    }
    if (typeof legacySigner.signMessage === 'function') {
      return await legacySigner.signMessage(Buffer.from(message, 'utf-8'))
    }
    throw new UnsupportedOperationError(
      'Message signing is not supported by the active agent-wallet provider',
    )
  }

  async signTypedData(
    primaryType: string,
    domain: Record<string, unknown>,
    types: Record<string, unknown>,
    message: Record<string, unknown>,
  ): Promise<string> {
    const signer = this.agentWallet as unknown as Eip712Capable
    const sig = await signer.signTypedData({
      domain,
      types: {
        EIP712Domain: [
          { name: 'name', type: 'string' },
          { name: 'chainId', type: 'uint256' },
          { name: 'verifyingContract', type: 'address' },
        ],
        ...types,
      },
      primaryType,
      message,
    })

    return sig.startsWith('0x') ? sig.slice(2) : sig
  }
}
