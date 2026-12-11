# Features

## Read-Only API Surface

Auto-generated from the SUN.IO OpenAPI spec:

- **Tokens**: fetch metadata, fuzzy search
- **Protocols**: snapshots, volume/liquidity/user history
- **Prices**: real-time token prices
- **Positions**: user LP positions, tick-level data
- **Pools**: list, search, top APY pools, hooks, volume/liquidity history
- **Pairs**: token pair entity queries
- **Farms**: farming pool list, user farm positions

## SUNSWAP Execution Tools

### Wallet & Balances

- `sunswap_get_wallet_address` — active TRON wallet address
- `sunswap_get_balances` — TRX and TRC20 balances. Supply up to 16 entries per call. Duplicate assets share one lookup. After 30 seconds the tool stops starting lookups; a pending RPC still uses the provider timeout.

### Pricing & Quoting

- `sunswap_get_token_price` — token prices from SUN.IO API
- `sunswap_quote_exact_input` — smart router swap estimates

### Swaps

- `sunswap_swap` — high-level Universal Router swap (tokenIn, tokenOut, amountIn)
- `sunswap_swap_exact_input` — low-level router swap with full control

### V2 Liquidity

- `sunswap_v2_add_liquidity` — add V2 liquidity with:
  - Automatic TRC20 approval management
  - Adaptive optimal amounts (`computeOptimalAmounts`)
  - Native TRX support (`addLiquidityETH`)
  - Auto slippage (5%) and deadline (30 min)
- `sunswap_v2_remove_liquidity` — remove V2 liquidity with:
  - Automatic LP pair discovery from factory
  - Native TRX support (`removeLiquidityETH`)
  - Auto `amountMin` from pool reserves with slippage

### V3 Liquidity

V3 position tools accept the following parameters.

| Parameter | Mint | Increase | Decrease |
|-----------|------|----------|----------|
| `fee` | Default 3000 | Default 3000 | Default 3000 |
| `tickLower`/`tickUpper` | Auto: currentTick ± 50×tickSpacing | From position | N/A |
| Desired amounts | Both amounts required and positive | Both amounts required and positive | N/A |
| `amountMin` | 95% of each supplied positive amount, rounded up. | Same | Both minimums required in pool token order |
| `recipient` | Default: wallet | N/A | N/A |
| `deadline` | Default: now + 30 min | Same | Same |

- `sunswap_v3_mint_position` — create new concentrated liquidity position
- `sunswap_v3_increase_liquidity` — add to existing position
- `sunswap_v3_decrease_liquidity` — remove from existing position
- `sunswap_v3_collect` — collect accrued trading fees with pre-estimation

## V3 Math and Pool State

V3 math and live pool-state resolution are implemented by `@sun-protocol/sun-kit`; this server
only exposes the MCP adapter in `src/tools/sunswap.ts`. The SDK provides:

- `getSqrtRatioAtTick` — TickMath.getSqrtRatioAtTick
- `maxLiquidityForAmounts` — compute max liquidity from token amounts
- `getAmountsForLiquidity` — compute token amounts from liquidity
- `nearestUsableTick` — snap tick to valid tickSpacing boundary

- Resolves pool address from token pair + fee via factory.getPool
- Reads slot0 (sqrtPriceX96, currentTick), liquidity, and tickSpacing
