import {
  MAINNET,
  NILE,
  SunPumpTokenState,
  TRX_ADDRESS,
  WTRX_MAINNET,
  WTRX_NILE,
} from '@sun-protocol/sun-kit'
import { AllowanceTransfer } from '@sun-protocol/permit2-sdk'
import { CommandType } from '@sun-protocol/universal-router-sdk'
import { TronWeb, utils } from 'tronweb'
import { createSimpleSwapTool } from '../../src/tools/sunswap/swap'
import { registerSunswapToolSpec, type SunswapToolsDeps } from '../../src/tools/sunswap/shared'
import { abiAddress } from '../../src/tools/sunswap/swapValidation'
import { fetchFromUrl } from '../../src/utils/httpClient'

jest.mock('../../src/utils/httpClient', () => ({ fetchFromUrl: jest.fn() }))
jest.mock('node:timers/promises', () => ({
  ...jest.requireActual('node:timers/promises'),
  setTimeout: jest.fn().mockResolvedValue(undefined),
}))

const token = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'
const owner = 'TNJVzGqKBWkJxJB5XYSqGAwUTV15U24pPq'
const request = { tokenIn: TRX_ADDRESS, tokenOut: WTRX_MAINNET, amountIn: '100' }
const quote = {
  tokens: [TRX_ADDRESS, WTRX_MAINNET],
  amountInRaw: '100',
  amountIn: '0.0001',
  amountOutRaw: '100',
  amountOut: '0.0001',
  symbols: ['TRX', 'WTRX'],
  poolVersions: ['wtrx'],
  poolFees: ['0'],
  poolKeys: [null],
  impact: '0',
}
const fetchQuote = jest.mocked(fetchFromUrl)
function offer(changes = {}) {
  fetchQuote.mockResolvedValueOnce(JSON.stringify({ code: 0, data: [{ ...quote, ...changes }] }))
}

function setup() {
  const triggerSmartContract = jest.fn().mockResolvedValue({ transaction: { txID: 'offline' } })
  const wallet = {
    getAddress: jest.fn().mockResolvedValue(owner),
    getTronWeb: jest.fn().mockResolvedValue({ transactionBuilder: { triggerSmartContract } }),
    signTypedData: jest.fn().mockResolvedValue('11'.repeat(65)),
    signAndBroadcast: jest.fn().mockResolvedValue({ result: true, txid: 'offline' }),
  }
  const kit = {
    wallet,
    network: 'mainnet',
    ensureTokenAllowance: jest.fn().mockResolvedValue(undefined),
    getSunPumpTokenState: jest.fn().mockResolvedValue(SunPumpTokenState.NOT_EXIST),
    sunpumpBuy: jest.fn(),
    sunpumpSell: jest.fn(),
  }
  let call!: (args: any) => Promise<any>
  registerSunswapToolSpec(
    (_name, _def, handler) => {
      call = handler
    },
    createSimpleSwapTool({ kit } as unknown as SunswapToolsDeps),
  )
  return { kit, call, wallet, triggerSmartContract }
}

beforeEach(() => fetchQuote.mockReset())
afterEach(() => jest.restoreAllMocks())

it.each([
  ['output asset', { tokens: [WTRX_MAINNET, owner] }],
  ['input asset', { tokens: [owner, token] }],
  ['raw input amount', { amountInRaw: '101' }],
  ['extra endpoint after the last pool', { tokens: [WTRX_MAINNET, owner, token] }],
  ['implicit wrap with the wrong currencies', { poolVersions: ['wtrx'] }],
  ['zero output floor', { amountOutRaw: '0' }],
  ['non-string raw output', { amountOutRaw: true }],
])('rejects a mismatched %s before any authorization', async (_case, changes) => {
  const { kit, call, wallet, triggerSmartContract } = setup()
  offer({ tokens: [WTRX_MAINNET, token], poolVersions: ['v2'], ...(changes as object) })
  const result = await call({ ...request, tokenIn: WTRX_MAINNET, tokenOut: token })
  expect(result.isError).toBe(true)
  expect(fetchQuote).toHaveBeenCalledTimes(1)
  expect(kit.ensureTokenAllowance).not.toHaveBeenCalled()
  expect(wallet.signTypedData).not.toHaveBeenCalled()
  expect(triggerSmartContract).not.toHaveBeenCalled()
  expect(wallet.signAndBroadcast).not.toHaveBeenCalled()
})

it.each([
  ['mainnet', MAINNET, WTRX_MAINNET],
  ['nile', NILE, WTRX_NILE],
] as const)(
  'encodes the verified native wrap and pays the requested asset to the wallet on %s',
  async (network, constants, wrapped) => {
    const { kit, call, triggerSmartContract, wallet } = setup()
    offer({ tokens: [TRX_ADDRESS, wrapped] })
    const result = await call({ ...request, network, tokenOut: wrapped, slippage: 0 })
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      txid: 'offline',
      route: { amountOut: quote.amountOut },
    })
    expect(fetchQuote).toHaveBeenCalledTimes(1)
    expect(new URL(fetchQuote.mock.calls[0][0]).origin).toBe(new URL(constants.routerApiUrl).origin)
    const [router, method, options, parameters, issuer] = triggerSmartContract.mock.calls[0]
    expect([router, method, options.callValue, issuer]).toEqual([
      constants.universalRouter,
      'execute(bytes,bytes[],uint256)',
      100,
      owner,
    ])
    const commands = Buffer.from(parameters[0].value.slice(2), 'hex')
    expect([...commands]).toEqual([CommandType.WRAP_ETH, CommandType.SWEEP])
    const [output, recipient, floor] = utils.ethersUtils.AbiCoder.defaultAbiCoder().decode(
      ['address', 'address', 'uint256'],
      parameters[1].value[1],
    )
    expect([abiAddress(output), abiAddress(recipient), floor]).toEqual([
      abiAddress(wrapped),
      abiAddress(owner),
      100n,
    ])
    expect(wallet.signAndBroadcast).toHaveBeenCalledWith(
      { transaction: { txID: 'offline' } },
      network,
    )
    expect(kit.ensureTokenAllowance).not.toHaveBeenCalled()
  },
)

it('prepends the bound Permit2 authorization to the checked TRC20 route', async () => {
  const { call, kit, wallet, triggerSmartContract } = setup()
  jest
    .spyOn(AllowanceTransfer.prototype, 'allowance')
    .mockResolvedValue({ amount: 0n, expiration: 0n, nonce: 1n })
  offer({ tokens: [WTRX_MAINNET, token], poolVersions: ['v2'] })
  const result = await call({
    tokenIn: WTRX_MAINNET,
    tokenOut: token,
    amountIn: '100',
    slippage: 0.05,
  })
  expect(result.isError).toBeUndefined()
  expect(fetchQuote).toHaveBeenCalledTimes(1)
  expect(kit.ensureTokenAllowance).toHaveBeenCalledWith({
    network: 'mainnet',
    tokenAddress: WTRX_MAINNET,
    spender: MAINNET.permit2,
    requiredAmount: '100',
  })
  expect(wallet.signTypedData.mock.calls[0][3].details.amount).toBe('100')
  const [, , options, parameters] = triggerSmartContract.mock.calls[0]
  expect(options.callValue).toBe(0)
  expect([...Buffer.from(parameters[0].value.slice(2), 'hex')]).toEqual([
    CommandType.PERMIT2_PERMIT,
    CommandType.V2_SWAP_EXACT_IN,
    CommandType.SWEEP,
  ])
  const decoder = utils.ethersUtils.AbiCoder.defaultAbiCoder()
  const [, amount, , path, payer] = decoder.decode(
    ['address', 'uint256', 'uint256', 'address[]', 'bool'],
    parameters[1].value[1],
  )
  expect([amount, path.map(abiAddress), payer]).toEqual([
    100n,
    [abiAddress(WTRX_MAINNET), abiAddress(token)],
    true,
  ])
  const [output, recipient, min] = decoder.decode(
    ['address', 'address', 'uint256'],
    parameters[1].value[2],
  )
  expect([abiAddress(output), abiAddress(recipient), min]).toEqual([
    abiAddress(token),
    abiAddress(owner),
    95n,
  ])
})

it('funds a first-hop WTRX unwrap and encodes TRX delivery in the transaction given to the wallet', async () => {
  const { kit, call, wallet } = setup()
  const tronWeb = new TronWeb({ fullHost: 'http://127.0.0.1' })
  const build = tronWeb.transactionBuilder.triggerSmartContract.bind(tronWeb.transactionBuilder)
  // Use TronWeb's local encoder and a fixed block header; no RPC or signer is needed.
  wallet.getTronWeb.mockResolvedValue({
    transactionBuilder: {
      triggerSmartContract: (
        ...[address, method, options, args, issuer]: Parameters<typeof build>
      ) =>
        build(
          address,
          method,
          {
            ...options,
            txLocal: true,
            blockHeader: {
              ref_block_bytes: '0001',
              ref_block_hash: '1122334455667788',
              expiration: 1700000060000,
              timestamp: 1700000000000,
            },
          },
          args,
          issuer,
        ),
    },
  })
  jest
    .spyOn(AllowanceTransfer.prototype, 'allowance')
    .mockResolvedValue({ amount: 0n, expiration: 0n, nonce: 1n })
  offer({ tokens: [WTRX_MAINNET, TRX_ADDRESS] })
  const result = await call({
    ...request,
    tokenIn: WTRX_MAINNET,
    tokenOut: TRX_ADDRESS,
    slippage: 0,
  })
  expect(result.isError).toBeUndefined()
  expect(kit.ensureTokenAllowance).toHaveBeenCalledTimes(1)
  const { transaction } = wallet.signAndBroadcast.mock.calls[0][0]
  const value = transaction.raw_data.contract[0].parameter.value
  expect(abiAddress(value.contract_address)).toBe(abiAddress(MAINNET.universalRouter))
  expect(abiAddress(value.owner_address)).toBe(abiAddress(owner))
  const router = new utils.ethersUtils.Interface([
    'function execute(bytes commands, bytes[] inputs, uint256 deadline)',
  ])
  const [commands, inputs] = router.decodeFunctionData('execute', '0x' + value.data)
  expect([...Buffer.from(commands.slice(2), 'hex')]).toEqual([
    CommandType.PERMIT2_PERMIT,
    CommandType.PERMIT2_TRANSFER_FROM,
    CommandType.UNWRAP_WETH,
    CommandType.SWEEP,
  ])
  const decoder = utils.ethersUtils.AbiCoder.defaultAbiCoder()
  const [funded, to, amount] = decoder.decode(['address', 'address', 'uint160'], inputs[1])
  expect([abiAddress(funded), abiAddress(to), amount]).toEqual([
    abiAddress(WTRX_MAINNET),
    '0x0000000000000000000000000000000000000002',
    100n,
  ])
  const [out, recipient, min] = decoder.decode(['address', 'address', 'uint256'], inputs[3])
  expect([abiAddress(out), abiAddress(recipient), min]).toEqual([
    abiAddress(TRX_ADDRESS),
    abiAddress(owner),
    100n,
  ])
})

it.each([true, false])('preserves the direct SunPump branch (buy=%s)', async (buy) => {
  const { kit, call } = setup()
  kit.getSunPumpTokenState.mockResolvedValue(SunPumpTokenState.TRADING)
  kit.sunpumpBuy.mockResolvedValue({
    txResult: { txid: 'buy' },
    trxSpent: '100',
    expectedTokens: '120',
  })
  kit.sunpumpSell.mockResolvedValue({
    txResult: { transaction: { txID: 'sell' } },
    tokensSold: '100',
    expectedTrx: '90',
  })
  const result = await call({
    ...request,
    tokenIn: buy ? TRX_ADDRESS : token,
    tokenOut: buy ? token : TRX_ADDRESS,
  })
  expect(JSON.parse(result.content[0].text)).toMatchObject({
    txid: buy ? 'buy' : 'sell',
    route: { amountIn: '100', amountOut: buy ? '120' : '90', poolVersions: ['sunpump'] },
  })
  expect(buy ? kit.sunpumpBuy : kit.sunpumpSell).toHaveBeenCalledWith(
    expect.objectContaining({ tokenAddress: token, network: 'mainnet', slippage: 0.005 }),
  )
  expect(fetchQuote).not.toHaveBeenCalled()
})
