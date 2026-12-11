# Configuration

## Server Configuration

Default sample configuration in `config.json`:

- Spec: `./specs/sunio-open-api.json`
- Target URL: `https://open.sun.io`

### Configuration File Precedence

1. `--config <path>`
2. `CONFIG_FILE=<path>`
3. `./openapi-mcp.json`
4. `./.openapi-mcp.json`
5. `./config.json`
6. The bundled `config.json` fallback

Relative OpenAPI specification and overlay paths are resolved from the directory containing
the selected configuration file. With an automatically discovered project configuration, local specs, external file references and overlays must resolve inside that directory. For HTTP, select the trusted project configuration with `--config` or `CONFIG_FILE`.

An automatically discovered project configuration must be a regular file of at most 1 MiB. To use a symlinked configuration, select it explicitly. Upstreams declared by an OpenAPI document or a discovered project are limited to public addresses. For a private API, set the target in the launcher or in an explicitly selected configuration. A launcher target applies to every spec in an automatically discovered project.

In a spec entry, `"whitelist": []` disables all operations from that spec. Omit the field to inherit the global filter. A `null` target URL uses the inherited target or the OpenAPI server URL.

Deny rules take precedence when the filters overlap. Replacing the bundled specification also drops its default target. When `SECURITY_SCHEME_NAME` is configured, `API_KEY` is scoped to that security scheme; global credentials apply to the configured origin.

An auto-discovered project can further restrict the operations allowed by the launcher. Its launcher whitelist matches the HTTP method and full upstream path, including the target base path, for example `GET:/v1/pools`. For parameterized routes, use a glob such as `GET:/v1/pools/*`. The server checks the template at registration and the concrete path after substitution. An operation ID or alias alone cannot authorize a discovered OpenAPI route. A name blacklist hides matching operation IDs and final tool names. To block an endpoint across renames, specify its method and path. Route rules reject ambiguous paths containing encoded routing delimiters, nested escapes, semicolons, query strings, fragments, or repeated slashes.

Inject `MCP_AUTH_TOKEN`, `API_KEY`, `SECURITY_CREDENTIALS`, and `CUSTOM_HEADERS` into the launcher environment through your secret manager, or select a protected JSON file with `--config`. The corresponding file fields are `authToken`, `apiKey`, `securityCredentials`, and `headers`. The CLI rejects arguments that supply those credentials directly.

### Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `OPENAPI_SPEC_PATH` | Path to the OpenAPI spec file | `./specs/sunio-open-api.json` |
| `TARGET_API_BASE_URL` | Base URL for the SUN.IO API | `https://open.sun.io` |
| `MCP_TRANSPORT` | Transport: `stdio` or `streamable-http` | `stdio` |
| `MCP_SERVER_HOST` | HTTP server host | `127.0.0.1` |
| `MCP_SERVER_PORT` | HTTP server port | `8080` |
| `MCP_SERVER_PATH` | Primary HTTP MCP endpoint path; `/` and `/mcp` are compatible aliases | `/` |
| `MCP_CORS_ORIGINS` | Comma-separated allowed browser origins; leave empty to deny browser origins | (disabled) |
| `MCP_AUTH_TOKEN` | Comma-separated Bearer token(s) required for `streamable-http` requests | (required for HTTP) |
| `MCP_ALLOW_UNAUTHENTICATED_HTTP` | Explicitly allow unauthenticated HTTP MCP **only** in credential-free read-only mode | `false` |
| `MCP_READ_ONLY` | Force read-only mode: skip wallet initialization and omit all write/wallet tools | `false` |
| `MCP_SHUTDOWN_TIMEOUT_MS` | Graceful shutdown deadline before forced exit | `5000` |
| `MCP_WHITELIST_OPERATIONS` | Comma-separated list of allowed OpenAPI and `sunswap_*` tools | (all) |
| `MCP_BLACKLIST_OPERATIONS` | Comma-separated list of blocked OpenAPI and `sunswap_*` tools | (none) |
| `CUSTOM_HEADERS` | Custom headers as JSON | |
| `TARGET_API_TIMEOUT_MS` | API request timeout in ms | |
| `FETCH_MAX_BYTES` | Maximum decoded response bytes per remote document | `2097152` |
| `FETCH_TIMEOUT_MS` | Timeout per remote document, including redirects and body reads (ms) | `10000` |

An automatically discovered project may configure up to 16 specs and expose up to 1,024 mapped tools. Its roots, external references, and overlays share one startup budget across all specs and both local and remote reads. Local documents must be regular files within the project. Secure local discovery supports macOS and Linux with procfs. On other platforms, select a trusted configuration with `--config`.

The budget allows 32 document reads, up to 4 concurrent reads, 8 MiB total, and 30 seconds from the first read. A larger launcher-configured per-document byte limit or timeout also raises the corresponding total. Explicitly selected configurations apply these totals to remote reads per spec.

Tool input schemas must be acyclic and may be nested up to 64 levels. Published tool, parameter, and body descriptions count toward the operation and catalog expansion budgets. Registration rejects schemas that exceed the expansion budget or use a pattern outside the supported linear-time subset, including lookarounds and backreferences. For auto-discovered projects and specs that load remote documents, overlay evaluation has a five-second budget per spec, with up to 128 actions per overlay and 2,048 matches per action.

Streamable HTTP enforces Bearer authentication by default (`MCP_AUTH_TOKEN`) using constant-time token digests, and validates loopback `Host` headers when bound to `127.0.0.1` / `localhost` / `::1` to prevent DNS rebinding. Unauthenticated HTTP startup is permitted only when `MCP_ALLOW_UNAUTHENTICATED_HTTP=true` is explicitly set **and** no wallet, outbound API credentials, or write tools are active. Without a wallet, wallet-dependent built-in tools are omitted. Custom OpenAPI operations can still include writes in stdio or authenticated HTTP. Set `MCP_READ_ONLY=true` to skip wallet initialization and register only GET, HEAD and OPTIONS operations from custom specs.

Anonymous HTTP requires an explicit public upstream target with a root base path, such as `https://api.example.com`. A custom TRON RPC requires authenticated HTTP. The server allows 10 seconds to receive each MCP request body. It reads up to 32 bodies concurrently, including up to 8 from one direct peer IP. Clients behind the same reverse proxy share that peer limit. Completed bodies enter a separate pool of up to 64 concurrent MCP requests. Full pools return HTTP 503 and body timeouts return HTTP 408.

Across those requests, up to 64 tool calls can run at once. Each call holds its slot until its handler finishes, including when the client disconnects. Requests restricted to public destinations connect directly and validate the resolved addresses at connection time. Deployments using an outbound proxy need direct egress for those requests.

HTTP MCP requests are limited to 1 MiB, including chunked bodies. A batch may contain up to 100 protocol messages, including up to four read tool calls and one `tools/list` request. Send each write call in its own POST to receive its full receipt. Read responses share an 8 MiB JSON budget per POST. If a read exceeds the budget, its response includes the request ID and an error. Narrow that read or send it separately. Tool arguments are limited to 10,000 array elements and object keys in total before schema validation, on both HTTP and stdio. Split larger requests into smaller calls. OpenAPI overlay merges reject `__proto__` keys in either the base document or the overlay.

Browser preflight accepts the MCP protocol headers plus `Authorization`. Unknown requested
headers are rejected. Cookie credentials are not supported, and the server never emits
`Access-Control-Allow-Credentials`; use an exact origin allowlist for authenticated browser
deployments.

## TRON Wallet Configuration

Write operations (swaps, liquidity management) require a TRON wallet.

Wallet configuration is managed through [`agent-wallet`](https://github.com/BofAI/agent-wallet?tab=readme-ov-file#quick-start). Install and configure `agent-wallet` first, then provide wallet settings using the SDK-supported `AGENT_WALLET_*` options documented there.

This project no longer documents wallet field-by-field configuration in its own docs. Use the `agent-wallet` documentation as the source of truth for wallet file formats, local setup, supported flags, and environment variables.

For v2 `local_secure` configurations, follow the wallet migration steps in the [README](../../README.md#troubleshooting).

The runtime settings below are still supported by this server:

| Variable | Description |
|----------|-------------|
| `TRON_GRID_API_KEY` | API key scoped to official HTTPS TronGrid endpoints |
| `TRON_RPC_URL` | Custom TRON RPC endpoint bound to the deployment network |
| `TRON_NETWORK` | Optional default network for SunKit (`mainnet` by default) |

With a custom RPC or a TronGrid key, network-selectable tools use the deployment network (`TRON_NETWORK`). Requests for other networks are rejected before making an RPC call.

## SUNSWAP Contract Addresses

Runtime network configuration and default addresses are owned by `@sun-protocol/sun-kit` and
consumed through `SunKit` in `src/tools/sunswap.ts`. The installed SDK version is the source of
truth; the tables below are deployment reference values, not a second runtime configuration source.

### V2

| Network | Contract | Address |
|---------|----------|---------|
| Mainnet | Factory | `TKWJdrQkqHisa1X8HUdHEfREvTzw4pMAaY` |
| Mainnet | Router | `TKzxdSv2FZKQrEqkKVgp5DcwEXBEKMg2Ax` |
| Nile | Factory | `THomLGMLhAjMecQf9FQjbZ8a1RtwsZLrGE` |
| Nile | Router | `TMn1qrmYUMSTXo9babrJLzepKZoPC7M6Sy` |

### V3

| Network | Contract | Address |
|---------|----------|---------|
| Mainnet | Factory | `TThJt8zaJzJMhCEScH7zWKnp5buVZqys9x` |
| Mainnet | Position Manager | `TLSWrv7eC1AZCXkRjpqMZUmvgd99cj7pPF` |
| Nile | Factory | `TLJWAScHZ4Qmk1axyKMzrnoYuu2pSLer1F` |
| Nile | Position Manager | `TPQzqHbCzQfoVdAV6bLwGDos8Lk2UjXz2R` |

### Native TRX / WTRX

| Network | Address |
|---------|---------|
| TRX (all networks) | `T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb` |
| WTRX (Mainnet) | `TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR` |
| WTRX (Nile) | `TYsbWxNnyTgsZaTFaue9hqpxkU3Fkco94a` |
