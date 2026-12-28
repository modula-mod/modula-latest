import {createServer, type Server} from 'node:http'
import {afterEach, describe, expect, it} from 'vitest'
import {
  DELIVERY_RESPONSE_MAX_BYTES,
  type ResolvedPeer,
} from '@modula/greenfield-federation-delivery'
import {createSafePeerPost} from '../src/federation/peer-post.js'

/**
 * The local-proof peer POST is the one plain-fetch path in delivery.
 * Production responses are capped by safeFetch at
 * DELIVERY_RESPONSE_MAX_BYTES; the loopback proof path must honour the
 * same bound instead of buffering whatever a peer sends, or a broken
 * or hostile proof peer can exhaust the sender with one ack response.
 * Real loopback HTTP, no mocks.
 */

let server: Server | undefined

afterEach(async () => {
  if (!server) return
  server.closeAllConnections?.()
  await new Promise<void>(resolve => server!.close(() => resolve()))
  server = undefined
})

async function peerReturning(
  chunks: Buffer[],
  headers: Record<string, string> = {},
): Promise<ResolvedPeer> {
  server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, {'content-type': 'application/json', ...headers})
      for (const chunk of chunks) res.write(chunk)
      res.end()
    })
  })
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('peer did not bind')
  return {
    nodeId: 'local-proof-peer',
    apiBaseUrl: `http://127.0.0.1:${address.port}`,
    localProof: true,
  } as unknown as ResolvedPeer
}

describe('local-proof peer POST response bound', () => {
  it('returns a small ack body unchanged', async () => {
    const peer = await peerReturning([Buffer.from('{"status":"received"}')])
    const result = await createSafePeerPost()(peer, '{}', 'A'.repeat(22))
    expect(result.status).toBe(200)
    expect(result.body.toString('utf8')).toBe('{"status":"received"}')
  })

  it('accepts a response exactly at the delivery response cap', async () => {
    const peer = await peerReturning([Buffer.alloc(DELIVERY_RESPONSE_MAX_BYTES, 0x61)])
    const result = await createSafePeerPost()(peer, '{}', 'A'.repeat(22))
    expect(result.body.length).toBe(DELIVERY_RESPONSE_MAX_BYTES)
  })

  it('refuses one byte over the cap', async () => {
    const peer = await peerReturning([Buffer.alloc(DELIVERY_RESPONSE_MAX_BYTES + 1, 0x61)])
    await expect(createSafePeerPost()(peer, '{}', 'A'.repeat(22))).rejects.toThrow(
      /response.*exceeds/i,
    )
  })

  it('refuses a declared content-length over the cap', async () => {
    const body = Buffer.alloc(DELIVERY_RESPONSE_MAX_BYTES + 1, 0x63)
    const peer = await peerReturning([body], {'content-length': String(body.length)})
    await expect(createSafePeerPost()(peer, '{}', 'A'.repeat(22))).rejects.toThrow(
      /response.*exceeds/i,
    )
  })

  it('refuses a chunked response that crosses the cap only in aggregate', async () => {
    const half = Buffer.alloc(Math.floor(DELIVERY_RESPONSE_MAX_BYTES / 2) + 1, 0x62)
    const peer = await peerReturning([half, half])
    await expect(createSafePeerPost()(peer, '{}', 'A'.repeat(22))).rejects.toThrow(
      /response.*exceeds/i,
    )
  })
})
