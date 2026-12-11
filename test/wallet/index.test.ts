// ---------------------------------------------------------------------------
// Common mocks for ESM-only dependencies
// ---------------------------------------------------------------------------
const mockBaseWallet = {
  getAddress: jest.fn(async () => 'T_AGENT_ADDR_mock'),
  signTransaction: jest.fn(async () => JSON.stringify({ txID: 'mock' })),
  signMessage: jest.fn(async () => 'agent_sig'),
  signTypedData: jest.fn(async () => '0xdeadbeef'),
}

jest.mock('tronweb', () => {
  return {
    TronWeb: Object.assign(
      function TronWebMock() {
        return {}
      },
      { address: { fromPrivateKey: jest.fn() } },
    ),
  }
})

jest.mock('@bankofai/agent-wallet', () => ({
  resolveWalletProvider: jest.fn(() => ({
    getActiveWallet: jest.fn(async () => mockBaseWallet),
  })),
  SecureKVStore: class {},
  TronWallet: class {},
  loadConfig: jest.fn(() => ({ wallets: {} })),
  saveConfig: jest.fn(),
}))

jest.mock('@sun-protocol/sun-kit', () => ({
  createReadonlyTronWeb: jest.fn().mockResolvedValue({}),
  getNetworkConfig: jest.fn(() => ({
    fullNode: 'https://api.trongrid.io',
    solidityNode: 'https://api.trongrid.io',
    eventServer: 'https://api.trongrid.io',
  })),
}))

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

import { resolveWalletProvider } from '@bankofai/agent-wallet'
import { initWallet, resolveTronRpcOptions } from '../../src/wallet'

function cleanEnv() {
  delete process.env.AGENT_WALLET_PASSWORD
  delete process.env.AGENT_WALLET_DIR
  delete process.env.AGENT_WALLET_PRIVATE_KEY
  delete process.env.AGENT_WALLET_MNEMONIC
  delete process.env.AGENT_WALLET_MNEMONIC_ACCOUNT_INDEX
}

beforeEach(cleanEnv)
afterAll(cleanEnv)

const mockResolveWalletProvider = resolveWalletProvider as jest.MockedFunction<
  typeof resolveWalletProvider
>

beforeEach(() => {
  mockResolveWalletProvider.mockReset()
  mockResolveWalletProvider.mockReturnValue({
    getActiveWallet: jest.fn(async () => mockBaseWallet),
  } as any)
})

describe('initWallet', () => {
  it('initialises with agent wallet when AGENT_WALLET_PRIVATE_KEY is set', async () => {
    process.env.AGENT_WALLET_PRIVATE_KEY =
      'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890'

    const wallet = await initWallet()

    expect(wallet).toBeDefined()
    expect(wallet!.type).toBe('agent-wallet')
  })

  it('initialises with agent wallet when AGENT_WALLET_PASSWORD is set', async () => {
    process.env.AGENT_WALLET_PASSWORD = 'test-password'

    const wallet = await initWallet()

    expect(wallet).toBeDefined()
    expect(wallet!.type).toBe('agent-wallet')
  })

  it('returns undefined when wallet provider resolution fails', async () => {
    process.env.AGENT_WALLET_PASSWORD = 'test-password'
    mockResolveWalletProvider.mockImplementation(() => {
      throw new Error('provider init failed')
    })

    await expect(initWallet()).resolves.toBeUndefined()
  })

  it('returns undefined when getActiveWallet fails', async () => {
    process.env.AGENT_WALLET_PASSWORD = 'test-password'
    mockResolveWalletProvider.mockReturnValue({
      getActiveWallet: jest.fn(async () => {
        throw new Error('wallet load failed')
      }),
    } as any)

    await expect(initWallet()).resolves.toBeUndefined()
  })

  it('returns the address from the initialized wallet instance', async () => {
    process.env.AGENT_WALLET_PRIVATE_KEY =
      'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890'
    const wallet = await initWallet()

    expect(wallet).toBeDefined()
    await expect(wallet!.getAddress()).resolves.toBe('T_AGENT_ADDR_mock')
  })

  it('unwraps agent-wallet v3 TronSignedTransactionArtifact', async () => {
    mockResolveWalletProvider.mockReturnValue({
      getActiveWallet: jest.fn(async () => ({
        getAddress: jest.fn(async () => 'T_V3_ADDR'),
        signTransaction: jest.fn(async () => ({
          family: 'tron',
          transaction: { txID: 'v3-tx-id', signature: ['abcd'] },
        })),
      })),
    } as any)

    const wallet = (await initWallet()) as any
    expect(wallet).toBeDefined()
    await expect(wallet.signTransaction({ raw_data_hex: '0a02' })).resolves.toEqual({
      txID: 'v3-tx-id',
      signature: ['abcd'],
    })
  })

  it('binds custom RPC to the initialized network, scopes TronGrid key to official origins, and reuses the client', async () => {
    const { createReadonlyTronWeb } = require('@sun-protocol/sun-kit') as {
      createReadonlyTronWeb: jest.Mock
    }
    const sendRawTransaction = jest.fn().mockResolvedValue({ result: true, txid: 'tx-rpc-1' })
    createReadonlyTronWeb.mockReset()
    createReadonlyTronWeb.mockResolvedValue({
      address: {
        toHex: () => '411111111111111111111111111111111111111111',
        fromHex: () => 'T_AGENT_ADDR_mock',
      },
      trx: {
        sendRawTransaction,
      },
    })

    process.env.AGENT_WALLET_PRIVATE_KEY =
      'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890'
    process.env.TRON_RPC_URL = 'https://private-tron-rpc.example'
    process.env.TRON_GRID_API_KEY = 'grid-key-123'

    try {
      const wallet = (await initWallet('tron:728126428'))!
      expect(wallet).toBeDefined()
      const tw1 = await wallet.getTronWeb('tron:728126428')
      const broadcastRes = await wallet.signAndBroadcast({ raw_data_hex: '0a' }, 'mainnet')

      expect(tw1).toBeDefined()
      expect(broadcastRes).toEqual({ result: true, txid: 'tx-rpc-1' })
      expect(createReadonlyTronWeb).toHaveBeenCalledTimes(1)
      expect(createReadonlyTronWeb).toHaveBeenCalledWith(
        'mainnet',
        'https://private-tron-rpc.example',
        undefined,
      )
      const signatures = mockBaseWallet.signTransaction.mock.calls.length
      await expect(wallet.signAndBroadcast({}, 'nile')).rejects.toThrow(/network|bound/i)
      expect(mockBaseWallet.signTransaction).toHaveBeenCalledTimes(signatures)
      expect(sendRawTransaction).toHaveBeenCalledTimes(1)
    } finally {
      delete process.env.TRON_RPC_URL
      delete process.env.TRON_GRID_API_KEY
    }
  })
})

describe('TronGrid credential origin', () => {
  it('attaches the key only to an official HTTPS origin', () => {
    const tronGridApiKey = 'test-fixture'
    expect(resolveTronRpcOptions('mainnet', { tronGridApiKey })).toEqual({
      rpcUrl: 'https://api.trongrid.io',
      tronGridApiKey,
    })
    expect(
      resolveTronRpcOptions('nile', { rpcUrl: 'https://nile.trongrid.io', tronGridApiKey })
        .tronGridApiKey,
    ).toBe(tronGridApiKey)
    expect(
      resolveTronRpcOptions('mainnet', {
        rpcUrl: 'https://api.trongrid.io.example',
        tronGridApiKey,
      }).tronGridApiKey,
    ).toBeUndefined()
  })
})
