import fs from 'fs'
import http from 'http'
import type { AddressInfo } from 'net'
import os from 'os'
import path from 'path'
import { writeHealthcheckProbeState } from '../../src/utils/healthcheckProbe'
import { normalizeMcpPath } from '../../src/utils/mcpPath'

const { LATEST_PROTOCOL_VERSION } = require('@modelcontextprotocol/sdk/types.js')
const {
  HEALTHCHECK_ID,
  createHealthcheckBody,
  createHealthcheckHeaders,
  isValidHealthcheckResponse,
  resolveHealthcheckTarget,
  runHealthcheck,
} = require('../../docker/healthcheck.js')

describe('Docker healthcheck contract', () => {
  it.each([
    ['/', '/'],
    ['/mcp', '/mcp'],
    ['mcp', '/mcp'],
    ['/custom', '/custom'],
  ])('normalizes MCP path %p as %p', (input, expected) => {
    expect(normalizeMcpPath(input)).toBe(expected)
  })

  it('builds initialize requests from the installed MCP SDK protocol version', () => {
    expect(JSON.parse(createHealthcheckBody())).toMatchObject({
      jsonrpc: '2.0',
      id: HEALTHCHECK_ID,
      method: 'initialize',
      params: { protocolVersion: LATEST_PROTOCOL_VERSION },
    })
  })

  it('attaches Bearer Authorization header when MCP_AUTH_TOKEN is configured', () => {
    const body = createHealthcheckBody()
    expect(createHealthcheckHeaders(body, '')).not.toHaveProperty('Authorization')
    expect(createHealthcheckHeaders(body, 'token-one')).toMatchObject({
      Authorization: 'Bearer token-one',
    })
    expect(createHealthcheckHeaders(body, ' token-primary , token-secondary ')).toMatchObject({
      Authorization: 'Bearer token-primary',
    })
  })

  it('accepts only a matching initialize result', () => {
    const validResponse = JSON.stringify({
      jsonrpc: '2.0',
      id: HEALTHCHECK_ID,
      result: {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        serverInfo: { name: 'SUN.IO API', version: '1.0.0' },
      },
    })

    expect(isValidHealthcheckResponse(200, validResponse)).toBe(true)
    expect(isValidHealthcheckResponse(503, validResponse)).toBe(false)
    expect(isValidHealthcheckResponse(200, 'not-json')).toBe(false)
    expect(isValidHealthcheckResponse(200, JSON.stringify({ id: HEALTHCHECK_ID }))).toBe(false)
    expect(
      isValidHealthcheckResponse(
        200,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'wrong-id',
          result: {
            protocolVersion: LATEST_PROTOCOL_VERSION,
            serverInfo: { name: 'SUN.IO API', version: '1.0.0' },
          },
        }),
      ),
    ).toBe(false)
    expect(
      isValidHealthcheckResponse(
        200,
        JSON.stringify({
          jsonrpc: '2.0',
          id: HEALTHCHECK_ID,
          result: {
            protocolVersion: 'wrong-protocol',
            serverInfo: { name: 'SUN.IO API', version: '1.0.0' },
          },
        }),
      ),
    ).toBe(false)
  })

  it('resolves JSON authToken fallback and live CLI override probe state cleanly', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sun-mcp-hc-test-'))
    const configPath = path.join(tempDir, 'config.json')
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        port: 18123,
        mcpPath: '/custom-mcp',
        authToken: 'json-config-token',
      }),
    )

    try {
      // 1. JSON config fallback when no ENV token or live probe exists
      expect(
        resolveHealthcheckTarget({
          env: {},
          cwd: tempDir,
          tmpDir: tempDir,
        }),
      ).toEqual({
        port: 18123,
        mcpPath: '/custom-mcp',
        authToken: 'json-config-token',
      })

      // 2. Live server probe state overrides stale ENV token (e.g. CLI --authToken override)
      const cleanup = writeHealthcheckProbeState({
        port: 18124,
        mcpPath: '/cli-mcp',
        authTokens: ['cli-override-token'],
        cwd: tempDir,
        tmpDir: tempDir,
      })

      expect(
        resolveHealthcheckTarget({
          env: { MCP_AUTH_TOKEN: 'stale-env-token' },
          cwd: tempDir,
          tmpDir: tempDir,
        }),
      ).toEqual({
        port: 18124,
        mcpPath: '/cli-mcp',
        authToken: 'cli-override-token',
      })

      cleanup()

      // 3. After cleanup, falls back to ENV > JSON again
      expect(
        resolveHealthcheckTarget({
          env: { MCP_AUTH_TOKEN: 'env-token' },
          cwd: tempDir,
          tmpDir: tempDir,
        }),
      ).toEqual({
        port: 18123,
        mcpPath: '/custom-mcp',
        authToken: 'env-token',
      })
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('passes end-to-end healthcheck against an authenticated HTTP server using CLI override probe', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sun-mcp-hc-e2e-'))
    const server = http.createServer((req, res) => {
      if (req.url !== '/mcp' || req.headers.authorization !== 'Bearer cli-secret-token') {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Unauthorized' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: HEALTHCHECK_ID,
          result: {
            protocolVersion: LATEST_PROTOCOL_VERSION,
            serverInfo: { name: 'SUN.IO API', version: '1.0.0' },
          },
        }),
      )
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    const cleanup = writeHealthcheckProbeState({
      port,
      mcpPath: '/mcp',
      authTokens: ['cli-secret-token'],
      cwd: tempDir,
      tmpDir: tempDir,
    })

    try {
      const exitCode = await new Promise<number>((resolve) => {
        runHealthcheck(resolve, {
          env: { MCP_AUTH_TOKEN: 'wrong-env-token' },
          cwd: tempDir,
          tmpDir: tempDir,
        })
      })
      expect(exitCode).toBe(0)
    } finally {
      cleanup()
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      )
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
