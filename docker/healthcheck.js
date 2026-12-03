'use strict'

const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
let getConfigPaths
try {
  ;({ getConfigPaths } = require('../dist/utils/packagePaths.js'))
} catch {
  ;({ getConfigPaths } = require('../src/utils/packagePaths'))
}

const HEALTHCHECK_HOST = '127.0.0.1'
const HEALTHCHECK_PATH = '/healthz'
const MAX_RESPONSE_BYTES = 4 * 1024

function resolveHealthcheckTarget(options = {}) {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()

  const envPort = env.MCP_SERVER_PORT ? Number.parseInt(env.MCP_SERVER_PORT, 10) : undefined
  if (envPort !== undefined && Number.isInteger(envPort) && envPort > 0) {
    return { port: envPort, path: HEALTHCHECK_PATH }
  }

  const candidates = env.CONFIG_FILE ? [path.resolve(cwd, env.CONFIG_FILE)] : getConfigPaths(cwd)
  for (const configPath of candidates) {
    try {
      if (!fs.existsSync(configPath)) continue
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'))
      if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        typeof parsed.port === 'number' &&
        Number.isInteger(parsed.port) &&
        parsed.port > 0
      ) {
        return { port: parsed.port, path: HEALTHCHECK_PATH }
      }
    } catch {
      // ignore unreadable or invalid config candidate
    }
  }

  return { port: 8080, path: HEALTHCHECK_PATH }
}

function isValidHealthcheckResponse(statusCode, responseBody) {
  if (statusCode !== 200) return false
  try {
    const payload = JSON.parse(responseBody)
    return payload?.status === 'ok'
  } catch {
    return false
  }
}

function runHealthcheck(exit = process.exit, targetOptions = {}) {
  const target = resolveHealthcheckTarget(targetOptions)
  let settled = false
  const finish = (healthy) => {
    if (settled) return
    settled = true
    exit(healthy ? 0 : 1)
  }

  const request = http.request(
    {
      host: HEALTHCHECK_HOST,
      port: target.port,
      path: target.path,
      method: 'GET',
      timeout: 4000,
      headers: { Accept: 'application/json' },
    },
    (response) => {
      const chunks = []
      let receivedBytes = 0

      response.on('data', (chunk) => {
        receivedBytes += chunk.length
        if (receivedBytes > MAX_RESPONSE_BYTES) {
          request.destroy(new Error('Healthcheck response exceeded maximum size'))
          return
        }
        chunks.push(chunk)
      })
      response.on('end', () => {
        finish(
          isValidHealthcheckResponse(
            response.statusCode,
            Buffer.concat(chunks).toString('utf8'),
          ),
        )
      })
    },
  )

  request.on('timeout', () => request.destroy(new Error('Healthcheck timed out')))
  request.on('error', () => finish(false))
  request.end()
}

module.exports = {
  HEALTHCHECK_PATH,
  isValidHealthcheckResponse,
  resolveHealthcheckTarget,
  runHealthcheck,
}

if (require.main === module) {
  runHealthcheck()
}
