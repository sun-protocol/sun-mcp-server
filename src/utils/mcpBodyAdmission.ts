import {
  MAX_BATCH_SIZE,
  requestBodyTooLargeMessage,
} from '@modelcontextprotocol/sdk/server/requestBody.js'
import { isJsonContentType } from '@modelcontextprotocol/sdk/shared/mediaType.js'
import { JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js'
import type { IncomingMessage } from 'http'

export const MAX_MCP_REQUEST_BODY_SIZE = 1024 * 1024
const MAX_BODY_READERS = 32
const MAX_BODY_READERS_PER_PEER = 8
const BODY_TIMEOUT_MS = 10_000

export class McpIntakeError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly rpcCode = -32000,
  ) {
    super(message)
  }
}

function tooLarge(): McpIntakeError {
  return new McpIntakeError(413, requestBodyTooLargeMessage(MAX_MCP_REQUEST_BODY_SIZE))
}

function readBody(req: IncomingMessage, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    // Read fixed-size blocks so many short TCP writes cannot grow the chunk list.
    const chunks: Buffer[] = []
    let size = 0
    function onReadable() {
      if (size + req.readableLength > MAX_MCP_REQUEST_BODY_SIZE) return fail(tooLarge())
      let chunk: Buffer | null
      while ((chunk = req.read(16 * 1024)) !== null) {
        size += chunk.length
        if (size > MAX_MCP_REQUEST_BODY_SIZE) return fail(tooLarge())
        chunks.push(chunk)
      }
    }
    function cleanup() {
      req.off('readable', onReadable)
      req.off('end', onEnd)
      req.off('error', onDisconnect)
      req.off('close', onDisconnect)
      signal.removeEventListener('abort', onAbort)
    }
    function fail(error: Error) {
      cleanup()
      reject(error)
    }
    function onAbort() {
      fail(signal.reason)
    }
    function onDisconnect() {
      fail(new McpIntakeError(400, 'Parse error: Invalid JSON', -32700))
    }
    function onEnd() {
      cleanup()
      try {
        const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size)
        resolve(JSON.parse(new TextDecoder().decode(bytes)))
      } catch {
        onDisconnect()
      }
    }
    req.on('readable', onReadable)
    req.once('end', onEnd)
    req.once('error', onDisconnect)
    req.once('close', onDisconnect)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export class McpBodyAdmission {
  private readonly readers = new Set<AbortController>()
  private readonly peers = new Map<string, number>()

  async receive(req: IncomingMessage): Promise<unknown> {
    const accept = req.headers.accept
    if (!accept?.includes('application/json') || !accept.includes('text/event-stream')) {
      throw new McpIntakeError(
        406,
        'Not Acceptable: Client must accept both application/json and text/event-stream',
      )
    }
    // Fetch joins duplicate Content-Type fields. Node's req.headers keeps only the first.
    if (!isJsonContentType(req.headersDistinct['content-type']?.join(', '))) {
      throw new McpIntakeError(415, 'Unsupported Media Type: Content-Type must be application/json')
    }
    if (Number(req.headers['content-length']) > MAX_MCP_REQUEST_BODY_SIZE) throw tooLarge()

    const peer = req.socket.remoteAddress ?? ''
    const count = this.peers.get(peer) ?? 0
    if (this.readers.size >= MAX_BODY_READERS || count >= MAX_BODY_READERS_PER_PEER) {
      throw new McpIntakeError(503, 'Server is busy')
    }
    const controller = new AbortController()
    this.readers.add(controller)
    this.peers.set(peer, count + 1)
    const deadline = setTimeout(() => {
      controller.abort(new McpIntakeError(408, 'Request body timed out'))
    }, BODY_TIMEOUT_MS)
    try {
      const body = await readBody(req, controller.signal)
      const messages = Array.isArray(body) ? body : [body]
      if (messages.length > MAX_BATCH_SIZE) {
        throw new McpIntakeError(
          400,
          `Invalid Request: Batch must not exceed ${MAX_BATCH_SIZE} messages`,
          -32600,
        )
      }
      if (!messages.every((message) => JSONRPCMessageSchema.safeParse(message).success)) {
        throw new McpIntakeError(400, 'Parse error: Invalid JSON-RPC message', -32700)
      }
      return body
    } finally {
      clearTimeout(deadline)
      this.readers.delete(controller)
      const remaining = this.peers.get(peer)! - 1
      if (remaining) this.peers.set(peer, remaining)
      else this.peers.delete(peer)
    }
  }

  close(): void {
    for (const reader of this.readers) {
      reader.abort(new McpIntakeError(503, 'Server is shutting down'))
    }
  }
}
