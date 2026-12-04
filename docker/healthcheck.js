'use strict'

const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
let loadConfig
try {
  ;({ loadConfig } = require('../dist/config.js'))
} catch {
  ;({ loadConfig } = require('../src/config'))
}

const HEALTHCHECK_HOST = '127.0.0.1'
const HEALTHCHECK_PATH = '/healthz'
const MAX_RESPONSE_BYTES = 4 * 1024

function containerServerArgs() {
  try {
    const [node, script, ...args] = fs
      .readFileSync('/proc/1/cmdline', 'utf8')
      .replace(/\0$/, '')
      .split('\0')
    if (
      path.basename(node) === 'node' &&
      script &&
      path.resolve(script) === path.resolve(__dirname, '../dist/cli.js')
    ) {
      return args
    }
  } catch {
    // Outside the standard Linux container, use the configured environment and working directory.
  }
  return []
}

function resolveHealthcheckTarget(options = {}) {
  const config = loadConfig({
    env: options.env ?? process.env,
    cwd: options.cwd,
    argv: containerServerArgs(),
    loadDotenv: true,
    logSummary: false,
  })
  return { port: config.mcpPort, path: HEALTHCHECK_PATH }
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
  let target
  try {
    target = resolveHealthcheckTarget(targetOptions)
  } catch {
    exit(1)
    return
  }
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
          isValidHealthcheckResponse(response.statusCode, Buffer.concat(chunks).toString('utf8')),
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
