import fs from 'fs'
import http from 'http'
import type { AddressInfo } from 'net'
import os from 'os'
import path from 'path'
import { normalizeMcpPath } from '../../src/utils/mcpPath'

const {
  HEALTHCHECK_PATH,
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

  it('accepts only a 200 {"status":"ok"} healthz payload', () => {
    expect(isValidHealthcheckResponse(200, JSON.stringify({ status: 'ok' }))).toBe(true)
    expect(isValidHealthcheckResponse(503, JSON.stringify({ status: 'ok' }))).toBe(false)
    expect(isValidHealthcheckResponse(200, 'not-json')).toBe(false)
    expect(isValidHealthcheckResponse(200, JSON.stringify({ status: 'degraded' }))).toBe(false)
  })

  it('resolves port priority from MCP_SERVER_PORT > CONFIG_FILE/config.json > 8080', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sun-mcp-hc-test-'))
    fs.writeFileSync(
      path.join(tempDir, 'config.json'),
      JSON.stringify({ spec: 'secondary.json', port: 18123 }),
    )

    try {
      expect(resolveHealthcheckTarget({ env: {}, cwd: tempDir })).toEqual({
        port: 18123,
        path: HEALTHCHECK_PATH,
      })

      expect(resolveHealthcheckTarget({ env: { MCP_SERVER_PORT: '18124' }, cwd: tempDir })).toEqual(
        {
          port: 18124,
          path: HEALTHCHECK_PATH,
        },
      )

      fs.writeFileSync(
        path.join(tempDir, 'openapi-mcp.json'),
        JSON.stringify({ spec: 'primary.json' }),
      )
      expect(resolveHealthcheckTarget({ env: {}, cwd: tempDir }).port).toBe(8080)
      const readFile = fs.readFileSync
      const cmdline = [
        process.execPath,
        path.resolve(__dirname, '../../dist/cli.js'),
        '--port',
        '9090',
        '',
      ].join('\0')
      const pid1 = jest
        .spyOn(fs, 'readFileSync')
        .mockImplementation((file, options) =>
          file === '/proc/1/cmdline' ? cmdline : readFile(file, options),
        )
      try {
        expect(
          resolveHealthcheckTarget({ env: { MCP_SERVER_PORT: '8080' }, cwd: tempDir }).port,
        ).toBe(9090)
      } finally {
        pid1.mockRestore()
      }

      const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sun-mcp-hc-empty-'))
      try {
        // When running outside the repo with no config.json in cwd, falls back to bundled config port (8080)
        expect(resolveHealthcheckTarget({ env: {}, cwd: emptyDir })).toEqual({
          port: 8080,
          path: HEALTHCHECK_PATH,
        })
      } finally {
        fs.rmSync(emptyDir, { recursive: true, force: true })
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('passes end-to-end healthcheck via unauthenticated GET /healthz', async () => {
    const server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ status: 'ok' }))
        return
      }
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Unauthorized' }))
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port

    try {
      const exitCode = await new Promise<number>((resolve) => {
        runHealthcheck(resolve, {
          env: { MCP_SERVER_PORT: String(port) },
        })
      })
      expect(exitCode).toBe(0)
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      )
    }
  })
})
