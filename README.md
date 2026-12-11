# SUN MCP Server

![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)
![Network](https://img.shields.io/badge/Network-TRON-red)
![Node.js](https://img.shields.io/badge/Node.js-22.23.4%2B%20%7C%2024.22.1%2B-339933)
![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6)

An MCP server for AI-driven DeFi operations on the TRON network through the SUN.IO / SUNSWAP ecosystem.

## Contents

- [Overview](#overview)
- [Quick Start](#quick-start)
  - [Official Hosted MCP (Read-Only)](#official-hosted-mcp-read-only)
  - [Local Hosted MCP](#local-hosted-mcp)
    - [Configuration](#configuration)
      - [Wallet Configuration](#wallet-configuration)
      - [Network Configuration](#network-configuration)
    - [Verify](#verify)
  - [Example Prompts](#example-prompts)
- [Client Integration Guide](#client-integration-guide)
  - [Claude Desktop](#claude-desktop)
  - [Cursor](#cursor)
  - [Production HTTP Deployment](#production-http-deployment)
- [API & Tools Reference](#api--tools-reference)
  - [Supported SUN.IO API Domains](#supported-sunio-api-domains)
  - [Wallet & Portfolio](#wallet--portfolio)
  - [Price & Quote](#price--quote)
  - [Swap](#swap)
  - [V2 Liquidity](#v2-liquidity)
  - [V3 Liquidity](#v3-liquidity)
  - [V4 Liquidity](#v4-liquidity)
  - [Auto-Compute Features](#auto-compute-features)
- [Troubleshooting](#troubleshooting)
- [Security Considerations](#security-considerations)

## Overview

Connect any AI client to the TRON DeFi ecosystem through a single MCP endpoint. With `@sun-protocol/sun-mcp-server`, your AI agent can:

- **Query** — token prices, pool stats, liquidity positions, farming rewards, protocol metrics
- **Quote** — swap routes and price impact across SUNSwap V2, V3, and V4
- **Execute** — token swaps, liquidity add/remove, position management (wallet required)
- **Contract** — read from or write to arbitrary TRON smart contracts

The server supports **stdio** (local) and **Streamable HTTP** (remote) transports. Without a wallet, the server omits wallet-dependent tools. Set `MCP_READ_ONLY=true` to restrict custom OpenAPI tools to GET, HEAD and OPTIONS as well.

## Quick Start

### Official Hosted MCP (Read-Only)

The fastest way to try SUN MCP Server — no installation, no configuration. SUN.IO hosts a public read-only instance.

**Point your client to the official endpoint:**

```bash
claude mcp add --transport http sun-mcp-server https://mcp.sun.io/mcp
```

This gives you access to all read-only tools: token prices, pool data, positions, quoting, and more. No wallet is configured on the hosted instance, so write operations (swaps, liquidity) are not available.

**curl example** — call the `getPrice` tool via MCP JSON-RPC:

```bash
curl -X POST https://mcp.sun.io/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": {
      "name": "getPrice",
      "arguments": {
        "tokenAddress": "TKkeiboTkxXKJpbmVFbv4a8ov5rAfRDMf9"
      }
    }
  }'
```

Response (JSON format):

```json
{
  "result": {
    "content": [
      {
        "type": "text",
        "text": "{\"msg\":\"SUCCESS\",\"code\":0,\"data\":{\"TKkeiboTkxXKJpbmVFbv4a8ov5rAfRDMf9\":{\"quote\":{\"USD\":{\"price\":\"37.513242926312\"}}}},\"status\":{\"error_code\":0}}"
      }
    ]
  },
  "jsonrpc": "2.0",
  "id": 1
}
```

> No local installation needed. Works with any MCP client that supports Streamable HTTP.


### Local Hosted MCP

Run the server locally with full capabilities — including write operations if you configure a wallet.

**Install:**

Supported runtimes are Node.js 22.23.4 or later in the 22.x line, and Node.js 24.22.1 or
later in the 24.x line (`>=22.23.4 <23 || >=24.22.1 <25`). Node.js 20 and earlier 22.x/24.x
releases are rejected because they do not contain the October 2026 security fixes. Future
major versions are not claimed until they pass the full CI and packaged CLI handshake matrix.

```bash
npm install -g @sun-protocol/sun-mcp-server
```

### Configuration

#### Wallet Configuration

The bundled SUN.IO tools support price, pool and position queries without a wallet. In stdio and authenticated HTTP deployments, custom OpenAPI write operations can still be available. Set `MCP_READ_ONLY=true` to omit them.

Wallets are managed through [`agent-wallet`](https://github.com/BofAI/agent-wallet?tab=readme-ov-file#quick-start) file-backed configuration. Install and configure `agent-wallet` first. This repository no longer reads or maps legacy `TRON_PRIVATE_KEY`, `TRON_MNEMONIC`, or `TRON_MNEMONIC_ACCOUNT_INDEX` wallet variables.

> **Note**
> See [`agent-wallet`](https://github.com/BofAI/agent-wallet?tab=readme-ov-file#quick-start) for wallet file formats, local setup, and the full set of SDK-supported `AGENT_WALLET_*` options.

#### Network Configuration

- `TRON_NETWORK` — optional network override, defaults to `mainnet`
- `TRON_GRID_API_KEY` — optional API key for the official TronGrid endpoint of the selected network
- `TRON_RPC_URL` — optional custom TRON RPC endpoint

Example:

```bash
export TRON_NETWORK=mainnet
export TRON_RPC_URL=https://api.trongrid.io
```

**stdio** — the MCP client spawns and manages the server process automatically. No manual server management needed.

```bash
claude mcp add sun-mcp-server sun-mcp-server
```

For wallet-backed tools, supply the wallet configuration to the client process through your secret manager. The client starts the server as a child process.

> You can also skip the global install and use `npx`:
> ```bash
> claude mcp add sun-mcp-server -- npx -y @sun-protocol/sun-mcp-server
> ```

**Streamable HTTP** — run a persistent HTTP server, useful for sharing one endpoint across a team or deploying in Docker / Kubernetes. Set `MCP_AUTH_TOKEN` through the launcher's secret manager before starting the server. Configure the Bearer header in the client's protected HTTP settings.

```bash
sun-mcp-server --transport streamable-http --host 127.0.0.1 --port 8080 --mcpPath /
```

> For public, credential-free read-only hosting only (no wallet, no API credentials, no write tools), you may explicitly opt in with `MCP_ALLOW_UNAUTHENTICATED_HTTP=true` and `MCP_READ_ONLY=true`. Unauthenticated HTTP startup is strictly rejected whenever a wallet, outbound API credentials, or write tools are enabled.
> Anonymous HTTP accepts the bundled `User-Agent: OpenAPI-MCP-Client/1.0` header. Anonymous deployments require a root upstream base URL, such as `https://api.example.com`. For other configured upstream headers, non-root base paths, URL userinfo, or fixed query parameters on an upstream URL, use Bearer-authenticated HTTP or stdio. Clients can still pass ordinary OpenAPI query parameters to public read tools.

Without `--config` or `CONFIG_FILE`, the CLI checks `openapi-mcp.json`, `.openapi-mcp.json`,
and `config.json` in the working directory, in that order, before falling back to the bundled
`config.json`. Relative spec paths are resolved from the selected configuration file, so
`OPENAPI_SPEC_PATH` is not required for the default SUN.IO deployment. The bundled fallback
uses `stdio`; the Docker image explicitly overrides it with `MCP_TRANSPORT=streamable-http`.
When the configured MCP path is `/` or `/mcp`, both URLs are accepted.

The CLI reads Bearer tokens, API keys, security credentials, and custom headers from the launcher environment (`MCP_AUTH_TOKEN`, `API_KEY`, `SECURITY_CREDENTIALS`, `CUSTOM_HEADERS`) or a trusted configuration file. It rejects raw credential flags. Inject secrets through the launcher's secret manager or a protected file to keep them out of process arguments and shell history. To use a trusted environment file, start Node with `--env-file=/absolute/path/to/.env`. For HTTP with a project configuration, select the trusted file explicitly with `--config` or `CONFIG_FILE`. Automatically discovered project configurations use stdio and may load local OpenAPI files only within the project directory. When using automatic project discovery with host API credentials, set `--targetUrl` or `TARGET_API_BASE_URL` in the launcher. Launcher filters also constrain each auto-discovered spec. Use method and upstream path patterns such as `GET:/apiv2/pools` to authorize routes. Operation IDs and tool aliases come from the project.

> For external access (e.g. from other machines or containers), bind to `0.0.0.0` instead of `127.0.0.1` and always configure `MCP_AUTH_TOKEN`.

**Docker** — the production image (pinned to Node.js `24.22.3` with November 2026 security fixes) listens on `0.0.0.0:8080` and serves MCP at both `/` and `/mcp`.

```bash
docker build -t sun-mcp-server:local .
docker run --rm -p 8080:8080 \
  -e MCP_AUTH_TOKEN \
  sun-mcp-server:local
```

The image includes the bundled OpenAPI specification and a protocol-level health check.
Override `MCP_SERVER_PORT`, `MCP_SERVER_PATH`, or other runtime environment variables with
`docker run -e ...` when required. On `SIGTERM`/`SIGINT`, the server stops accepting new
requests and drains all in-flight read and write tool calls before exiting. Set
`MCP_SHUTDOWN_TIMEOUT_MS` to control the force-exit deadline (default: `5000`).

The bundled health check follows the server's effective CLI configuration when the server runs as PID 1. With `--init` or a custom entrypoint, set `MCP_SERVER_PORT` to the actual listening port. If you set `CONFIG_FILE`, use the same file the server loads. On hosts with several instances, give each probe its own instance's port and configuration file.

Tag pushes publish multi-platform images through GitHub Actions:

- `test-v*` publishes the `test` image tag.
- `v*` publishes the full Git tag, for example `v1.2.1`.

The CI `build-and-push` workflow passes `MCP_DEFAULT_READ_ONLY=true` and `MCP_DEFAULT_ALLOW_UNAUTHENTICATED_HTTP=true` as Docker build arguments for the official public read-only image (local `docker build` keeps both `false` by default). With forced read-only mode enabled, the server skips wallet initialization. Turning it off enables capability discovery: an active wallet, an exposed write operation, or configured private upstream access requires `MCP_AUTH_TOKEN`. A credential-free, read-only tool set can still start anonymously when anonymous HTTP is explicitly enabled.

Configure `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` as repository secrets. The default
repository is `sunprotocolhub/sun-mcp-server`; set the optional `DOCKER_IMAGE` repository variable
to publish elsewhere.

### Verify

Confirm the server is registered:

```bash
claude mcp list
```

You should see `sun-mcp-server` in the output. Now just chat with Claude — see [Example Prompts](#example-prompts) below.

### Example Prompts

**Market data (read-only, no wallet needed):**

- "Get the current price of SUN and JST on TRON."
- "List the most liquid SUNSwap pools for USDT."
- "Show my V3 and V4 positions for wallet `T...`."

**Quoting (read-only):**

- "Quote a swap from 100 USDT to TRX on SUNSwap."
- "Quote the best exact-input route for 500 USDT to SUN."

**Wallet & execution (requires wallet):**

- "Get balances for my active wallet on TRON."
- "Swap 100 USDT to TRX on SUNSwap."
- "Mint a V3 position between these two ticks."
- "Increase liquidity for this V4 position."

**Contract interaction:**

- "Read the `slot0` state from this SUNSwap pool contract."

## Client Integration Guide

The [Quick Start](#quick-start) examples use Claude Code. If you use a different MCP client, follow the patterns below.

### Claude Desktop

Add to your MCP configuration file (`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS):

**stdio (recommended):**

```json
{
  "mcpServers": {
    "sun-mcp-server": {
      "command": "sun-mcp-server",
      "args": [],
      "env": {
        "TRON_NETWORK": "mainnet"
      }
    }
  }
}
```

**Remote HTTP:** In Claude's connector settings, add the public HTTPS endpoint for the self-hosted server. For a protected service, add an `Authorization` request header with the value `Bearer <your MCP_AUTH_TOKEN>`. Remote connectors connect from Anthropic's network. For a server running only on your machine, use the local stdio configuration above. For the hosted anonymous SUN.IO endpoint, omit the header. [Claude remote connector setup](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)

### Cursor

Add to `.cursor/mcp.json` in your project root:

**stdio:**

```json
{
  "mcpServers": {
    "sun-mcp-server": {
      "command": "sun-mcp-server",
      "args": [],
      "env": {
        "TRON_NETWORK": "mainnet"
      }
    }
  }
}
```

**Protected local HTTP:** Make `MCP_AUTH_TOKEN` available to the Cursor process. Cursor substitutes its value when connecting. For an anonymous public endpoint, use its URL and omit `headers`. [Cursor MCP configuration](https://cursor.com/docs/mcp)

```json
{
  "mcpServers": {
    "sun-mcp-server": {
      "url": "http://127.0.0.1:8080/",
      "headers": {
        "Authorization": "Bearer ${env:MCP_AUTH_TOKEN}"
      }
    }
  }
}
```

### Production HTTP Deployment

If you are deploying the server for shared or production use, consider adding:

- TLS termination via reverse proxy (Nginx, Caddy, Cloudflare)
- Authentication at the proxy or gateway layer
- Request logging and rate limiting
- Secret injection through your deployment platform instead of `.env` files

## API & Tools Reference

| Category | Tools | Wallet Required | Description |
|----------|-------|:---:|-------------|
| [SUN.IO API](#supported-sunio-api-domains) | Dynamic (from OpenAPI spec) | No | Protocol, token, pool, pair, price, position, farm data |
| [Wallet & Portfolio](#wallet--portfolio) | `get_wallet_address`, `get_balances` | Yes | Wallet address and TRX/TRC20 balances |
| [Price & Quote](#price--quote) | `get_token_price`, `quote_exact_input` | No | Spot prices and smart-router quoting |
| [Swap](#swap) | `swap`, `swap_exact_input` | Quote: No / Execute: Yes | Route discovery and token swaps |
| [V2 Liquidity](#v2-liquidity) | `v2_add_liquidity`, `v2_remove_liquidity` | Yes | Classic LP add/remove |
| [V3 Liquidity](#v3-liquidity) | `v3_mint_position`, `v3_increase_liquidity`, `v3_decrease_liquidity`, `v3_collect` | Yes | Concentrated liquidity positions |
| [V4 Liquidity](#v4-liquidity) | `v4_mint_position`, `v4_increase_liquidity`, `v4_decrease_liquidity`, `v4_collect` | Yes | V4 position management and fee collection |

> All custom tool names are prefixed with `sunswap_` (e.g. `sunswap_swap`, `sunswap_v3_mint_position`).

---

### Supported SUN.IO API Domains

The server dynamically generates read-only tools from the bundled SUN.IO OpenAPI spec. The default spec includes:

| Domain | Tool | Endpoint | Description |
|--------|------|----------|-------------|
| Tokens | `getTokens` | `GET /apiv2/tokens` | Fetch tokens by address and protocol |
| | `searchTokens` | `GET /apiv2/tokens/search` | Fuzzy token search by keyword |
| Protocols | `getProtocol` | `GET /apiv2/protocols` | Protocol snapshot data |
| | `getVolHistory` | `GET /apiv2/protocols/history/vol` | Protocol volume history |
| | `getLiqHistory` | `GET /apiv2/protocols/history/liq` | Protocol liquidity history |
| | `getUsersCountHistory` | `GET /apiv2/protocols/history/usersCount` | Protocol users history |
| | `getPoolsCountHistory` | `GET /apiv2/protocols/history/poolsCount` | Protocol pool count history |
| Prices | `getPrice` | `GET /apiv2/price` | Token price by address |
| Positions | `getUserPositions` | `GET /apiv2/positions/user` | User liquidity positions |
| | `getPoolUserPositionTick` | `GET /apiv2/positions/tick` | Pool tick-level position details |
| Pools | `getPools` | `GET /apiv2/pools` | Fetch pools by address, token, or protocol |
| | `searchPools` | `GET /apiv2/pools/search` | Pool search |
| | `searchCountPools` | `GET /apiv2/pools/search/count` | Pool search count |
| | `getTopApyPoolList` | `GET /apiv2/pools/top_apy_list` | Top APY pools (paginated) |
| | `getPoolHooks` | `GET /apiv2/pools/hooks` | Pool hooks list |
| | `getPoolVolHistory` | `GET /apiv2/pools/history/vol` | Pool volume history |
| | `getPoolLiqHistory` | `GET /apiv2/pools/history/liq` | Pool liquidity history |
| Pairs | `getPairs` | `GET /apiv2/pairs` | Token pair entity query |
| Farms | `getFarms` | `GET /apiv2/farms` | Farming pool list |
| | `getFarmPositions` | `GET /apiv2/farms/positions/user` | User farming positions |

> The exact set of tools depends on the loaded OpenAPI spec and any configured whitelist/blacklist filters.

### Wallet & Portfolio

Key tools:

- `sunswap_get_wallet_address` — returns the active TRON wallet address
- `sunswap_get_balances` — returns TRX and TRC20 token balances for the active wallet

These tools are read-only and require a configured wallet source.

### Price & Quote

Key tools:

- `sunswap_get_token_price` — spot price lookup via SUN.IO API
- `sunswap_quote_exact_input` — smart-router exact-input quoting across SUNSwap V2, V3, and V4 pools

Both tools are read-only and do not require a wallet.

### Swap

Key tools:

- `sunswap_swap` — automatically routes a swap. The server checks the route against the requested assets and raw input amount before authorization and uses that same route to build the transaction.
- `sunswap_swap_exact_input` — execute an exact-input swap via the smart router

Swap tools can operate in:

- Read-only quote mode without a wallet
- Execution mode with a configured wallet source

### V2 Liquidity

Key tools:

- `sunswap_v2_add_liquidity`
- `sunswap_v2_remove_liquidity`

Use these for classic LP flows on SUNSwap V2-style pools.

### V3 Liquidity

Key tools:

- `sunswap_v3_mint_position`
- `sunswap_v3_increase_liquidity`
- `sunswap_v3_decrease_liquidity`
- `sunswap_v3_collect`

These tools support concentrated liquidity workflows for SUNSwap V3-style positions.

### V4 Liquidity

Key tools:

- `sunswap_v4_mint_position`
- `sunswap_v4_increase_liquidity`
- `sunswap_v4_decrease_liquidity`
- `sunswap_v4_collect`

These tools support SUNSwap V4-style position management and fee collection.

### Auto-Compute Features

The higher-level SUNSwap tools automatically compute or fill in parameters so that clients can call them with minimal input. Below is what each category handles:

**All write tools:**

- `recipient` defaults to the active wallet address
- `deadline` defaults to 30 minutes from now
- Transactions are built, signed, and broadcast in a single call

**V3 Mint (`sunswap_v3_mint_position`):**

- If tick range is omitted, defaults to ±50 × tickSpacing around the current price
- V3 and V4 mint and increase require positive `amount0Desired` and `amount1Desired` in raw units. SunKit 1.2.0 interprets zero as permission to calculate a new amount from the pool price. These tools reject a missing or zero budget before any approval.
- Mint and increase default each minimum to 95% of the supplied positive desired amount, rounded up in raw units. Decrease requires both quoted minimums in pool token order. One minimum may be zero for a one-sided position.

V3 increase checks supplied approval tokens against the NFT on the official position manager. Omit a token to use its existing allowance.

**V4 Mint (`sunswap_v4_mint_position`):**

- If tick range is omitted, defaults to ±100 × tickSpacing around the current price
- For V4 mint and increase, the configured slippage (default 5%) increases the maximum spend on each supplied amount. Set slippage to zero to use the supplied amounts as hard caps.

V4 increase reads the fee from the NFT and checks both currencies before approval. The pool must use zero hooks and the tick spacing SunKit supports for that fee.

**Swap tools:**

- `sunswap_swap` handles route discovery, quoting, and execution as one operation
- `sunswap_swap_exact_input` executes the explicit router and route arguments supplied by the caller

This reduces client-side orchestration and keeps the MCP interface simpler than raw contract calls.

## Troubleshooting

**Wallet tools unavailable after an upgrade**

Forced read-only mode skips wallet initialization. For a signing deployment, configure a supported agent-wallet v3 provider, then verify the active TRON address before enabling writes.

For a v2 `local_secure` wallet, back up the entire original wallet directory and keep it intact. Create the v3 configuration in a separate `AGENT_WALLET_DIR`. Provision the same account using its recovery material through a supported provider's secure import flow, or connect an existing signer for that account. Compare its public TRON address with the original. If you only have the encrypted v2 store and its password, retain the v2 setup for recovery. Renaming the entry or setting `AGENT_WALLET_PASSWORD` does not migrate the keystore. Keep recovery material out of command-line arguments and logs.

**Too many tools — LLM context or token limit exceeded**
Use `--whitelist` / `--blacklist` (or the `MCP_WHITELIST_OPERATIONS` / `MCP_BLACKLIST_OPERATIONS` environment variables) to limit which OpenAPI tools are exposed. For example, `--whitelist "getPools,getTokenPrice,GET:/apiv2/tokens/*"` keeps only the tools you need.

**API requests time out or return empty results**
Check `TRON_RPC_URL` and `TRON_GRID_API_KEY`. Public RPC endpoints have rate limits. For production use, supply your own API key or a dedicated RPC endpoint.

**Connection refused on Streamable HTTP**
Verify `MCP_SERVER_HOST`, `MCP_SERVER_PORT`, and `MCP_SERVER_PATH` match what your client is connecting to. If the server binds to `127.0.0.1`, it will not be reachable from other machines — use `0.0.0.0` for external access.

## Security Considerations

- Treat private keys, mnemonic phrases and signer credentials as production secrets.
- Configure the intended wallet provider and verify the active address before enabling signing.
- Prefer read-only deployments when you only need market data or position inspection.
- Do not expose a write-enabled Streamable HTTP deployment directly to the public internet without authentication and transport security.
- Restrict access to the wallet directory and its backups.
- Review any custom RPC endpoint before use. A malicious or misconfigured RPC can degrade reliability or leak metadata.
- Log carefully. Avoid writing secrets, raw signed payloads, or sensitive wallet paths to logs.
