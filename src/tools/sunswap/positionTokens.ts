import { TronWeb } from 'tronweb'
import { abiAddress } from './swapValidation'

export function positionField(result: unknown, name: string, index: number): unknown {
  if (!result || typeof result !== 'object') throw new Error('Invalid position manager response.')
  // TronWeb exposes ABI tuples as arrays with named fields.
  const fields = result as Record<string, unknown>
  return fields[name] ?? fields[index]
}

export function bindPositionTokens(
  currency0: unknown,
  currency1: unknown,
  hints: { token0?: string; token1?: string },
) {
  const pool0 = abiAddress(currency0)
  const pool1 = abiAddress(currency1)
  if (pool0 >= pool1) throw new Error('Position manager returned an invalid currency pair.')

  const token0 = hints.token0 === undefined ? undefined : abiAddress(hints.token0)
  const token1 = hints.token1 === undefined ? undefined : abiAddress(hints.token1)
  // SunKit sorts a complete pair and its budgets together. A single hint stays on its named side.
  const reversed = token0 === pool1 && token1 === pool0
  const first = reversed ? pool1 : pool0
  const second = reversed ? pool0 : pool1
  if ((token0 !== undefined && token0 !== first) || (token1 !== undefined && token1 !== second)) {
    throw new Error('Supplied token addresses do not match the NFT position currencies.')
  }
  return {
    token0: TronWeb.address.fromHex('41' + first.slice(2)),
    token1: TronWeb.address.fromHex('41' + second.slice(2)),
  }
}
