import type { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CancelledNotificationSchema,
  isJSONRPCNotification,
  isJSONRPCRequest,
  type JSONRPCRequest,
  type MessageExtraInfo,
  type RequestId,
} from '@modelcontextprotocol/sdk/types.js'

const MAX_BATCH_TOOL_CALLS = 4

function responseLimitError(id: RequestId) {
  return {
    jsonrpc: '2.0' as const,
    id,
    error: {
      code: -32000,
      message: 'HTTP response limit exceeded. Narrow the read or send it separately.',
    },
  }
}

// The SDK delivers a stateless POST's validated messages synchronously and retains
// every reply until it can serialize the whole batch. Admit work before dispatch
// and charge each wire response before it reaches that SDK buffer.
export function configureStatelessPost(
  transport: Pick<StreamableHTTPServerTransport, 'onmessage' | 'onerror' | 'send'>,
  writeToolNames: ReadonlySet<string>,
  maxResponseBytes: number,
): void {
  const { onmessage: dispatch, send } = transport
  const pending = new Map<RequestId, { message: JSONRPCRequest; extra?: MessageExtraInfo }>()
  const cancelled = new Set<RequestId>()
  const duplicateIds = new Set<RequestId>()
  const reserved = new Map<RequestId, number>()
  let remainingBytes = maxResponseBytes
  let standaloneWrite = false

  transport.send = (message, ...options) => {
    if (
      !standaloneWrite &&
      ('result' in message || 'error' in message) &&
      message.id !== undefined
    ) {
      const id = message.id
      const allowance = reserved.get(id)
      if (allowance !== undefined) {
        const bytes = Buffer.byteLength(JSON.stringify(message))
        if (bytes > remainingBytes + allowance) {
          message = responseLimitError(id)
        } else {
          remainingBytes += allowance - bytes
        }
        reserved.delete(id)
      }
    }
    return send.call(transport, message, ...options)
  }

  function dispatchBatch() {
    let calls = 0
    let lists = 0
    let hasWrite = false
    // For a single distinct ID, the SDK emits an object without array framing.
    if (pending.size > 1) remainingBytes -= pending.size + 1 // brackets and commas
    for (const [id, { message }] of pending) {
      // The 1 MiB input and 100-member limits leave room for all fallback errors.
      const bytes = Buffer.byteLength(JSON.stringify(responseLimitError(id)))
      reserved.set(id, bytes)
      remainingBytes -= bytes
      if (duplicateIds.has(id) || cancelled.has(id)) continue
      if (message.method === 'tools/list') lists++
      if (message.method === 'tools/call') {
        calls++
        const name = message.params?.name
        if (typeof name === 'string' && writeToolNames.has(name)) hasWrite = true
      }
    }
    standaloneWrite = hasWrite && pending.size === 1
    let batchError: string | undefined
    if (hasWrite && !standaloneWrite) {
      batchError = 'Send each write tool call in a separate HTTP request.'
    } else if (lists > 1 || calls > MAX_BATCH_TOOL_CALLS) {
      batchError =
        'Split this HTTP batch. Send at most four tool calls and one tools/list request per batch.'
    }
    for (const [id, { message, extra }] of pending) {
      let error
      if (duplicateIds.has(id)) error = { code: -32600, message: 'Duplicate request ID in batch' }
      else if (message.method !== 'initialize' && cancelled.has(id))
        error = { code: -32000, message: 'Request cancelled' }
      else if (batchError) error = { code: -32600, message: batchError }
      if (error) {
        void transport
          .send({ jsonrpc: '2.0', id, error })
          .catch((err: Error) => transport.onerror?.(err))
      } else {
        dispatch?.(message, extra)
      }
    }
  }

  transport.onmessage = (message, extra) => {
    if (isJSONRPCNotification(message) && message.method === 'notifications/cancelled') {
      const notice = CancelledNotificationSchema.safeParse(message)
      if (notice.success && notice.data.params.requestId !== undefined)
        cancelled.add(notice.data.params.requestId)
      return
    }
    if (!isJSONRPCRequest(message)) {
      dispatch?.(message, extra)
      return
    }
    if (pending.has(message.id)) {
      duplicateIds.add(message.id)
      return
    }
    if (pending.size === 0) queueMicrotask(dispatchBatch)
    pending.set(message.id, { message, extra })
  }
}
