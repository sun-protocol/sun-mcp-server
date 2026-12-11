import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { FetchTransferBudget } from './httpClient'

// Darwin sys/fcntl.h and Linux asm-generic/fcntl.h respectively. Node exposes
// neither flag in fs.constants.
const DARWIN_O_NOFOLLOW_ANY = 0x20000000
const LINUX_O_PATH = 0o10000000

async function openProjectFile(filePath: string, projectRoot: string, signal: AbortSignal) {
  const canonical = await fs.realpath(filePath)
  signal.throwIfAborted()
  const relative = path.relative(projectRoot, canonical)
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('Local OpenAPI files must stay within the project directory.')
  }

  const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY
  if (process.platform === 'darwin') {
    // Avoid opening known special files. The caller checks the opened descriptor again.
    if (!(await fs.lstat(canonical)).isFile()) throw new Error('Expected a regular file')
    return fs.open(canonical, flags | DARWIN_O_NOFOLLOW_ANY)
  }
  if (process.platform === 'linux') {
    const pinned = await fs.open(canonical, LINUX_O_PATH | constants.O_NOFOLLOW)
    try {
      const descriptor = `/proc/self/fd/${pinned.fd}`
      if ((await fs.readlink(descriptor)) !== canonical) {
        throw new Error('Local OpenAPI file changed during resolution.')
      }
      if (!(await pinned.stat()).isFile()) throw new Error('Expected a regular file')
      // The procfs magic link refers to the still-open inode even after a rename.
      return await fs.open(descriptor, flags)
    } finally {
      await pinned.close()
    }
  }
  throw new Error('Secure project document access requires macOS or Linux with procfs.')
}

export async function readProjectDocument(
  filePath: string,
  projectRoot: string,
  maxBytes: number,
  transfer: FetchTransferBudget,
): Promise<Buffer> {
  const file = await openProjectFile(filePath, projectRoot, transfer.signal)
  try {
    transfer.signal.throwIfAborted()
    const stat = await file.stat()
    if (!stat.isFile()) throw new Error('Expected a regular file')
    if (stat.size > maxBytes) throw new Error(`OpenAPI document exceeds ${maxBytes} bytes`)
    const chunks: Buffer[] = []
    let size = 0
    let chunk = Buffer.allocUnsafe(Math.min(64 * 1024, stat.size + 1))
    let used = 0
    for (;;) {
      transfer.signal.throwIfAborted()
      const { bytesRead } = await file.read(chunk, used, chunk.length - used)
      transfer.consumeBytes(bytesRead)
      if (!bytesRead) {
        if (used) chunks.push(chunk.subarray(0, used))
        return Buffer.concat(chunks, size)
      }
      size += bytesRead
      if (size > maxBytes) throw new Error(`OpenAPI document exceeds ${maxBytes} bytes`)
      used += bytesRead
      if (used === chunk.length) {
        chunks.push(chunk)
        chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes - size + 1))
        used = 0
      }
    }
  } finally {
    await file.close()
  }
}
