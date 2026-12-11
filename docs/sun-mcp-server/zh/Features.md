# 功能特性

## 只读 API 接口

基于 SUN.IO OpenAPI 规范自动生成：

- **代币 (Tokens)**: 获取元数据、模糊搜索
- **协议 (Protocols)**: 快照、交易量/流动性/用户历史
- **价格 (Prices)**: 实时代币价格
- **仓位 (Positions)**: 用户 LP 仓位、tick 级别数据
- **池子 (Pools)**: 列表、搜索、高 APY 池子、hooks、交易量/流动性历史
- **交易对 (Pairs)**: 代币对查询
- **挖矿 (Farms)**: 挖矿池列表、用户挖矿仓位

## SUNSWAP 执行工具

### 钱包与余额

- `sunswap_get_wallet_address` — 获取当前 TRON 钱包地址
- `sunswap_get_balances` — 查询 TRX 和 TRC20 余额。单次最多 16 项，重复资产只查一次。30 秒后停止发起新查询，已发出的 RPC 仍按提供方的超时设置结束。

### 价格与报价

- `sunswap_get_token_price` — 从 SUN.IO API 获取代币价格
- `sunswap_quote_exact_input` — 智能路由兑换预估

### 兑换

- `sunswap_swap` — 高层级 Universal Router 兑换（tokenIn, tokenOut, amountIn）
- `sunswap_swap_exact_input` — 底层路由兑换，完全可控

### V2 流动性

- `sunswap_v2_add_liquidity` — 添加 V2 流动性：
  - 自动 TRC20 授权管理
  - 自适应最优数量计算（`computeOptimalAmounts`）
  - 原生 TRX 支持（`addLiquidityETH`）
  - 自动滑点（5%）和截止时间（30 分钟）
- `sunswap_v2_remove_liquidity` — 移除 V2 流动性：
  - 自动从工厂合约发现 LP 代币对
  - 原生 TRX 支持（`removeLiquidityETH`）
  - 基于池子储备自动计算 `amountMin` 并带滑点

### V3 流动性

V3 仓位工具的金额和价格区间要求如下。

| 参数 | 铸造 (Mint) | 增加 (Increase) | 减少 (Decrease) |
|------|-------------|-----------------|-----------------|
| `fee` | 默认 3000 | 默认 3000 | 默认 3000 |
| `tickLower`/`tickUpper` | 自动：currentTick ± 50×tickSpacing | 从仓位读取 | 不适用 |
| 期望投入金额 | 两侧均须提供正整数 | 同建仓 | 不适用 |
| `amountMin` | 对填入的正数金额取 95% 并向上取整 | 同建仓 | 按池中币种顺序显式提供两侧下限 |
| `recipient` | 默认：钱包地址 | 不适用 | 不适用 |
| `deadline` | 默认：当前时间 + 30 分钟 | 同上 | 同上 |

- `sunswap_v3_mint_position` — 创建新的集中流动性仓位
- `sunswap_v3_increase_liquidity` — 向现有仓位追加流动性
- `sunswap_v3_decrease_liquidity` — 从现有仓位移除流动性
- `sunswap_v3_collect` — 领取累计交易手续费（附预估）

## V3 数学与池子状态

V3 数学和实时池子状态解析由 `@sun-protocol/sun-kit` 实现；本服务只在
`src/tools/sunswap.ts` 提供 MCP 适配层。SDK 提供：

- `getSqrtRatioAtTick` — TickMath.getSqrtRatioAtTick
- `maxLiquidityForAmounts` — 从代币数量计算最大流动性
- `getAmountsForLiquidity` — 从流动性计算代币数量
- `nearestUsableTick` — 将 tick 对齐到有效的 tickSpacing 边界

- 通过 factory.getPool 从代币对 + fee 解析池子地址
- 读取 slot0（sqrtPriceX96、currentTick）、liquidity 和 tickSpacing
