/**
 * Tests for sunswap tool *handlers* — verifies each registered tool handler
 * delegates to the correct SunKit / SunAPI method and returns the expected
 * MCP response shape (including error paths).
 */

// Keep the installed package's module ID consistent across test files.
jest.mock('@bankofai/agent-wallet', () => ({
  resolveWalletProvider: jest.fn(() => ({})),
  SecureKVStore: class SecureKVStoreMock {},
  TronWallet: class TronWalletMock {},
  loadConfig: jest.fn(() => ({ wallets: {} })),
  saveConfig: jest.fn(),
}))

jest.mock('@sun-protocol/universal-router-sdk', () => ({
  V4: jest.requireActual('@sun-protocol/universal-router-sdk').V4,
  TradePlanner: class {
    commands = '0x'
    inputs: any[] = []
    encode() {}
  },
  parseRouteAPIResponse: jest.fn(() => ({})),
}))

jest.mock('@sun-protocol/permit2-sdk', () => ({
  AllowanceTransfer: class {
    async generatePermitSignature() {
      return {}
    }
  },
}))

import { optionalSlippageParam, optionalV4SlippageParam } from '../../src/tools/sunswap/shared'
import { SUNSWAP_V3_POSITION_MANAGER_MIN_ABI, SunKit } from '@sun-protocol/sun-kit'
import { V4 } from '@sun-protocol/universal-router-sdk'
import { TronWeb, utils } from 'tronweb'
import { registerSunswapTools, type SunswapToolsDeps } from '../../src/tools/sunswap'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type ToolHandler = (args: any) => Promise<any>

/** Capture all handlers registered by registerSunswapTools. */
function collectHandlers(deps: SunswapToolsDeps): Record<string, ToolHandler> {
  const handlers: Record<string, ToolHandler> = {}
  const registerTool: any = (name: string, _def: any, handler: ToolHandler) => {
    handlers[name] = handler
  }
  registerSunswapTools(registerTool, deps)
  return handlers
}

function textOf(result: any): string {
  return result.content[0].text
}

function jsonOf(result: any): any {
  return JSON.parse(textOf(result))
}

// ---------------------------------------------------------------------------
// Mock SunKit / SunAPI factories
// ---------------------------------------------------------------------------

const v2Amounts = {
  tokenA: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
  tokenB: 'TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR',
  amountADesired: '101',
  amountBDesired: '200000',
}

// The WTRX address sorts before USDT in the contracts' currency order.
const positionToken0 = TronWeb.address.toHex(v2Amounts.tokenB)
const positionToken1 = TronWeb.address.toHex(v2Amounts.tokenA)
const positionPoolKey = {
  currency0: positionToken0,
  currency1: positionToken1,
  hooks: '41' + '00'.repeat(20),
  fee: 500n,
  parameters: V4.encodePoolParameters({ tickSpacing: 10 }),
}

function mockKit(overrides: Record<string, jest.Mock> = {}) {
  return {
    network: 'mainnet',
    wallet: { getAddress: jest.fn().mockResolvedValue('TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR') },
    getBalances: jest
      .fn()
      .mockResolvedValue([{ address: 'TAddr1', type: 'TRX', balance: '100000000' }]),
    quoteExactInput: jest.fn().mockResolvedValue('99000000'),
    swapExactInput: jest.fn().mockResolvedValue({ txid: 'tx-swap-input', result: true }),
    ensureTokenAllowance: jest.fn().mockResolvedValue(undefined),
    sendContractTx: jest.fn().mockResolvedValue({ txid: 'tx-v2-add', result: true }),
    removeLiquidityV2: jest.fn().mockResolvedValue({ txid: 'tx-v2-rm', result: true }),
    mintPositionV3: jest.fn().mockResolvedValue({ txid: 'tx-v3-mint', tokenId: '12345' }),
    increaseLiquidityV3: jest.fn().mockResolvedValue({ txid: 'tx-v3-inc' }),
    readContract: jest
      .fn()
      .mockImplementation(async ({ functionName }) =>
        functionName === 'getPoolAndPositionInfo'
          ? { poolKey: positionPoolKey, info: 0n }
          : { token0: positionToken0, token1: positionToken1, fee: 3000n },
      ),
    decreaseLiquidityV3: jest.fn().mockResolvedValue({ txid: 'tx-v3-dec' }),
    collectPositionV3: jest.fn().mockResolvedValue({
      estimatedFees: { amount0: '100', amount1: '200' },
      txResult: { txid: 'tx-v3-collect' },
    }),
    mintPositionV4: jest
      .fn()
      .mockResolvedValue({ txResult: { txid: 'tx-v4-mint' }, tokenId: '99' }),
    increaseLiquidityV4: jest.fn().mockResolvedValue({ txResult: { txid: 'tx-v4-inc' } }),
    decreaseLiquidityV4: jest.fn().mockResolvedValue({ txResult: { txid: 'tx-v4-dec' } }),
    collectPositionV4: jest.fn().mockResolvedValue({ txResult: { txid: 'tx-v4-collect' } }),
    ...overrides,
  } as any
}

function mockApi(overrides: Record<string, jest.Mock> = {}) {
  return {
    getPrice: jest.fn().mockResolvedValue({
      code: 0,
      msg: 'success',
      data: { SUN: '0.025', TRX: '0.13' },
    }),
    ...overrides,
  } as any
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('sunswap tool handlers', () => {
  let kit: ReturnType<typeof mockKit>
  let api: ReturnType<typeof mockApi>
  let handlers: Record<string, ToolHandler>

  beforeEach(() => {
    jest.clearAllMocks()
    kit = mockKit()
    api = mockApi()
    handlers = collectHandlers({ api, kit })
  })

  // =========================================================================
  // READ-ONLY tools
  // =========================================================================

  describe('sunswap_get_wallet_address', () => {
    it('returns the wallet address in expected shape', async () => {
      const result = await handlers.sunswap_get_wallet_address({ network: 'nile' })
      const data = jsonOf(result)

      expect(data.address).toBe('TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR')
      expect(data.network).toBe('nile')
      expect(kit.wallet.getAddress).toHaveBeenCalled()
    })

    it('defaults network to mainnet when omitted', async () => {
      const result = await handlers.sunswap_get_wallet_address({})
      expect(jsonOf(result).network).toBe('mainnet')
    })
  })

  describe('sunswap_get_balances', () => {
    const params = {
      network: 'mainnet',
      ownerAddress: 'TOwner1',
      tokens: [{ type: 'TRX' as const }],
    }

    it('returns balances from kit.getBalances', async () => {
      const result = await handlers.sunswap_get_balances(params)
      const data = jsonOf(result)

      expect(data).toEqual([{ address: 'TAddr1', type: 'TRX', balance: '100000000' }])
      expect(kit.getBalances).toHaveBeenCalledWith(
        expect.objectContaining({ network: 'mainnet', ownerAddress: 'TOwner1' }),
      )
    })

    it('limits the batch before reading balances and reuses repeated assets in input order', async () => {
      const token = { type: 'TRC20', tokenAddress: v2Amounts.tokenA }
      const native = { type: 'TRX' }
      expect(
        (
          await handlers.sunswap_get_balances({
            ...params,
            tokens: Array(17).fill(native),
          })
        ).isError,
      ).toBe(true)
      expect(kit.getBalances).not.toHaveBeenCalled()
      const nativeBalance = { ...native, address: params.ownerAddress, balance: '3' }
      const tokenBalance = { ...token, address: params.ownerAddress, balance: '7' }
      kit.getBalances.mockResolvedValueOnce([tokenBalance]).mockResolvedValueOnce([nativeBalance])
      const input = [
        token,
        native,
        { ...token, tokenAddress: TronWeb.address.toHex(token.tokenAddress) },
        native,
      ]
      const result = await handlers.sunswap_get_balances({ ...params, tokens: input })
      expect(kit.getBalances).toHaveBeenCalledTimes(2)
      expect(jsonOf(result)).toEqual([
        tokenBalance,
        nativeBalance,
        { ...tokenBalance, tokenAddress: TronWeb.address.toHex(token.tokenAddress) },
        nativeBalance,
      ])
    })

    it('sends the same TRON contract address when the first request uses EVM hex', async () => {
      const hex = TronWeb.address.toHex(v2Amounts.tokenA)
      const tokenAddress = `0x${hex.slice(2)}`
      const tokens = [tokenAddress, v2Amounts.tokenA].map((address) => ({
        type: 'TRC20',
        tokenAddress: address,
      }))
      kit.getBalances.mockResolvedValueOnce([
        { address: params.ownerAddress, balance: '7', type: 'TRC20', tokenAddress: hex },
      ])
      const result = await handlers.sunswap_get_balances({ ...params, tokens })
      expect(kit.getBalances).toHaveBeenCalledTimes(1)
      expect(kit.getBalances).toHaveBeenCalledWith(
        expect.objectContaining({
          tokens: [expect.objectContaining({ tokenAddress: hex.toLowerCase() })],
        }),
      )
      expect(
        jsonOf(result).map((balance: { tokenAddress: string }) => balance.tokenAddress),
      ).toEqual([tokenAddress, v2Amounts.tokenA])
    })

    it('stops scheduling reads when the balance deadline expires', async () => {
      const deadline = new AbortController()
      const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
      try {
        kit.getBalances.mockImplementationOnce(async () => {
          deadline.abort()
          return [{ type: 'TRX', address: params.ownerAddress, balance: '1' }]
        })
        const result = await handlers.sunswap_get_balances({
          ...params,
          tokens: [{ type: 'TRX' }, { type: 'TRC20', tokenAddress: v2Amounts.tokenA }],
        })
        expect(result.isError).toBe(true)
        expect(kit.getBalances).toHaveBeenCalledTimes(1)
      } finally {
        timeout.mockRestore()
      }
    })

    it('returns isError on failure', async () => {
      kit.getBalances.mockRejectedValueOnce(new Error('rpc timeout'))
      const result = await handlers.sunswap_get_balances(params)

      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('rpc timeout')
    })
  })

  describe('sunswap_quote_exact_input', () => {
    const params = {
      routerAddress: 'TRouter1',
      args: ['0x01', '1000000'],
    }

    it('returns quote result', async () => {
      const result = await handlers.sunswap_quote_exact_input(params)
      expect(jsonOf(result).result).toBe('99000000')
      expect(kit.quoteExactInput).toHaveBeenCalledWith(
        expect.objectContaining({ routerAddress: 'TRouter1', args: params.args }),
      )
    })

    it('returns isError on failure', async () => {
      kit.quoteExactInput.mockRejectedValueOnce(new Error('out of energy'))
      const result = await handlers.sunswap_quote_exact_input(params)

      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('out of energy')
    })
  })

  describe('sunswap_get_token_price', () => {
    it('returns prices from api.getPrice', async () => {
      const result = await handlers.sunswap_get_token_price({ symbol: 'SUN,TRX' })
      const data = jsonOf(result)

      expect(data.code).toBe(0)
      expect(data.data.SUN).toBe('0.025')
      expect(api.getPrice).toHaveBeenCalledWith({ tokenAddress: undefined, symbol: 'SUN,TRX' })
    })

    it('passes tokenAddress', async () => {
      await handlers.sunswap_get_token_price({ tokenAddress: 'TToken1' })
      expect(api.getPrice).toHaveBeenCalledWith(
        expect.objectContaining({ tokenAddress: 'TToken1' }),
      )
    })

    it('returns isError on failure', async () => {
      api.getPrice.mockRejectedValueOnce(new Error('api down'))
      const result = await handlers.sunswap_get_token_price({ symbol: 'SUN' })

      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('api down')
    })
  })

  // =========================================================================
  // WRITE tools — success + error paths
  // =========================================================================

  describe('sunswap_swap_exact_input', () => {
    const params = {
      routerAddress: 'TCFNp179Lg46D16zKoumd4Poa2WFFdtqYj',
      args: [
        ['TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', 'TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR'],
        ['v2'],
        [2],
        [0],
        ['1000000', '950000', 'TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR', 1800000000],
      ],
    }

    it('returns tx result from kit.swapExactInput for allowed SmartExchangeRouter swap', async () => {
      const result = await handlers.sunswap_swap_exact_input(params)
      expect(jsonOf(result).txid).toBe('tx-swap-input')
      expect(kit.swapExactInput).toHaveBeenCalledWith(
        expect.objectContaining({
          network: 'mainnet',
          routerAddress: 'TCFNp179Lg46D16zKoumd4Poa2WFFdtqYj',
          functionName: 'swapExactInput',
        }),
      )
    })

    it.each([
      [
        'sunswap_swap_exact_input',
        'swapExactInput',
        'routerAddress',
        'TCFNp179Lg46D16zKoumd4Poa2WFFdtqYj',
      ],
      [
        'sunswap_v2_add_liquidity',
        'sendContractTx',
        'routerAddress',
        'TNJVzGqKBWkJxJB5XYSqGAwUTV15U24pPq',
      ],
      [
        'sunswap_v3_collect',
        'collectPositionV3',
        'positionManagerAddress',
        'TLSWrv7eC1AZCXkRjpqMZUmvgd99cj7pPF',
      ],
    ])(
      '%s admits either TRON encoding of its official mainnet target',
      async (tool, method, field, address) => {
        const hex = TronWeb.address.toHex(address).toUpperCase()
        for (const target of [address, hex]) {
          const response = await handlers[tool]({ ...params, ...v2Amounts, [field]: target })
          expect(response.isError).not.toBe(true)
          expect(kit[method]).toHaveBeenLastCalledWith(
            expect.objectContaining({ [method === 'sendContractTx' ? 'address' : field]: address }),
          )
        }
        const invalidChecksum = address.slice(0, -1) + 'A'
        for (const target of [hex.slice(2), '0x' + hex.slice(2), invalidChecksum, hex + '00']) {
          expect((await handlers[tool]({ ...params, ...v2Amounts, [field]: target })).isError).toBe(
            true,
          )
        }
        expect((await handlers[tool]({ ...params, network: 'nile', [field]: hex })).isError).toBe(
          true,
        )
        expect(kit[method]).toHaveBeenCalledTimes(2)
      },
    )

    it('encodes equivalent Smart Router recipient representations identically with the real tuple encoder', async () => {
      const owner = 'TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR'
      const tronHex = TronWeb.address.toHex(owner)
      const ethHex = '0x' + tronHex.slice(2)
      const tupleType = '(uint256,uint256,address,uint256)'
      const expected = utils.abi.encodeParams(
        [tupleType],
        [['1000000', '950000', ethHex, 1800000000]],
      )
      for (const to of [owner, tronHex, ethHex]) {
        for (const tuple of [
          [1000000, 950000, to, 1800000000],
          { to, deadline: 1800000000, amountOutMin: 950000, amountIn: 1000000 },
        ]) {
          const result = await handlers.sunswap_swap_exact_input({
            ...params,
            args: [...params.args.slice(0, 4), tuple],
          })
          expect(result.isError).not.toBe(true)
          const { args } = kit.swapExactInput.mock.lastCall[0]
          expect(utils.abi.encodeParams([tupleType], [args[4]])).toBe(expected)
        }
      }
    })

    it('encodes V3 tuple addresses and preserves the packed path', async () => {
      const owner = 'TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR'
      const token = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'
      const recipient = '0x' + TronWeb.address.toHex(owner).slice(2)
      const tokenHex = '0x' + TronWeb.address.toHex(token).slice(2)
      const path = tokenHex + '000bb8' + recipient.slice(2)
      const routerAddress = 'TQAvWQpT9H916GckwWDJNhYZvQMkuRL7PN'
      const common = { recipient: owner, amountIn: 100, amountOutMinimum: 99, deadline: 1200 }
      const cases = [
        {
          fn: 'exactInput',
          obj: { ...common, path },
          input: [path, owner, 1200, 100, 99],
          expected: [path, recipient, 1200, 100, 99],
          type: '(bytes,address,uint256,uint256,uint256)',
        },
        {
          fn: 'exactInputSingle',
          obj: { ...common, tokenIn: token, tokenOut: owner, fee: 3000, sqrtPriceLimitX96: 0 },
          input: [token, owner, 3000, owner, 1200, 100, 99, 0],
          expected: [tokenHex, recipient, 3000, recipient, 1200, 100, 99, 0],
          type: '(address,address,uint24,address,uint256,uint256,uint256,uint160)',
        },
      ]
      for (const { fn, obj, input, expected, type } of cases) {
        for (const tuple of [obj, input]) {
          const result = await handlers.sunswap_swap_exact_input({
            routerAddress,
            functionName: fn,
            args: [tuple],
          })
          expect(result.isError).not.toBe(true)
          expect(utils.abi.encodeParams([type], kit.swapExactInput.mock.lastCall[0].args)).toBe(
            utils.abi.encodeParams([type], [expected]),
          )
        }
      }
      const invalid = await handlers.sunswap_swap_exact_input({
        routerAddress,
        functionName: 'exactInputSingle',
        args: [{ ...cases[1].obj, tokenIn: '0x' + 'aB'.repeat(20) }],
      })
      expect(invalid.isError).toBe(true)
      expect(kit.swapExactInput).toHaveBeenCalledTimes(4)
    })

    it('uses the kit deployment network on all seven guarded writes and honors explicit overrides', async () => {
      kit.network = 'nile'
      const v2 = 'TMn1qrmYUMSTXo9babrJLzepKZoPC7M6Sy'
      const v3 = 'TPQzqHbCzQfoVdAV6bLwGDos8Lk2UjXz2R'
      const position = {
        tokenId: '1',
        positionManagerAddress: v3,
        amount0Desired: '2',
        amount1Desired: '2',
        amount0Min: '1',
        amount1Min: '0',
      }
      const cases = [
        [
          'sunswap_swap_exact_input',
          'swapExactInput',
          { ...params, routerAddress: 'TB6xBCixqRPUSKiXb45ky1GhChFJ7qrfFj' },
        ],
        ['sunswap_v2_add_liquidity', 'sendContractTx', { routerAddress: v2, ...v2Amounts }],
        ['sunswap_v2_remove_liquidity', 'removeLiquidityV2', { routerAddress: v2 }],
        ['sunswap_v3_collect', 'collectPositionV3', { positionManagerAddress: v3 }],
        ['sunswap_v3_mint_position', 'mintPositionV3', position],
        ['sunswap_v3_increase_liquidity', 'increaseLiquidityV3', position],
        ['sunswap_v3_decrease_liquidity', 'decreaseLiquidityV3', position],
      ] as const
      for (const [tool, method, input] of cases) {
        await handlers[tool](input)
        expect(kit[method]).toHaveBeenCalledWith(expect.objectContaining({ network: 'nile' }))
        const rejected = await handlers[tool]({ ...input, network: 'mainnet' })
        expect(rejected.isError).toBe(true)
        expect(kit[method]).toHaveBeenCalledTimes(1)
      }
      expect((await handlers.sunswap_swap_exact_input(params)).isError).toBe(true)
      expect(
        (await handlers.sunswap_swap_exact_input({ ...params, network: 'mainnet' })).isError,
      ).not.toBe(true)
      expect(kit.swapExactInput.mock.lastCall[0].network).toBe('mainnet')
    })

    it('allows native TRX input across Base58, TRON hex, and EVM hex when attached value matches amountIn', async () => {
      for (const nativeTrx of [
        'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb',
        '410000000000000000000000000000000000000000',
        '0x0000000000000000000000000000000000000000',
      ]) {
        const result = await handlers.sunswap_swap_exact_input({
          routerAddress: 'TCFNp179Lg46D16zKoumd4Poa2WFFdtqYj',
          args: [
            [nativeTrx, 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'],
            ['v2'],
            [2],
            [0],
            {
              amountIn: '5000000',
              amountOutMin: '600000',
              to: 'TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR',
              deadline: 1800000000,
            },
          ],
          value: '5000000',
        })
        expect(jsonOf(result).txid).toBe('tx-swap-input')
        expect(kit.swapExactInput).toHaveBeenLastCalledWith(
          expect.objectContaining({ value: '5000000' }),
        )
      }
    })

    it('rejects arbitrary non-router contract addresses (e.g. TRC20 token)', async () => {
      const result = await handlers.sunswap_swap_exact_input({
        ...params,
        routerAddress: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
      })

      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('not an allowed official SUNSwap swap router')
      expect(kit.swapExactInput).not.toHaveBeenCalled()
    })

    it('rejects non-swap function names such as transfer or approve', async () => {
      const result = await handlers.sunswap_swap_exact_input({
        ...params,
        functionName: 'transfer',
      })

      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('not allowed on SUNSwap SmartExchangeRouter')
      expect(kit.swapExactInput).not.toHaveBeenCalled()
    })

    it('binds each checked recipient and SDK signing request to the same instance', async () => {
      const alice = TronWeb.address.fromHex('41' + '01'.repeat(20))
      const bob = TronWeb.address.fromHex('41' + '02'.repeat(20))
      function walletFixture(owner: string) {
        const wallet = {
          type: 'fixture',
          getAddress: jest.fn().mockResolvedValue(owner),
          getTronWeb: jest.fn().mockResolvedValue({
            contract: () => ({}),
            transactionBuilder: {
              triggerSmartContract: (
                _target: string,
                _selector: string,
                _options: unknown,
                args: { value: unknown }[],
              ) => ({ recipient: args[3].value }),
            },
          }),
          signAndBroadcast: jest.fn().mockResolvedValue({ result: true, txid: 'fixture' }),
          signMessage: jest.fn(),
          signTypedData: jest.fn(),
        }
        return { wallet, tools: collectHandlers({ api, kit: new SunKit({ wallet }) }) }
      }
      const first = walletFixture(alice)
      const second = walletFixture(bob)
      const swap = (recipient: string) => ({
        routerAddress: 'TNJVzGqKBWkJxJB5XYSqGAwUTV15U24pPq',
        functionName: 'swapExactTokensForTokens',
        args: ['10', '9', [alice, bob], recipient, 1800000000],
        abi: [
          {
            name: 'swapExactTokensForTokens',
            type: 'function',
            inputs: ['uint256', 'uint256', 'address[]', 'address', 'uint256'].map((type) => ({
              type,
            })),
          },
        ],
      })
      const results = await Promise.all([
        first.tools.sunswap_swap_exact_input(swap(bob)),
        second.tools.sunswap_swap_exact_input(swap(alice)),
        first.tools.sunswap_swap_exact_input(swap(alice)),
        second.tools.sunswap_swap_exact_input(swap(bob)),
        second.tools.sunswap_get_wallet_address({}),
      ])
      expect(results.slice(0, 2).every((result) => result.isError)).toBe(true)
      expect(jsonOf(results[4]).address).toBe(bob)
      for (const [instance, address] of [
        [first, alice],
        [second, bob],
      ] as const) {
        expect(instance.wallet.signAndBroadcast).toHaveBeenCalledTimes(1)
        expect(instance.wallet.signAndBroadcast).toHaveBeenCalledWith(
          { recipient: '0x' + TronWeb.address.toHex(address).slice(2).toLowerCase() },
          'mainnet',
        )
      }
    })

    it('rejects swap recipient mismatching the active wallet address', async () => {
      const result = await handlers.sunswap_swap_exact_input({
        ...params,
        args: [
          ['TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', 'TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR'],
          ['v2'],
          [2],
          [0],
          ['1000000', '950000', 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', 1800000000],
        ],
      })

      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('must match the active wallet address')
      expect(kit.swapExactInput).not.toHaveBeenCalled()
    })

    it('rejects unexpected attached TRX value on TRC20-input swaps', async () => {
      const result = await handlers.sunswap_swap_exact_input({
        ...params,
        value: '1000000',
      })

      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('Attached TRX value must be 0')
      expect(kit.swapExactInput).not.toHaveBeenCalled()
    })

    it('rejects tampered custom ABI signatures', async () => {
      const result = await handlers.sunswap_swap_exact_input({
        ...params,
        abi: [
          {
            type: 'function',
            name: 'swapExactInput',
            stateMutability: 'nonpayable',
            inputs: [
              { name: 'to', type: 'address' },
              { name: 'amount', type: 'uint256' },
            ],
          },
        ],
      })

      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('does not match canonical signature')
      expect(kit.swapExactInput).not.toHaveBeenCalled()
    })

    it('returns isError on failure', async () => {
      kit.swapExactInput.mockRejectedValueOnce(new Error('insufficient balance'))
      const result = await handlers.sunswap_swap_exact_input(params)

      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('insufficient balance')
    })
  })

  describe('sunswap_v2_add_liquidity', () => {
    const params = {
      routerAddress: 'TNJVzGqKBWkJxJB5XYSqGAwUTV15U24pPq',
      ...v2Amounts,
    }

    it('keeps original desired amounts and rounds both default floors up', async () => {
      const result = await handlers.sunswap_v2_add_liquidity(params)
      expect(jsonOf(result).txid).toBe('tx-v2-add')
      expect(kit.sendContractTx).toHaveBeenCalledWith(
        expect.objectContaining({
          functionName: 'addLiquidity',
          args: [
            params.tokenA,
            params.tokenB,
            '101',
            '200000',
            '96',
            '190000',
            expect.any(String),
            expect.any(Number),
          ],
        }),
      )
    })

    it.each([true, false])(
      'preserves native and token floors in either token order',
      async (nativeFirst) => {
        const trx = 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb'
        const token = params.tokenA
        await handlers.sunswap_v2_add_liquidity({
          ...params,
          tokenA: nativeFirst ? trx : token,
          tokenB: nativeFirst ? token : trx,
          amountAMin: '55',
          amountBMin: '66',
        })
        expect(kit.ensureTokenAllowance).toHaveBeenCalledTimes(1)
        expect(kit.sendContractTx).toHaveBeenCalledWith(
          expect.objectContaining({
            functionName: 'addLiquidityETH',
            value: nativeFirst ? '101' : '200000',
            args: [
              token,
              nativeFirst ? '200000' : '101',
              nativeFirst ? '66' : '55',
              nativeFirst ? '55' : '66',
              expect.any(String),
              expect.any(Number),
            ],
          }),
        )
      },
    )

    it('rejects untrusted routerAddress before approving tokens', async () => {
      const result = await handlers.sunswap_v2_add_liquidity({
        ...params,
        routerAddress: 'TAttackerSpender999',
      })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('not an allowed official SUNSwap V2 Router')
      expect(kit.sendContractTx).not.toHaveBeenCalled()
    })

    it('rejects recipient to address mismatching active wallet', async () => {
      const result = await handlers.sunswap_v2_add_liquidity({
        ...params,
        to: 'TAttackerRecipient999',
      })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('must match the active wallet address')
      expect(kit.sendContractTx).not.toHaveBeenCalled()
    })

    it('returns isError on failure', async () => {
      kit.sendContractTx.mockRejectedValueOnce(new Error('slippage too high'))
      const result = await handlers.sunswap_v2_add_liquidity(params)

      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('slippage too high')
    })
  })

  describe('sunswap_v2_remove_liquidity', () => {
    const params = {
      routerAddress: 'TNJVzGqKBWkJxJB5XYSqGAwUTV15U24pPq',
      tokenA: 'TTokenA',
      tokenB: 'TTokenB',
      liquidity: '50000',
    }

    it('delegates to kit.removeLiquidityV2', async () => {
      const result = await handlers.sunswap_v2_remove_liquidity(params)
      expect(jsonOf(result).txid).toBe('tx-v2-rm')
      expect(kit.removeLiquidityV2).toHaveBeenCalledWith(expect.objectContaining(params))
    })

    it('rejects untrusted routerAddress before approving LP tokens', async () => {
      const result = await handlers.sunswap_v2_remove_liquidity({
        ...params,
        routerAddress: 'TAttackerSpender999',
      })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('not an allowed official SUNSwap V2 Router')
      expect(kit.removeLiquidityV2).not.toHaveBeenCalled()
    })

    it('rejects recipient to address mismatching active wallet', async () => {
      const result = await handlers.sunswap_v2_remove_liquidity({
        ...params,
        to: 'TAttackerRecipient999',
      })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('must match the active wallet address')
      expect(kit.removeLiquidityV2).not.toHaveBeenCalled()
    })

    it('returns isError on failure', async () => {
      kit.removeLiquidityV2.mockRejectedValueOnce(new Error('insufficient LP'))
      const result = await handlers.sunswap_v2_remove_liquidity(params)

      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('insufficient LP')
    })
  })

  it('validates tick ordering, V4 pool-creation sqrtPriceX96, TRC20 tokenAddress, and non-empty price queries', async () => {
    const v3Pm = 'TLSWrv7eC1AZCXkRjpqMZUmvgd99cj7pPF'
    expect(
      (
        await handlers.sunswap_v3_mint_position({
          positionManagerAddress: v3Pm,
          token0: 'TToken0',
          token1: 'TToken1',
          tickLower: 120,
          tickUpper: 60,
          amount0Desired: '1000',
        })
      ).isError,
    ).toBe(true)

    expect(
      (
        await handlers.sunswap_v4_mint_position({
          token0: 'TToken0',
          token1: 'TToken1',
          createPoolIfNeeded: true,
          amount0Desired: '1000',
        })
      ).isError,
    ).toBe(true)

    expect(
      (
        await handlers.sunswap_get_balances({
          tokens: [{ type: 'TRC20' }],
        })
      ).isError,
    ).toBe(true)

    expect((await handlers.sunswap_get_token_price({})).isError).toBe(true)
  })

  it.each([
    ['sunswap_v3_mint_position', 'mintPositionV3'],
    ['sunswap_v3_increase_liquidity', 'increaseLiquidityV3'],
  ] as const)('sets integer minimums before %s enters SunKit', async (name, method) => {
    const input = {
      tokenId: '1',
      positionManagerAddress: 'TLSWrv7eC1AZCXkRjpqMZUmvgd99cj7pPF',
      amount0Desired: '101',
      amount1Desired: '1',
    }
    await handlers[name](input)
    expect(kit[method]).toHaveBeenCalledWith(
      expect.objectContaining({ amount0Min: '96', amount1Min: '1' }),
    )
    kit[method].mockClear()
    expect((await handlers[name]({ ...input, amount1Desired: undefined })).isError).toBe(true)
    expect(kit[method]).not.toHaveBeenCalled()
  })

  it.each([
    ['sunswap_v3_mint_position', 'mintPositionV3'],
    ['sunswap_v3_increase_liquidity', 'increaseLiquidityV3'],
    ['sunswap_v4_mint_position', 'mintPositionV4'],
    ['sunswap_v4_increase_liquidity', 'increaseLiquidityV4'],
  ] as const)(
    'requires two explicit positive budgets before %s enters SunKit',
    async (name, method) => {
      const input = {
        positionManagerAddress: 'TLSWrv7eC1AZCXkRjpqMZUmvgd99cj7pPF',
        amount0Desired: '2',
        amount1Desired: '3',
        amount0Min: '1',
        amount1Min: '1',
      }
      for (const key of ['amount0Desired', 'amount1Desired']) {
        for (const amount of [undefined, '0', '00', '-1']) {
          expect((await handlers[name]({ ...input, [key]: amount })).isError).toBe(true)
        }
      }
      expect(kit[method]).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['sunswap_v3_increase_liquidity', 'increaseLiquidityV3'],
    ['sunswap_v4_increase_liquidity', 'increaseLiquidityV4'],
  ] as const)('stops %s on failed or malformed position reads', async (name, method) => {
    const input = {
      positionManagerAddress: 'TLSWrv7eC1AZCXkRjpqMZUmvgd99cj7pPF',
      tokenId: '1',
      token0: v2Amounts.tokenB,
      token1: v2Amounts.tokenA,
      amount0Desired: '1',
      amount1Desired: '2',
    }
    kit.readContract.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce([])
    expect((await handlers[name](input)).isError).toBe(true)
    expect((await handlers[name](input)).isError).toBe(true)
    expect(kit[method]).not.toHaveBeenCalled()
  })

  it('requires quoted floors before V3 decrease enters SunKit', async () => {
    const input = {
      positionManagerAddress: 'TLSWrv7eC1AZCXkRjpqMZUmvgd99cj7pPF',
      tokenId: '1',
      liquidity: '3',
    }
    expect((await handlers.sunswap_v3_decrease_liquidity(input)).isError).toBe(true)
    expect(kit.decreaseLiquidityV3).not.toHaveBeenCalled()
    await handlers.sunswap_v3_decrease_liquidity({ ...input, amount0Min: '1', amount1Min: '0' })
    expect(kit.decreaseLiquidityV3).toHaveBeenCalledWith(
      expect.objectContaining({ amount0Min: '1', amount1Min: '0' }),
    )
  })

  describe('sunswap_v3_mint_position', () => {
    const params = {
      positionManagerAddress: 'TLSWrv7eC1AZCXkRjpqMZUmvgd99cj7pPF',
      token0: 'TToken0',
      token1: 'TToken1',
      fee: 3000,
      tickLower: -887220,
      tickUpper: 887220,
      amount0Desired: '100000',
      amount1Desired: '200000',
      amount0Min: '95000',
      amount1Min: '190000',
    }

    it('delegates to kit.mintPositionV3', async () => {
      const result = await handlers.sunswap_v3_mint_position(params)
      const data = jsonOf(result)

      expect(data.txid).toBe('tx-v3-mint')
      expect(data.tokenId).toBe('12345')
      expect(kit.mintPositionV3).toHaveBeenCalledWith(expect.objectContaining(params))
    })

    it('rejects untrusted positionManagerAddress before approving tokens', async () => {
      const result = await handlers.sunswap_v3_mint_position({
        ...params,
        positionManagerAddress: 'TAttackerPosMgr999',
      })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain(
        'not an allowed official SUNSwap V3 NonfungiblePositionManager',
      )
      expect(kit.mintPositionV3).not.toHaveBeenCalled()
    })

    it('returns isError on failure', async () => {
      kit.mintPositionV3.mockRejectedValueOnce(new Error('tick out of range'))
      const result = await handlers.sunswap_v3_mint_position(params)

      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('tick out of range')
    })
  })

  describe('sunswap_v3_increase_liquidity', () => {
    const params = {
      positionManagerAddress: 'TLSWrv7eC1AZCXkRjpqMZUmvgd99cj7pPF',
      tokenId: '12345',
      amount0Desired: '50000',
      amount1Desired: '100000',
      amount0Min: '49000',
      amount1Min: '98000',
      deadline: 1700000000,
    }

    it('delegates to kit.increaseLiquidityV3', async () => {
      const result = await handlers.sunswap_v3_increase_liquidity(params)
      expect(jsonOf(result).txid).toBe('tx-v3-inc')
      expect(kit.increaseLiquidityV3).toHaveBeenCalledWith(
        expect.objectContaining({ tokenId: '12345', token0: undefined, token1: undefined }),
      )
    })

    it('binds each supplied side before entering SunKit', async () => {
      for (const hints of [
        { token0: v2Amounts.tokenA },
        { token1: v2Amounts.tokenB },
        { token0: v2Amounts.tokenA, token1: v2Amounts.tokenA },
        { token0: v2Amounts.tokenB, token1: params.positionManagerAddress },
      ]) {
        expect(
          (await handlers.sunswap_v3_increase_liquidity({ ...params, ...hints })).isError,
        ).toBe(true)
      }
      expect(kit.increaseLiquidityV3).not.toHaveBeenCalled()
    })

    it.each([
      { token0: positionToken0, expected0: v2Amounts.tokenB },
      { token1: positionToken1, expected1: v2Amounts.tokenA },
      {
        token0: positionToken1,
        token1: positionToken0,
        expected0: v2Amounts.tokenA,
        expected1: v2Amounts.tokenB,
      },
    ])(
      'preserves supplied approval sides and budgets using canonical addresses and ABI',
      async ({ token0, token1, expected0, expected1 }) => {
        const result = await handlers.sunswap_v3_increase_liquidity({
          ...params,
          token0,
          token1,
          abi: [],
        })
        expect(result.isError).not.toBe(true)
        expect(kit.readContract).toHaveBeenCalledWith(
          {
            address: params.positionManagerAddress,
            functionName: 'positions',
            args: [params.tokenId],
            abi: SUNSWAP_V3_POSITION_MANAGER_MIN_ABI,
          },
          'mainnet',
        )
        expect(kit.increaseLiquidityV3).toHaveBeenCalledWith(
          expect.objectContaining({
            ...params,
            abi: SUNSWAP_V3_POSITION_MANAGER_MIN_ABI,
            token0: expected0,
            token1: expected1,
          }),
        )
      },
    )

    it('rejects untrusted positionManagerAddress before approving tokens', async () => {
      const result = await handlers.sunswap_v3_increase_liquidity({
        ...params,
        positionManagerAddress: 'TAttackerPosMgr999',
      })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain(
        'not an allowed official SUNSwap V3 NonfungiblePositionManager',
      )
      expect(kit.increaseLiquidityV3).not.toHaveBeenCalled()
    })

    it('returns isError on failure', async () => {
      kit.increaseLiquidityV3.mockRejectedValueOnce(new Error('position closed'))
      const result = await handlers.sunswap_v3_increase_liquidity(params)

      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('position closed')
    })
  })

  describe('sunswap_v3_decrease_liquidity', () => {
    const params = {
      positionManagerAddress: 'TLSWrv7eC1AZCXkRjpqMZUmvgd99cj7pPF',
      tokenId: '12345',
      liquidity: '30000',
      amount0Min: '14000',
      amount1Min: '29000',
      deadline: 1700000000,
    }

    it('delegates to kit.decreaseLiquidityV3', async () => {
      const result = await handlers.sunswap_v3_decrease_liquidity(params)
      expect(jsonOf(result).txid).toBe('tx-v3-dec')
      expect(kit.decreaseLiquidityV3).toHaveBeenCalledWith(
        expect.objectContaining({ tokenId: '12345' }),
      )
    })

    it('rejects untrusted positionManagerAddress', async () => {
      const result = await handlers.sunswap_v3_decrease_liquidity({
        ...params,
        positionManagerAddress: 'TAttackerPosMgr999',
      })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain(
        'not an allowed official SUNSwap V3 NonfungiblePositionManager',
      )
      expect(kit.decreaseLiquidityV3).not.toHaveBeenCalled()
    })

    it('returns isError on failure', async () => {
      kit.decreaseLiquidityV3.mockRejectedValueOnce(new Error('not enough liquidity'))
      const result = await handlers.sunswap_v3_decrease_liquidity(params)

      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('not enough liquidity')
    })
  })

  // =========================================================================
  // V3 COLLECT
  // =========================================================================

  describe('sunswap_v3_collect', () => {
    const params = {
      positionManagerAddress: 'TLSWrv7eC1AZCXkRjpqMZUmvgd99cj7pPF',
      tokenId: '12345',
    }

    it('delegates to kit.collectPositionV3', async () => {
      const result = await handlers.sunswap_v3_collect(params)
      const data = jsonOf(result)

      expect(data.estimatedFees.amount0).toBe('100')
      expect(data.estimatedFees.amount1).toBe('200')
      expect(data.txResult.txid).toBe('tx-v3-collect')
      expect(kit.collectPositionV3).toHaveBeenCalledWith(
        expect.objectContaining({ tokenId: '12345' }),
      )
    })

    it('forwards optional recipient across Base58, TRON hex, and EVM hex when matching active wallet', async () => {
      const owner = 'TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR'
      const tronHex = TronWeb.address.toHex(owner)
      const evmHex = '0x' + tronHex.slice(2).toLowerCase()
      for (const recipient of [owner, tronHex, evmHex]) {
        const res = await handlers.sunswap_v3_collect({
          ...params,
          recipient,
        })
        expect(res.isError).not.toBe(true)
        expect(kit.collectPositionV3).toHaveBeenLastCalledWith(
          expect.objectContaining({ recipient: owner }),
        )
      }
    })

    it('rejects external recipient mismatching active wallet', async () => {
      const result = await handlers.sunswap_v3_collect({
        ...params,
        recipient: 'TAttackerRecipient999',
      })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('must match the active wallet address')
      expect(kit.collectPositionV3).not.toHaveBeenCalled()
    })

    it('returns isError on failure', async () => {
      kit.collectPositionV3.mockRejectedValueOnce(new Error('no fees to collect'))
      const result = await handlers.sunswap_v3_collect(params)

      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('no fees to collect')
    })
  })

  // =========================================================================
  // V4 tools
  // =========================================================================

  it('accepts zero swap slippage while keeping one outside the swap range', () => {
    const schema = optionalSlippageParam('swap')
    expect(schema.safeParse(0).success).toBe(true)
    expect(schema.safeParse(1).success).toBe(false)
  })

  it.each([
    ['sunswap_v4_mint_position', 'mintPositionV4'],
    ['sunswap_v4_increase_liquidity', 'increaseLiquidityV4'],
  ] as const)('passes V4 percentage points to the SDK for %s', async (name, method) => {
    const schema = optionalV4SlippageParam()
    for (const [value, percent] of [
      [undefined, 5],
      [0.05, 5],
      [0.005, 0.5],
      [1, 1],
      [5, 5],
      [0, 0],
    ]) {
      const slippage = schema.parse(value)
      await handlers[name]({
        tokenId: '1',
        token0: v2Amounts.tokenA,
        token1: v2Amounts.tokenB,
        amount0Desired: '1',
        amount1Desired: '2',
        slippage,
      })
      expect(kit[method]).toHaveBeenLastCalledWith(expect.objectContaining({ slippage: percent }))
    }
    for (const value of [-1, 100]) expect(schema.safeParse(value).success).toBe(false)
  })

  it('rejects an imprecise native V4 maximum before approval', async () => {
    const input = {
      token0: 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb',
      token1: v2Amounts.tokenA,
      amount0Desired: String(Number.MAX_SAFE_INTEGER),
      amount1Desired: '1',
    }
    expect((await handlers.sunswap_v4_mint_position(input)).isError).toBe(true)
    expect(kit.mintPositionV4).not.toHaveBeenCalled()
    expect((await handlers.sunswap_v4_mint_position({ ...input, slippage: 0 })).isError).not.toBe(
      true,
    )
  })

  describe('sunswap_v4_mint_position', () => {
    const params = {
      token0: v2Amounts.tokenA,
      token1: v2Amounts.tokenB,
      fee: 500,
      amount0Desired: '100000',
      amount1Desired: '200000',
    }

    it('delegates to kit.mintPositionV4', async () => {
      const result = await handlers.sunswap_v4_mint_position(params)
      const data = jsonOf(result)

      expect(data.txResult.txid).toBe('tx-v4-mint')
      expect(kit.mintPositionV4).toHaveBeenCalledWith(
        expect.objectContaining({
          token0: v2Amounts.tokenA,
          token1: v2Amounts.tokenB,
        }),
      )
    })

    it.each([false, undefined])(
      'rejects an initial price when creation consent is %s',
      async (createPoolIfNeeded) => {
        const result = await handlers.sunswap_v4_mint_position({
          ...params,
          createPoolIfNeeded,
          sqrtPriceX96: '1',
        })
        expect(result.isError).toBe(true)
        expect(kit.mintPositionV4).not.toHaveBeenCalled()
      },
    )

    it('forwards an explicitly authorized initial price', async () => {
      const input = {
        ...params,
        createPoolIfNeeded: true,
        sqrtPriceX96: '79228162514264337593543950336',
      }
      const result = await handlers.sunswap_v4_mint_position(input)
      expect(result.isError).not.toBe(true)
      expect(kit.mintPositionV4).toHaveBeenCalledWith(expect.objectContaining(input))
    })

    it('rejects external recipient mismatching active wallet', async () => {
      const result = await handlers.sunswap_v4_mint_position({
        ...params,
        recipient: 'TAttackerRecipient999',
      })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('must match the active wallet address')
      expect(kit.mintPositionV4).not.toHaveBeenCalled()
    })

    it('returns isError on failure', async () => {
      kit.mintPositionV4.mockRejectedValueOnce(new Error('pool not found'))
      const result = await handlers.sunswap_v4_mint_position(params)

      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('pool not found')
    })
  })

  describe('sunswap_v4_increase_liquidity', () => {
    const params = {
      tokenId: '99',
      token0: v2Amounts.tokenA,
      token1: v2Amounts.tokenB,
      amount0Desired: '50000',
      amount1Desired: '100000',
    }

    it('delegates to kit.increaseLiquidityV4', async () => {
      const result = await handlers.sunswap_v4_increase_liquidity(params)
      const data = jsonOf(result)

      expect(data.txResult.txid).toBe('tx-v4-inc')
      expect(kit.increaseLiquidityV4).toHaveBeenCalledWith(
        expect.objectContaining({ tokenId: '99' }),
      )
    })

    it('binds the reversed input pair, budgets and omitted fee to the Nile NFT', async () => {
      kit.network = 'nile'
      const packed = V4.encodePoolParameters({ tickSpacing: 60 })
      const encoded = utils.abi.encodeParams(
        ['(address,address,address,uint24,bytes32)', 'uint256'],
        [
          [
            '0x' + positionToken0.slice(2),
            '0x' + positionToken1.slice(2),
            '0x' + positionPoolKey.hooks.slice(2),
            3000n,
            packed,
          ],
          0n,
        ],
      )
      kit.readContract.mockImplementationOnce(
        ({ abi }: { abi: Parameters<typeof utils.abi.decodeParamsV2ByABI>[0][] }) =>
          utils.abi.decodeParamsV2ByABI(abi[0], encoded),
      )
      const result = await handlers.sunswap_v4_increase_liquidity({
        ...params,
        token0: '0x' + positionToken1.slice(2),
      })
      expect(result.isError).not.toBe(true)
      expect(kit.readContract).toHaveBeenCalledWith(
        expect.objectContaining({
          address: SunKit.getCLPositionManagerAddress('nile'),
          functionName: 'getPoolAndPositionInfo',
          args: ['99'],
          abi: [
            V4.CLPositionManagerAbi.find(
              (entry) => entry.type === 'function' && entry.name === 'getPoolAndPositionInfo',
            ),
          ],
        }),
        'nile',
      )
      expect(kit.increaseLiquidityV4).toHaveBeenCalledWith(
        expect.objectContaining({
          ...params,
          network: 'nile',
          fee: 3000,
        }),
      )
    })

    it('rejects an inconsistent currency, fee, hook, or packed pool parameter before entering SunKit', async () => {
      for (const [changes, key] of [
        [{ token0: 'TLSWrv7eC1AZCXkRjpqMZUmvgd99cj7pPF' }, positionPoolKey],
        [{ fee: 3000 }, positionPoolKey],
        [{}, { ...positionPoolKey, hooks: positionToken0 }],
        [{}, { ...positionPoolKey, parameters: V4.encodePoolParameters({ tickSpacing: 60 }) }],
        [{}, { ...positionPoolKey, parameters: undefined }],
      ] as const) {
        kit.readContract.mockResolvedValueOnce({ poolKey: key })
        expect(
          (await handlers.sunswap_v4_increase_liquidity({ ...params, ...changes })).isError,
        ).toBe(true)
      }
      expect(kit.increaseLiquidityV4).not.toHaveBeenCalled()
    })

    it('returns isError on failure', async () => {
      kit.increaseLiquidityV4.mockRejectedValueOnce(new Error('position not found'))
      const result = await handlers.sunswap_v4_increase_liquidity(params)

      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('position not found')
    })
  })

  describe('sunswap_v4_decrease_liquidity', () => {
    const params = {
      tokenId: '99',
      liquidity: '20000',
      amount0Min: '1',
      amount1Min: '0',
      token0: 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb',
      token1: v2Amounts.tokenA,
    }

    it('delegates to kit.decreaseLiquidityV4', async () => {
      const result = await handlers.sunswap_v4_decrease_liquidity(params)
      const data = jsonOf(result)

      expect(data.txResult.txid).toBe('tx-v4-dec')
      expect(kit.decreaseLiquidityV4).toHaveBeenCalledWith(
        expect.objectContaining({ tokenId: '99', amount0Min: '1', amount1Min: '0', slippage: 0 }),
      )
    })

    it('keeps explicit floors in currency order with a legacy slippage argument', async () => {
      await handlers.sunswap_v4_decrease_liquidity({
        ...params,
        token0: params.token1,
        token1: params.token0,
        amount0Min: '100',
        slippage: 5,
      })
      expect(kit.decreaseLiquidityV4).toHaveBeenCalledWith(
        expect.objectContaining({
          amount0Min: '0',
          amount1Min: '100',
          slippage: 0,
        }),
      )
    })

    it('requires a positive minimum before starting the withdrawal', async () => {
      const result = await handlers.sunswap_v4_decrease_liquidity({
        ...params,
        amount0Min: undefined,
      })
      expect(result.isError).toBe(true)
      expect(kit.decreaseLiquidityV4).not.toHaveBeenCalled()
    })

    it('returns isError on failure', async () => {
      kit.decreaseLiquidityV4.mockRejectedValueOnce(new Error('insufficient liquidity'))
      const result = await handlers.sunswap_v4_decrease_liquidity(params)

      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('insufficient liquidity')
    })
  })

  describe('sunswap_v4_collect', () => {
    const params = {
      tokenId: '99',
      token0: 'TToken0',
      token1: 'TToken1',
      fee: 500,
    }

    it('delegates to kit.collectPositionV4', async () => {
      const result = await handlers.sunswap_v4_collect(params)
      const data = jsonOf(result)

      expect(data.txResult.txid).toBe('tx-v4-collect')
      expect(kit.collectPositionV4).toHaveBeenCalledWith(expect.objectContaining({ tokenId: '99' }))
    })

    it('returns isError on failure', async () => {
      kit.collectPositionV4.mockRejectedValueOnce(new Error('collect failed'))
      const result = await handlers.sunswap_v4_collect(params)

      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('collect failed')
    })
  })
})
