# Installation

## Prerequisites

- [Node.js](https://nodejs.org/) 22.23.4+ or 24.22.1+
- npm

Future Node.js major versions are unsupported until added to the CI build, test, and packaged
CLI handshake matrix. The Docker image is pinned to Node.js 24.22.3, including the November 2026
security fixes, with Debian security upgrades applied and global `npm`/`corepack` removed from
the runtime layer.

## Setup

```bash
git clone <your-repo-url>
cd sun-mcp-server
npm install
npm run build
```

When installing the npm package into another project, add these rules to that project's root `package.json` before installation. npm ignores `overrides` declared by dependencies; a global install or plain `npx` does not inherit the repository's transitive dependency fixes. Repository and Docker builds using the committed lockfile apply them automatically.

```json
{
  "overrides": {
    "tronweb": { "axios": "^1.21.1" },
    "@pancakeswap/swap-sdk-core": { "bn.js": "^5.2.5" },
    "@solana/web3.js": { "jayson": "^5.0.0" }
  }
}
```

Keep these overrides until the upstream packages accept the fixed versions. They do not eliminate the unpatched low-severity deepmerge advisory.

## Running

### stdio Mode (default)

```bash
npm start
```

### HTTP Mode

Inject `MCP_AUTH_TOKEN` into the launcher environment with your secret manager. The Docker examples forward it by name.

```bash
npm start -- --transport streamable-http --host 127.0.0.1 --port 8080 --mcpPath /
```

The packaged `sun-mcp-server` command first checks the working directory for
`openapi-mcp.json`, `.openapi-mcp.json`, or `config.json`, then falls back to the bundled
`config.json` and OpenAPI spec. The bundled fallback uses `stdio`; the Docker image explicitly
selects `streamable-http`. `OPENAPI_SPEC_PATH` is only required when overriding the spec.

When `MCP_SERVER_PATH` is `/` or `/mcp`, both paths are accepted for MCP client compatibility.

### Docker

```bash
docker build -t sun-mcp-server:local .
docker run --rm -p 8080:8080 \
  -e MCP_AUTH_TOKEN \
  sun-mcp-server:local
```

The image listens on `0.0.0.0:8080`, serves MCP at `/`, and includes the bundled OpenAPI
specification. Override runtime settings with environment variables when needed:

```bash
docker run --rm -p 9090:9090 \
  -e MCP_AUTH_TOKEN \
  -e MCP_SERVER_PORT=9090 \
  -e MCP_SERVER_PATH=/ \
  sun-mcp-server:local
```

Git tags matching `test-v*` publish the Docker tag `test`; tags matching `v*` publish the
full Git tag. The CI `build-and-push` workflow bakes `MCP_READ_ONLY=true` and
`MCP_ALLOW_UNAUTHENTICATED_HTTP=true` into the published public read-only image via Docker
`build-args` (while local `docker build` keeps both `false` by default). Configure
`DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` as repository secrets.

### Development Mode

```bash
npm run dev
```

## Client Integration

### Claude Desktop

`~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "sun-mcp-server": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/sun-mcp-server/dist/cli.js"],
      "env": {
        "OPENAPI_SPEC_PATH": "/ABSOLUTE/PATH/TO/sun-mcp-server/specs/sunio-open-api.json",
        "TARGET_API_BASE_URL": "https://open.sun.io"
      },
      "enabled": true
    }
  }
}
```

### Cursor

`.cursor/mcp.json`:

```json
{
  "servers": [
    {
      "name": "sun-mcp-server",
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/sun-mcp-server/dist/cli.js"],
      "env": {
        "OPENAPI_SPEC_PATH": "/ABSOLUTE/PATH/TO/sun-mcp-server/specs/sunio-open-api.json",
        "TARGET_API_BASE_URL": "https://open.sun.io"
      }
    }
  ]
}
```

## Test Scripts

```bash
# V2 add liquidity smoke test
npm run smoke -- v2-add

# V2 remove liquidity smoke test
npm run smoke -- v2-remove

# V3 mint position smoke test (auto ticks + single-sided)
npm run smoke -- v3-mint

# V3 decrease liquidity smoke test (auto amountMin)
npm run smoke -- v3-decrease

# V3 collect fees smoke test
npm run smoke -- v3-collect
```

## Unit Tests

```bash
npm test
```
