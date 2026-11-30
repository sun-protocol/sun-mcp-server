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
}

function cwdDigest(cwd: string): string {
  return createHash('sha256').update(path.resolve(cwd), 'utf8').digest('hex').slice(0, 16)
}

function getPortProbePath(port: number, tmpDir = os.tmpdir()): string {
  return path.join(tmpDir, `sun-mcp-probe-port-${port}.json`)
}

function getCwdProbePath(cwd: string, tmpDir = os.tmpdir()): string {
  return path.join(tmpDir, `sun-mcp-probe-cwd-${cwdDigest(cwd)}.json`)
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
    }
  } catch {
    return null
  }
}

function removeOwnedProbeFile(filePath: string, expectedPid: number): void {
  try {
    const probe = readVerifiedProbeFile(filePath)
    if (probe && probe.pid === expectedPid) {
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
  cwd?: string
  tmpDir?: string
}): () => void {
  if (!Number.isInteger(options.port) || options.port <= 0) {
    return () => undefined
  }

  const cwd = options.cwd ?? process.cwd()
  const tmpDir = options.tmpDir ?? os.tmpdir()
  const payload: HealthcheckProbeState = {
    pid: process.pid,
    port: options.port,
    mcpPath: normalizeMcpPath(options.mcpPath),
    authToken: options.authTokens[0],
  }

  const portPath = getPortProbePath(options.port, tmpDir)
  const cwdPath = getCwdProbePath(cwd, tmpDir)
  writePrivateProbeFile(portPath, payload)
  writePrivateProbeFile(cwdPath, payload)

  let cleaned = false
  return () => {
    if (cleaned) return
    cleaned = true
    removeOwnedProbeFile(portPath, payload.pid)
    removeOwnedProbeFile(cwdPath, payload.pid)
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

  const probeCandidates =
    explicitPort !== undefined
      ? [getPortProbePath(explicitPort, tmpDir), getCwdProbePath(cwd, tmpDir)]
      : [getCwdProbePath(cwd, tmpDir), getPortProbePath(fallbackPort, tmpDir)]

  for (const candidate of probeCandidates) {
    const liveProbe = readVerifiedProbeFile(candidate)
    if (liveProbe) {
      return {
        port: liveProbe.port,
        mcpPath: liveProbe.mcpPath,
        authToken: liveProbe.authToken,
      }
    }
  }

  return {
    port: fallbackPort,
    mcpPath: fallbackMcpPath,
    authToken: fallbackAuthToken,
  }
}
