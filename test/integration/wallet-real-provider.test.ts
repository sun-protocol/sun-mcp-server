import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  getWallet,
  getWalletAddress,
  initWallet,
  isWalletConfigured,
  resetWallet,
  toCanonicalTronCaip2Network,
  toSunKitNetworkName,
} from '../../src/wallet'

const DUMMY_PRIVATE_KEY = '11'.repeat(32)
const EXPECTED_DUMMY_ADDRESS = 'TCLBgkbfVkJroVBJVqBEsxtPNQEQMTQCLQ'

describe('real @bankofai/agent-wallet v3 provider integration (unmocked)', () => {
  const originalEnv = { ...process.env }
  let tempDir: string

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sun-mcp-aw-real-'))
    delete process.env.AGENT_WALLET_PRIVATE_KEY
    delete process.env.AGENT_WALLET_PASSWORD
    delete process.env.AGENT_WALLET_MNEMONIC
    delete process.env.AGENT_WALLET_MNEMONIC_ACCOUNT_INDEX
    delete process.env.TRON_NETWORK
    process.env.AGENT_WALLET_DIR = tempDir
    resetWallet()
  })

  afterEach(() => {
    resetWallet()
    process.env = { ...originalEnv }
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('maps supported TRON network aliases to canonical CAIP-2 identifiers', () => {
    expect(toCanonicalTronCaip2Network()).toBe('tron:728126428')
    expect(toCanonicalTronCaip2Network('mainnet')).toBe('tron:728126428')
    expect(toCanonicalTronCaip2Network('tron')).toBe('tron:728126428')
    expect(toCanonicalTronCaip2Network('nile')).toBe('tron:3448148188')
    expect(toCanonicalTronCaip2Network('testnet')).toBe('tron:3448148188')
    expect(toCanonicalTronCaip2Network('shasta')).toBe('tron:2494104990')
    expect(toCanonicalTronCaip2Network('tron:728126428')).toBe('tron:728126428')
    expect(() => toCanonicalTronCaip2Network('eip155:1')).toThrow(/Unsupported TRON network/i)

    expect(toSunKitNetworkName('tron:728126428')).toBe('mainnet')
    expect(toSunKitNetworkName('tron:3448148188')).toBe('nile')
    expect(toSunKitNetworkName('tron:2494104990')).toBe('shasta')
  })

  it('initializes real EnvWalletProvider with AGENT_WALLET_PRIVATE_KEY and signs offline', async () => {
    process.env.AGENT_WALLET_PRIVATE_KEY = DUMMY_PRIVATE_KEY

    await initWallet()

    expect(isWalletConfigured()).toBe(true)
    await expect(getWalletAddress()).resolves.toBe(EXPECTED_DUMMY_ADDRESS)

    const wallet = getWallet() as any
    const signedTx = await wallet.signTransaction({ raw_data_hex: '0a020102' })
    expect(signedTx).toMatchObject({
      raw_data_hex: '0a020102',
      signature: [expect.stringMatching(/^[0-9a-f]{130}$/i)],
    })
  })

  it('initializes real ConfigWalletProvider from file-backed wallets_config.json on Nile', async () => {
    process.env.TRON_NETWORK = 'nile'
    fs.writeFileSync(
      path.join(tempDir, 'wallets_config.json'),
      JSON.stringify({
        active_wallet: 'main',
        wallets: {
          main: {
            type: 'raw_secret',
            params: {
              source: 'private_key',
              private_key: DUMMY_PRIVATE_KEY,
            },
          },
        },
      }),
      { mode: 0o600 },
    )

    await initWallet()

    expect(isWalletConfigured()).toBe(true)
    await expect(getWalletAddress()).resolves.toBe(EXPECTED_DUMMY_ADDRESS)
  })

  it('stays in read-only mode when neither env secret nor wallets_config.json is present', async () => {
    const stderr = jest.spyOn(console, 'error').mockImplementation(() => {})
    stderr.mockClear()
    try {
      await initWallet()
      expect(isWalletConfigured()).toBe(false)
      expect(stderr).not.toHaveBeenCalled()
    } finally {
      stderr.mockRestore()
    }
  })

  it('reports a v2 local_secure configuration without disclosing secrets or switching signers', async () => {
    const configPath = path.join(tempDir, 'wallets_config.json')
    const fixture = JSON.stringify({
      active_wallet: 'sample',
      wallets: { sample: { type: 'local_secure', params: { secret_id: 'private-marker' } } },
    })
    fs.writeFileSync(configPath, fixture, { mode: 0o600 })
    process.env.AGENT_WALLET_PASSWORD = 'sample-password'
    process.env.AGENT_WALLET_PRIVATE_KEY = DUMMY_PRIVATE_KEY
    const stderr = jest.spyOn(console, 'error').mockImplementation(() => {})
    stderr.mockClear()
    try {
      await initWallet()
      expect(isWalletConfigured()).toBe(false)
      const diagnostic = stderr.mock.calls.flat().join(' ')
      expect(diagnostic).toMatch(/local_secure/)
      expect(diagnostic).toMatch(/migrat/i)
      expect(diagnostic).toMatch(/wallet.*tools.*(disabled|unavailable)/i)
      expect(diagnostic).not.toMatch(/read.only/i)
      expect(diagnostic).not.toMatch(/private-marker|sample-password/)
      expect(diagnostic).not.toContain(DUMMY_PRIVATE_KEY)
      expect(fs.readFileSync(configPath, 'utf8')).toBe(fixture)
    } finally {
      stderr.mockRestore()
    }
  })

  it.each(['file', 'environment'])(
    'reports a failed %s wallet without leaking configuration',
    async (source) => {
      if (source === 'file') {
        fs.writeFileSync(path.join(tempDir, 'wallets_config.json'), 'broken-secret-marker', {
          mode: 0o600,
        })
      } else {
        process.env.AGENT_WALLET_PRIVATE_KEY = DUMMY_PRIVATE_KEY
        process.env.AGENT_WALLET_MNEMONIC = 'broken-secret-marker'
      }
      const stderr = jest.spyOn(console, 'error').mockImplementation(() => {})
      stderr.mockClear()
      try {
        await initWallet()
        expect(isWalletConfigured()).toBe(false)
        const diagnostic = stderr.mock.calls.flat().join(' ')
        expect(diagnostic).toMatch(/wallet.*tools.*(disabled|unavailable)/i)
        expect(diagnostic).not.toMatch(/local_secure|broken-secret-marker|read.only/i)
        expect(diagnostic).not.toContain(DUMMY_PRIVATE_KEY)
      } finally {
        stderr.mockRestore()
      }
    },
  )
})
