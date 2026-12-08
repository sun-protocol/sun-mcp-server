import type { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { JSONRPCMessage, JSONRPCRequest } from '@modelcontextprotocol/sdk/types.js'
import { configureStatelessPost } from '../../src/utils/statelessHttp'

async function dispatch(requests: JSONRPCRequest[], text: string, byteLimit: number) {
  const replies: JSONRPCMessage[] = []
  const invoked: Array<string | number> = []
  const transport: Pick<StreamableHTTPServerTransport, 'send' | 'onmessage' | 'onerror'> = {
    onerror: undefined,
    send: async (message) => {
      replies.push(message)
    },
    onmessage: (message) => {
      if (!('method' in message && 'id' in message)) throw new Error('Expected request')
      invoked.push(message.id)
      void transport.send({ jsonrpc: '2.0', id: message.id, result: { text } })
    },
  }
  configureStatelessPost(transport, new Set(['write']), byteLimit)
  for (const request of requests) transport.onmessage?.(request)
  await Promise.resolve()
  return { replies, invoked }
}

function call(id: string, name: string): JSONRPCRequest {
  return { jsonrpc: '2.0', id, method: 'tools/call', params: { name } }
}

it('charges escaped UTF-8 results and leaves room for remaining response IDs', async () => {
  const text = '界"\\'.repeat(35)
  const requests = [call('α', 'read'), call('β', 'read'), call('γ', 'read')]
  const { replies } = await dispatch(requests, text, 630)
  expect(replies).toHaveLength(3)
  expect(replies[0]).toMatchObject({ id: 'α', result: { text } })
  expect(replies[2]).toMatchObject({ id: 'γ', error: { code: -32000 } })
  expect(Buffer.byteLength(JSON.stringify(replies))).toBeLessThanOrEqual(630)
})

it('requires a standalone write and delivers its complete receipt', async () => {
  const write = call('tx', 'write')
  const text = 'receipt'.repeat(90)
  const { replies, invoked } = await dispatch([call('r', 'read'), write], text, 500)
  expect(invoked).toEqual([])
  expect(replies).toHaveLength(2)
  for (const reply of replies) expect(reply).toMatchObject({ error: { code: -32600 } })
  expect((await dispatch([write], text, 500)).replies).toEqual([
    { jsonrpc: '2.0', id: 'tx', result: { text } },
  ])
})
