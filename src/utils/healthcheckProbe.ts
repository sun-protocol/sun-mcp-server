import { createHash, randomBytes } from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { parseAuthTokens } from './httpAuth'
import { normalizeMcpPath } from './mcpPath'
import { getConfigPaths } from './packagePaths'

export interface HealthcheckProbeState {
  pid: number
  port: number
  mcpPath: string
  authToken?: string
  configFile?: string
  environmentConfigFile?: string
  environmentPort?: number
}

function getProbePath(cwd: string, tmpDir: string, key: string): string {
  const scope = [path.resolve(cwd)]
  try {
    // A shared tmp volume can contain the same PID and port from different containers.
    scope.push(fs.readlinkSync('/proc/self/ns/pid'), fs.readlinkSync('/proc/self/ns/net'))
  } catch {
    // Systems without procfs use the working directory as their scope.
  }
  const digest = createHash('sha256').update(JSON.stringify(scope)).digest('hex').slice(0, 16)
  return path.join(tmpDir, `sun-mcp-probe-${digest}-${key}.json`)
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error: any) {
    return error?.code === 'EPERM'
  }
}

function writePrivateProbeFile(targetPath: string, payload: HealthcheckProbeState): void {
  const dir = path.dirname(targetPath)
  const tempPath = path.join(
    dir,
    `.${path.basename(targetPath)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`,
  )
  let fd: number | undefined
  try {
    if (fs.existsSync(targetPath)) {
      const existingStat = fs.lstatSync(targetPath)
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
        return
      }
      if (typeof process.getuid === 'function' && existingStat.uid !== process.getuid()) {
        return
      }
    }

    fd = fs.openSync(tempPath, 'wx', 0o600)
    fs.writeFileSync(fd, JSON.stringify(payload), 'utf8')
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(tempPath, targetPath)
  } catch {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // ignore close failure
      }
    }
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath)
    } catch {
      // ignore cleanup failure
    }
  }
}

function readVerifiedProbeFile(filePath: string): HealthcheckProbeState | null {
  try {
    if (!fs.existsSync(filePath)) return null
    const stat = fs.lstatSync(filePath)
    if (!stat.isFile() || stat.isSymbolicLink()) return null
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return null
    if ((stat.mode & 0o077) !== 0) return null

    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.pid !== 'number' ||
      typeof parsed.port !== 'number' ||
      typeof parsed.mcpPath !== 'string'
    ) {
      return null
    }
    if (!isProcessAlive(parsed.pid)) return null

    return {
      pid: parsed.pid,
      port: parsed.port,
      mcpPath: normalizeMcpPath(parsed.mcpPath),
      authToken: typeof parsed.authToken === 'string' ? parsed.authToken : undefined,
      configFile: typeof parsed.configFile === 'string' ? parsed.configFile : undefined,
      environmentConfigFile:
        typeof parsed.environmentConfigFile === 'string' ? parsed.environmentConfigFile : undefined,
      environmentPort:
        typeof parsed.environmentPort === 'number' ? parsed.environmentPort : undefined,
    }
  } catch {
    return null
  }
}

function removeOwnedProbeFile(filePath: string, expected: HealthcheckProbeState): void {
  try {
    const probe = readVerifiedProbeFile(filePath)
    if (probe && probe.pid === expected.pid && probe.port === expected.port) {
      fs.unlinkSync(filePath)
    }
  } catch {
    // ignore cleanup failure
  }
}

export function writeHealthcheckProbeState(options: {
  port: number
  mcpPath: string
  authTokens: readonly string[]
  configFile?: string | null
  cwd?: string
  tmpDir?: string
}): () => void {
  if (!Number.isInteger(options.port) || options.port <= 0) {
    return () => undefined
  }

  const cwd = options.cwd ?? process.cwd()
  const tmpDir = options.tmpDir ?? os.tmpdir()
  const environmentConfigFile = process.env.CONFIG_FILE
  const configFile = options.configFile === undefined ? environmentConfigFile : options.configFile
  const payload: HealthcheckProbeState = {
    pid: process.pid,
    port: options.port,
    mcpPath: normalizeMcpPath(options.mcpPath),
    authToken: options.authTokens[0],
    configFile: configFile ? path.resolve(cwd, configFile) : undefined,
    environmentConfigFile: environmentConfigFile
      ? path.resolve(cwd, environmentConfigFile)
      : undefined,
    environmentPort: process.env.MCP_SERVER_PORT
      ? Number.parseInt(process.env.MCP_SERVER_PORT, 10)
      : undefined,
  }

  const portPath = getProbePath(cwd, tmpDir, `port-${options.port}`)
  const pidPath = getProbePath(cwd, tmpDir, `pid-${process.pid}`)
  writePrivateProbeFile(portPath, payload)
  writePrivateProbeFile(pidPath, payload)

  let cleaned = false
  return () => {
    if (cleaned) return
    cleaned = true
    removeOwnedProbeFile(portPath, payload)
    removeOwnedProbeFile(pidPath, payload)
  }
}

function loadFallbackJsonConfig(cwd: string, env: NodeJS.ProcessEnv): Record<string, unknown> {
  const candidates = env.CONFIG_FILE ? [path.resolve(cwd, env.CONFIG_FILE)] : getConfigPaths(cwd)

  for (const configPath of candidates) {
    try {
      if (fs.existsSync(configPath)) {
        const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
      }
    } catch {
      // ignore invalid or unreadable config candidate
    }
  }
  return {}
}

export function resolveHealthcheckTarget(options?: {
  env?: NodeJS.ProcessEnv
  cwd?: string
  tmpDir?: string
  containerPid?: number
}): { port: number; mcpPath: string; authToken?: string } {
  const env = options?.env ?? process.env
  const cwd = options?.cwd ?? process.cwd()
  const tmpDir = options?.tmpDir ?? os.tmpdir()
  const jsonConfig = loadFallbackJsonConfig(cwd, env)

  const envPort = env.MCP_SERVER_PORT ? Number.parseInt(env.MCP_SERVER_PORT, 10) : undefined
  const jsonPort =
    typeof jsonConfig.port === 'number' && Number.isInteger(jsonConfig.port)
      ? jsonConfig.port
      : undefined
  const explicitPort =
    envPort !== undefined && Number.isInteger(envPort) && envPort > 0 ? envPort : jsonPort
  const fallbackPort = explicitPort ?? 8080

  const fallbackMcpPath = normalizeMcpPath(
    env.MCP_SERVER_PATH ??
      (typeof jsonConfig.mcpPath === 'string' ? jsonConfig.mcpPath : undefined),
  )

  const envTokens = parseAuthTokens(env.MCP_AUTH_TOKEN)
  const jsonTokens = parseAuthTokens(jsonConfig.authToken)
  const fallbackAuthToken = envTokens[0] ?? jsonTokens[0]

  const configFile = env.CONFIG_FILE ? path.resolve(cwd, env.CONFIG_FILE) : undefined
  // Docker's exec-form CMD runs the CLI as PID 1. Only this known process may
  // redirect a check from its startup environment to its CLI-selected port.
  if (options?.containerPid !== undefined) {
    const pid = options.containerPid
    const probe = readVerifiedProbeFile(getProbePath(cwd, tmpDir, `pid-${pid}`))
    if (
      probe?.pid === pid &&
      probe.environmentConfigFile === configFile &&
      envPort === probe.environmentPort
    ) {
      return { port: probe.port, mcpPath: probe.mcpPath, authToken: probe.authToken }
    }
  }

  const probe = readVerifiedProbeFile(getProbePath(cwd, tmpDir, `port-${fallbackPort}`))
  if (probe?.port === fallbackPort) {
    if (configFile && probe.configFile !== configFile) {
      throw new Error('The server on the healthcheck port uses a different configuration file.')
    }
    return { port: probe.port, mcpPath: probe.mcpPath, authToken: probe.authToken }
  }

  return {
    port: fallbackPort,
    mcpPath: fallbackMcpPath,
    authToken: fallbackAuthToken,
  }
}
