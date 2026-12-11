import { z } from 'zod'
import type { SunAPI, SunKit } from '@sun-protocol/sun-kit'
import type { RegisterToolFn, ToolAnnotations } from '../../types'

export interface SunswapToolsDeps {
  api: SunAPI
  kit: SunKit
}

export async function instanceWalletAddress(wallet: SunKit['wallet']): Promise<string> {
  const address = (await wallet?.getAddress())?.trim()
  if (!address) throw new Error('Unable to resolve the wallet address for this SUNSwap instance.')
  return address
}

export interface SunswapToolSpec<T extends z.ZodRawShape = z.ZodRawShape> {
  name: string
  description: string
  inputSchema: T
  annotations: ToolAnnotations
  errorPrefix?: string
  serialize?: (result: unknown) => string
  execute: (args: z.infer<z.ZodObject<T>>) => Promise<unknown>
}

export const READ_ONLY_ANNOTATIONS = (title: string, requiresWallet = false): ToolAnnotations => ({
  title,
  readOnlyHint: true,
  ...(requiresWallet ? { requiresWallet: true } : {}),
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
})

export const WRITE_ANNOTATIONS = (title: string): ToolAnnotations => ({
  title,
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
})

export const anyNetworkParam = (
  description = 'TRON network: mainnet, nile, or shasta (default: mainnet)',
) => z.string().optional().describe(description)

export const swapNetworkParam = (
  description = 'TRON network: mainnet or nile (defaults to the deployment network)',
) => z.string().optional().describe(description)

export const v4NetworkParam = () =>
  z.string().optional().describe('TRON network: mainnet or nile (default: mainnet)')

export const optionalAbiParam = (
  description = 'Optional router ABI; if omitted, TronWeb will attempt to infer it.',
) => z.array(z.any()).optional().describe(description)

export const optionalDeadlineParam = (
  description = 'Unix timestamp deadline. Defaults to now + 30 minutes.',
) => z.union([z.string(), z.number()]).optional().describe(description)

export const optionalUnsignedIntParam = (description: string) =>
  z
    .string()
    .regex(/^\d+$/, 'Expected an unsigned integer in raw token units.')
    .optional()
    .describe(description)

// SunKit treats a zero desired amount as a request to derive that side from the pool price.
const positiveAmount = z.string().regex(/^0*[1-9]\d*$/, 'Expected a positive raw token amount.')
export const positionAmounts = z.object({
  amount0Desired: positiveAmount.describe('Desired token0 amount in raw units.'),
  amount1Desired: positiveAmount.describe('Desired token1 amount in raw units.'),
})

export function defaultLiquidityMinimum(desired: string): string {
  // Round up so the integer minimum guarantees at least 95% of the desired amount.
  return ((BigInt(desired) * 95n + 99n) / 100n).toString()
}

export const optionalSlippageParam = (description: string) =>
  z.number().min(0).lt(1).optional().describe(description)

export const optionalV4SlippageParam = () =>
  z
    .number()
    .min(0)
    .lt(100)
    .optional()
    .describe(
      'Slippage as a fraction below 1 (0.005 = 0.5%, 0.05 = 5%). Values from 1 to below 100 are percentage points (1 = 1%, 5 = 5%). Defaults to 5%.',
    )

export function v4SlippagePercent(slippage = 0.05): number {
  return slippage < 1 ? slippage * 100 : slippage
}

export function serializeContractResult(result: unknown): string {
  return JSON.stringify(
    { result },
    (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
    2,
  )
}

export function defineSunswapTool<T extends z.ZodRawShape>(
  spec: SunswapToolSpec<T>,
): SunswapToolSpec<z.ZodRawShape> {
  return spec as unknown as SunswapToolSpec<z.ZodRawShape>
}

export function registerSunswapToolSpec(
  registerTool: RegisterToolFn,
  spec: SunswapToolSpec<z.ZodRawShape>,
): void {
  const serialize = spec.serialize ?? ((value: unknown) => JSON.stringify(value, null, 2))

  registerTool(
    spec.name,
    {
      description: spec.description,
      inputSchema: spec.inputSchema,
      annotations: spec.annotations,
    },
    async (args: any) => {
      if (!spec.errorPrefix) {
        const output = await spec.execute(args)
        return {
          content: [{ type: 'text', text: serialize(output) }],
        }
      }

      try {
        const output = await spec.execute(args)
        return {
          content: [{ type: 'text', text: serialize(output) }],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `${spec.errorPrefix}: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        }
      }
    },
  )
}
