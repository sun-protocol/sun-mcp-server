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
  return SUNKIT_NETWORK_BY_CAIP2[raw] ?? raw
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

let _wallet: Wallet | null = null

export function resetWallet(): void {
  _wallet = null
}

export async function initWallet(network?: string): Promise<void> {
  _wallet = null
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
      return
    const activeWallet = await provider.getActiveWallet(canonicalNetwork)
    if (activeWallet === null || activeWallet === undefined) {
      _wallet = null
      return
    }
    _wallet = new AgentWalletAdapter(activeWallet)
  } catch (error) {
    _wallet = null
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
  }
}

export function getWallet(): Wallet {
  if (!_wallet) {
    throw new Error(
      'No wallet configured. Set AGENT_WALLET_PRIVATE_KEY, AGENT_WALLET_MNEMONIC, or configure wallets_config.json for agent-wallet.',
    )
  }
  return _wallet
}

export function isWalletConfigured(): boolean {
  return _wallet !== null
}

export async function getWalletAddress(): Promise<string> {
  return getWallet().getAddress()
}

class AgentWalletAdapter implements Wallet {
  readonly type = 'agent-wallet' as const

  constructor(private readonly agentWallet: BaseWallet) {}

  async getAddress(): Promise<string> {
    return await this.agentWallet.getAddress()
  }

  async getTronWeb(network = 'mainnet'): Promise<TronWeb> {
    const tronWeb = await createReadonlyTronWeb(network)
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
    const signedTx = await this.signTransaction(unsignedTx)
    const tronWeb = await createReadonlyTronWeb(network)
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
